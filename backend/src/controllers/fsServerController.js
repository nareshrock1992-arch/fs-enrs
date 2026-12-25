/**
 * FreeSWITCH server record and gateway-file adoption — SUPER_ADMIN only (0-G1 Stage B, WP7/WP6 minimum).
 *
 * The server is platform-wide (one active row, D2a), so every action here is a platform
 * action and is written to audit_logs. No action writes to FreeSWITCH: recording the model
 * and adopting only change the database; gateway deploys stay refused until both are done.
 */

import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import path from 'path';
import { fsPathService } from '../services/freeSwitchPathService.js';
import { checkProfileFolder } from '../services/gatewayFileWriter.js';
import {
  getActiveServer, activeGrants, gatewayInventory, activeCampaigns, writeAudit, httpError, deployRefusal, SERVER_LOCK_SQL,
} from '../services/fsServerService.js';

const ServerSchema = z.object({
  name:             z.string().trim().min(1).max(64),
  deployment_model: z.enum(['A', 'B']),
}).strict();

const GrantSchema = z.object({
  sip_profile: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).refine(v => v !== '.' && v !== '..', 'not a valid profile name'),
  approved_by: z.string().trim().min(1).max(200),
  approved_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD').refine(isCalendarDate, 'not a real date'),
  reference:   z.string().trim().max(200).optional().nullable(),
}).strict();

function isCalendarDate(v) {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const AdoptSchema = z.object({ confirm: z.literal(true) }).strict();

// Serialises every change to the server record (platform-wide; one key for the whole table).
const lockServer = tq => tq(`SELECT pg_advisory_xact_lock(${SERVER_LOCK_SQL})`);

async function status() {
  const server = await getActiveServer();
  const grants = server ? await activeGrants(server.id) : [];
  const refusal = await deployRefusal({ sip_profile: 'external' }, 'external');
  // Read-only check of the folder gateway files go into (the operator prepares it; F8 option (a)).
  const profile_folder = await checkProfileFolder(path.posix.join(fsPathService.getSipProfileDir(), 'external'));
  return { server, grants, deploy_ready: !refusal && profile_folder.ready,
    waiting_for: refusal?.message ?? (profile_folder.ready ? null : profile_folder.problem), profile_folder };
}

// GET /api/v1/freeswitch-server
export const getServer = asyncHandler(async (_req, res) => {
  res.json(await status());
});

// PUT /api/v1/freeswitch-server — record (first time) or change name / model
export const putServer = asyncHandler(async (req, res) => {
  const d = ServerSchema.parse(req.body);
  await withTransaction(async tq => {
    await lockServer(tq);
    const before = await getActiveServer(tq);
    if (!before) {
      const { rows: [srv] } = await tq(
        `INSERT INTO freeswitch_servers (name, deployment_model, created_by) VALUES ($1,$2,$3) RETURNING id`,
        [d.name, d.deployment_model, req.user.id]);
      await writeAudit(tq, req.user.id, 'fs_server_recorded', 'freeswitch_server', srv.id,
        { name: d.name, deployment_model: d.deployment_model });
    } else {
      await tq(`UPDATE freeswitch_servers SET name = $2, deployment_model = $3, updated_at = now() WHERE id = $1`,
        [before.id, d.name, d.deployment_model]);
      await writeAudit(tq, req.user.id, 'fs_server_changed', 'freeswitch_server', before.id,
        { from: { name: before.name, deployment_model: before.deployment_model }, to: d });
    }
  });
  res.json(await status());
});

// POST /api/v1/freeswitch-server/grants — record a server owner's approval for one SIP profile (model A)
export const addGrant = asyncHandler(async (req, res) => {
  const d = GrantSchema.parse(req.body);
  await withTransaction(async tq => {
    await lockServer(tq);
    const srv = await getActiveServer(tq);
    if (!srv) throw httpError(409, 'SERVER_NOT_RECORDED', 'Record the FreeSWITCH server first.');
    const { rows: [g] } = await tq(
      `INSERT INTO gateway_ownership_grants (server_id, sip_profile, approved_by, approved_on, reference, recorded_by)
       VALUES ($1,$2,$3,$4::date,$5,$6) RETURNING id`,
      [srv.id, d.sip_profile, d.approved_by, d.approved_on, d.reference ?? null, req.user.id]);
    await writeAudit(tq, req.user.id, 'fs_grant_recorded', 'gateway_ownership_grant', g.id,
      { server_id: srv.id, sip_profile: d.sip_profile, approved_by: d.approved_by, approved_on: d.approved_on, reference: d.reference ?? null });
  });
  res.status(201).json(await status());
});

// DELETE /api/v1/freeswitch-server/grants/:id — withdraw an approval (kept as history, never deleted)
export const revokeGrant = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw httpError(400, 'BAD_ID', 'Not a valid approval id.');
  await withTransaction(async tq => {
    await lockServer(tq);
    const { rows: [g] } = await tq(
      `UPDATE gateway_ownership_grants SET revoked_at = now(), revoked_by = $2
        WHERE id = $1 AND revoked_at IS NULL RETURNING id, server_id, sip_profile`, [id, req.user.id]);
    if (!g) throw httpError(404, 'GRANT_NOT_FOUND', 'No active approval with that id.');
    await writeAudit(tq, req.user.id, 'fs_grant_revoked', 'gateway_ownership_grant', g.id,
      { server_id: g.server_id, sip_profile: g.sip_profile });
  });
  res.json(await status());
});

// GET /api/v1/freeswitch-server/inventory — read-only list of gateway files (never their contents)
export const getInventory = asyncHandler(async (_req, res) => {
  res.json(await gatewayInventory());
});

// POST /api/v1/freeswitch-server/adopt { confirm: true }
export const adopt = asyncHandler(async (req, res) => {
  AdoptSchema.parse(req.body ?? {});
  const inventory = await gatewayInventory();
  if (!inventory.readable) {
    throw httpError(409, 'INVENTORY_UNREADABLE', `The gateway files cannot be checked: ${inventory.reason} Nothing was adopted.`);
  }
  if (inventory.unreadable.length) {
    const err = httpError(409, 'INVENTORY_UNREADABLE',
      `${inventory.unreadable.length} gateway file(s) or folder(s) could not be read, so the list is not complete. Nothing was adopted.`);
    err.httpBody.unreadable = inventory.unreadable;
    throw err;
  }
  await withTransaction(async tq => {
    await lockServer(tq);
    const srv = await getActiveServer(tq);
    if (!srv) throw httpError(409, 'SERVER_NOT_RECORDED', 'Record the FreeSWITCH server first.');
    // D16: no adoption while an ENS campaign may be dialling through a gateway.
    const running = await activeCampaigns(tq);
    if (running.length) {
      const err = httpError(409, 'CAMPAIGN_ACTIVE',
        'An emergency notification is queued, running or paused. Adopt the gateway files when it has finished.');
      err.httpBody.campaigns = running;
      throw err;
    }
    await tq(`UPDATE freeswitch_servers SET adopted_at = now(), updated_at = now() WHERE id = $1`, [srv.id]);
    const count = k => inventory.files.filter(f => f.kind === k).length;
    await writeAudit(tq, req.user.id, srv.adopted_at ? 'fs_server_readopted' : 'fs_server_adopted', 'freeswitch_server', srv.id, {
      legacy: count('legacy'), edited: count('edited'), unknown: count('unknown'), customer: count('customer'), missing: inventory.missing.length,
    });
  });
  res.json({ ...(await status()), inventory });
});
