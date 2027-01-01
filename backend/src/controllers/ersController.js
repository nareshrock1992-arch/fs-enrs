import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { guardedQuery } from '../services/mediaDependencyService.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { withoutPin } from '../services/pinGuard.js';
import { confList, confKick, confMute, confUnmute, confPlay } from '../services/eslService.js';
import { effectiveTenantId, requireTenantForWrite } from '../middleware/tenantScope.js';
import { isEslToken } from '../middleware/conferenceAccess.js';
import { logger } from '../infrastructure/index.js';
import { findIdentityMatches, classifyIdentity, isIdentityViolation, legacyMobileMatch, IDENTITY_LOCK, OTHER_ORG_MESSAGE, CONFLICT_MESSAGE } from '../services/contactIdentity.js';

const str    = (max) => z.string().max(max).optional().nullable();

async function validateGatewayTenant(gatewayId, tenantId) {
  if (!gatewayId) return;
  const { rows: [gw] } = await query(
    `SELECT tenant_id FROM sip_gateways WHERE id = $1 AND deleted_at IS NULL`,
    [gatewayId]
  );
  if (!gw) throw Object.assign(new Error('Gateway not found'), { status: 404 });
  if (gw.tenant_id !== tenantId) throw Object.assign(new Error('Gateway does not belong to this tenant'), { status: 403 });
}
const emptyToNull = z.preprocess(v => (v === '' ? null : v), z.string().nullable().optional());
// W0 PR-A: a stored PIN is 4–12 digits. Blank / null = keep the current PIN. The ERS PIN is never asked of someone
// reporting an emergency (owner 2026-12-31: ERS invocation is open to anyone).
const pinField = z.preprocess(v => (v === '' ? null : v),
  z.string().regex(/^\d{4,12}$/, 'PIN must be 4 to 12 digits').nullable().optional());
const boolDef = (def) => z.boolean().default(def);
const intDef  = (def, min = 0, max = 9999) => z.number().int().min(min).max(max).default(def);

// Gateway name validator — accepts empty/null as null; trims and restricts to
// characters safe for a FreeSWITCH gateway name in a sofia/gateway/<name>/... URI.
const gatewayOverride = z.preprocess(
  v => {
    if (v === '' || v === null || v === undefined) return null;
    return typeof v === 'string' ? v.trim() : v;
  },
  z.string().regex(/^[a-zA-Z0-9\-_.]+$/, 'Only letters, numbers, -, _, . allowed').max(255).nullable()
);

const ErsConfigSchema = z.object({
  organization_id:              z.number().int().positive(),
  name:                         z.string().min(1).max(128),
  description:                  emptyToNull,

  // Bridge numbers (FreeSWITCH conference bridge extensions)
  primary_bridge_number:        emptyToNull,
  secondary_bridge_number:      emptyToNull,
  conference_profile:           z.string().max(64).default('default'),

  // Concurrency / duration
  max_concurrent_conferences:   intDef(2, 1, 10),
  max_conference_duration_min:  intDef(0),              // 0 = unlimited

  // Queue
  queue_enabled:                boolDef(true),
  queue_announcement_audio:     emptyToNull,
  queue_music_path:             emptyToNull,
  queue_timeout_sec:            intDef(0),              // 0 = unlimited
  queue_priority:               intDef(5, 1, 10),
  queue_hold_audio:             emptyToNull,            // legacy compat

  // Recording — Lua channel recording (record_session)
  record_conferences:           boolDef(false),
  recording_directory:          emptyToNull,

  // Conference type + backend-driven recording (migration 027)
  conference_type:              z.enum(['STATIC','DYNAMIC']).default('STATIC'),
  recording_enabled:            boolDef(false),
  recording_mode:               z.enum(['AUTO','MANUAL']).default('MANUAL'),
  recording_trigger:            z.enum(['CONFERENCE_CREATED','FIRST_PARTICIPANT','MODERATOR_JOIN']).default('CONFERENCE_CREATED'),
  recording_format:             z.string().max(8).default('wav'),

  // Conference behaviour (Phase 4 — reserved; stored but not yet enforced)
  max_participants:             intDef(0),        // 0 = unlimited
  conference_lock:              boolDef(false),
  auto_destroy:                 boolDef(true),
  allow_external:               boolDef(false),
  allow_duplicate_responders:   boolDef(false),
  moderator_required:           boolDef(false),
  bridge_timeout_sec:           intDef(0),        // 0 = disabled

  // Retry
  retry_ring_count:             intDef(3),
  retry_ring_interval:          intDef(30),

  // Phase 5 — overall ring-all ceiling: give up ringing after N seconds
  // with nobody answering. null = ring indefinitely (bounded internally
  // by a 2h runaway-guard in ersRingService.js, never user-facing).
  ring_timeout_seconds:         z.number().int().min(10).max(7200).optional().nullable(),

  // Auth / access
  pin:                          pinField,
  allow_rejoin:                 boolDef(true),
  cli_authentication:           boolDef(false),

  // Tier-level retry settings
  primary_retry_count:          intDef(3),
  primary_retry_interval_sec:   intDef(30),
  secondary_retry_count:        intDef(3),
  secondary_retry_interval_sec: intDef(30),

  // Tier group / contact IDs (multi-select)
  primary_group_ids:            z.array(z.number().int().positive()).default([]),
  secondary_group_ids:          z.array(z.number().int().positive()).default([]),
  primary_contact_ids:          z.array(z.number().int().positive()).default([]),
  secondary_contact_ids:        z.array(z.number().int().positive()).default([]),

  is_active: boolDef(true),

  // Gateway — config-level default for responder outbound calls (migration 042)
  sip_gateway_id: z.number().int().positive().optional().nullable(),

  // Manual FreeSWITCH gateway name — overrides sip_gateway_id at dial time (migration 043)
  gateway_override: gatewayOverride,
});

// ── Tier group helpers ────────────────────────────────────────────────────────

async function syncTierGroups(configId, tier, groupIds) {
  await withTransaction(async (tq) => {
    await tq(`DELETE FROM ers_tier_groups WHERE ers_configuration_id = $1 AND tier = $2`, [configId, tier]);
    for (const gid of groupIds) {
      await tq(
        `INSERT INTO ers_tier_groups (ers_configuration_id, tier, group_id)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [configId, tier, gid]
      );
    }
  });
}

async function syncTierContacts(configId, tier, contactIds) {
  await withTransaction(async (tq) => {
    await tq(`DELETE FROM ers_tier_contacts WHERE ers_configuration_id = $1 AND tier = $2`, [configId, tier]);
    for (const cid of contactIds) {
      await tq(
        `INSERT INTO ers_tier_contacts (ers_configuration_id, tier, contact_id)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [configId, tier, cid]
      );
    }
  });
}

async function loadTierData(configId) {
  const [{ rows: gRows }, { rows: cRows }] = await Promise.all([
    query(
      `SELECT etg.tier, rg.id AS group_id, rg.name AS group_name,
              (SELECT COUNT(*) FROM responder_group_members
               WHERE responder_group_id = rg.id)::INT AS member_count
       FROM ers_tier_groups etg
       JOIN responder_groups rg ON rg.id = etg.group_id
       WHERE etg.ers_configuration_id = $1
       ORDER BY etg.tier, rg.name`,
      [configId]
    ),
    query(
      `SELECT etc.tier, c.id AS contact_id,
              c.first_name, c.last_name, c.mobile_number, c.role,
              etc.priority
       FROM ers_tier_contacts etc
       JOIN emergency_contacts c ON c.id = etc.contact_id
       WHERE etc.ers_configuration_id = $1
       ORDER BY etc.tier, etc.priority, c.last_name`,
      [configId]
    ),
  ]);

  return {
    primary_groups:    gRows.filter(r => r.tier === 'primary'),
    secondary_groups:  gRows.filter(r => r.tier === 'secondary'),
    primary_contacts:  cRows.filter(r => r.tier === 'primary'),
    secondary_contacts: cRows.filter(r => r.tier === 'secondary'),
  };
}

// ── List ─────────────────────────────────────────────────────────────────────

export const listConfigurations = asyncHandler(async (req, res) => {
  const page   = Math.max(1, Number(req.query.page)  || 1);
  const limit  = Math.min(200, Number(req.query.limit) || 50);
  const offset = (page - 1) * limit;
  const orgId  = req.query.organization_id || null;

  const { rows } = await query(
    `SELECT e.*,
       o.name AS organization_name,
       (SELECT COUNT(*) FROM ers_tier_groups
        WHERE ers_configuration_id = e.id AND tier = 'primary')::INT   AS primary_group_count,
       (SELECT COUNT(*) FROM ers_tier_groups
        WHERE ers_configuration_id = e.id AND tier = 'secondary')::INT AS secondary_group_count,
       (SELECT COUNT(*) FROM ers_tier_contacts
        WHERE ers_configuration_id = e.id AND tier = 'primary')::INT   AS primary_contact_count,
       (SELECT COUNT(*) FROM ers_tier_contacts
        WHERE ers_configuration_id = e.id AND tier = 'secondary')::INT AS secondary_contact_count,
       (SELECT COUNT(*) FROM ers_incidents i
        WHERE i.ers_configuration_id = e.id AND i.status = 'ACTIVE')::INT AS active_incidents,
       (SELECT COUNT(*) FROM ers_queues q
        WHERE q.ers_configuration_id = e.id AND q.status = 'QUEUED')::INT AS queued_count
     FROM ers_configurations e
     LEFT JOIN organizations o ON o.id = e.organization_id
     WHERE e.deleted_at IS NULL
       AND ($4::int IS NULL OR e.tenant_id = $4)
       AND ($1::int IS NULL OR e.organization_id = $1)
     ORDER BY e.name
     LIMIT $2 OFFSET $3`,
    [orgId, limit, offset, effectiveTenantId(req)]
  );
  const { rows: cnt } = await query(
    `SELECT COUNT(*)::INT AS total FROM ers_configurations
     WHERE deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2) AND ($1::int IS NULL OR organization_id = $1)`,
    [orgId, effectiveTenantId(req)]
  );
  res.json({ configurations: rows.map(withoutPin), total: cnt[0].total, page, limit });
});

// ── Get ──────────────────────────────────────────────────────────────────────

export const getConfiguration = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT e.*, o.name AS organization_name
     FROM ers_configurations e
     LEFT JOIN organizations o ON o.id = e.organization_id
     WHERE e.id = $1 AND e.deleted_at IS NULL AND ($2::int IS NULL OR e.tenant_id = $2)`,
    [req.params.id, effectiveTenantId(req)]
  );
  if (!rows[0]) return res.status(404).json({ error: 'ERS configuration not found' });

  const [tierData, activeResult] = await Promise.all([
    loadTierData(req.params.id),
    query(
      `SELECT i.*, COUNT(r.id)::INT AS responder_count
       FROM ers_incidents i
       LEFT JOIN ers_incident_responders r ON r.ers_incident_id = i.id
       WHERE i.ers_configuration_id = $1 AND i.status = 'ACTIVE' AND i.deleted_at IS NULL
       GROUP BY i.id ORDER BY i.started_at DESC`,
      [req.params.id]
    ),
  ]);

  res.json({ ...withoutPin(rows[0]), ...tierData, active_incidents: activeResult.rows });
});

// ── Create ───────────────────────────────────────────────────────────────────

// ── Settings that are stored but not available yet (ISSUE-006 / ISSUE-007, Batch 2) ─────────────────────
// No call uses these values yet. Saved values are kept exactly as they are; the API refuses any CHANGE so that
// nobody sets a value expecting behaviour that does not exist. Sending the saved value back (as the screen
// does) is fine. A new configuration may only use the defaults.
export const NOT_ENFORCED_DEFAULTS = Object.freeze({
  max_participants: 0, conference_lock: false, auto_destroy: true, allow_external: false,
  allow_duplicate_responders: false, moderator_required: false, bridge_timeout_sec: 0,
});
const NOT_AVAILABLE_TRIGGER = 'MODERATOR_JOIN';

/** Plain-words 400 when the request changes a not-available setting; `current` = saved row (null on create). */
export function notEnforcedChange(body, current) {
  const changed = Object.keys(NOT_ENFORCED_DEFAULTS).filter((k) => {
    if (body[k] === undefined) return false;
    const saved = current ? current[k] : NOT_ENFORCED_DEFAULTS[k];
    return body[k] !== (k.endsWith('_sec') || k === 'max_participants' ? Number(saved) : saved);
  });
  const trigger = body.recording_trigger === NOT_AVAILABLE_TRIGGER
    && (current ? current.recording_trigger : null) !== NOT_AVAILABLE_TRIGGER;
  if (!changed.length && !trigger) return null;
  const parts = [];
  if (trigger) parts.push('the recording trigger "Moderator joins" is not available yet');
  if (changed.length) parts.push(`these conference settings are not enforced yet and cannot be changed: ${changed.join(', ')}`);
  return Object.assign(new Error(`Not saved: ${parts.join('; ')}.`), { status: 400 });
}

export const createConfiguration = asyncHandler(async (req, res) => {
  const d = ErsConfigSchema.parse(req.body);
  const refused = notEnforcedChange(d, null);
  if (refused) return res.status(400).json({ error: refused.message });
  const tenantId = requireTenantForWrite(req);
  await validateGatewayTenant(d.sip_gateway_id, tenantId);

  const { rows } = await guardedQuery([d.queue_announcement_audio, d.queue_hold_audio, d.queue_music_path])(
    `INSERT INTO ers_configurations (
       organization_id, tenant_id, name, description,
       primary_bridge_number, secondary_bridge_number, conference_profile,
       max_concurrent_conferences, max_conference_duration_min,
       queue_enabled, queue_announcement_audio, queue_music_path,
       queue_timeout_sec, queue_priority, queue_hold_audio,
       record_conferences, recording_directory,
       conference_type, recording_enabled, recording_mode,
       recording_trigger, recording_format,
       max_participants, conference_lock, auto_destroy,
       allow_external, allow_duplicate_responders, moderator_required, bridge_timeout_sec,
       retry_ring_count, retry_ring_interval,
       pin, allow_rejoin, cli_authentication,
       primary_retry_count, primary_retry_interval_sec,
       secondary_retry_count, secondary_retry_interval_sec,
       is_active, ring_timeout_seconds, sip_gateway_id, gateway_override
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
       $18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,
       $30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42
     ) RETURNING *`,
    [
      d.organization_id, tenantId, d.name, d.description,
      d.primary_bridge_number, d.secondary_bridge_number, d.conference_profile,
      d.max_concurrent_conferences, d.max_conference_duration_min,
      d.queue_enabled, d.queue_announcement_audio, d.queue_music_path,
      d.queue_timeout_sec, d.queue_priority, d.queue_hold_audio ?? null,
      d.record_conferences, d.recording_directory,
      d.conference_type, d.recording_enabled, d.recording_mode,
      d.recording_trigger, d.recording_format,
      d.max_participants, d.conference_lock, d.auto_destroy,
      d.allow_external, d.allow_duplicate_responders, d.moderator_required, d.bridge_timeout_sec,
      d.retry_ring_count, d.retry_ring_interval,
      d.pin, d.allow_rejoin, d.cli_authentication,
      d.primary_retry_count, d.primary_retry_interval_sec,
      d.secondary_retry_count, d.secondary_retry_interval_sec,
      d.is_active, d.ring_timeout_seconds ?? null, d.sip_gateway_id ?? null, d.gateway_override ?? null,
    ]
  );
  const cfg = rows[0];

  await Promise.all([
    syncTierGroups(cfg.id, 'primary',   d.primary_group_ids),
    syncTierGroups(cfg.id, 'secondary', d.secondary_group_ids),
    syncTierContacts(cfg.id, 'primary',   d.primary_contact_ids),
    syncTierContacts(cfg.id, 'secondary', d.secondary_contact_ids),
  ]);

  const tierData = await loadTierData(cfg.id);
  res.status(201).json({ ...withoutPin(cfg), ...tierData });
});

// ── Update ───────────────────────────────────────────────────────────────────

export const updateConfiguration = asyncHandler(async (req, res) => {
  const d = ErsConfigSchema.partial().parse(req.body);
  const tenantId = effectiveTenantId(req);
  const { rows: [saved] } = await query(
    `SELECT recording_trigger, ${Object.keys(NOT_ENFORCED_DEFAULTS).join(', ')} FROM ers_configurations
      WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2)`, [req.params.id, tenantId]);
  if (!saved) return res.status(404).json({ error: 'ERS configuration not found' });
  const refused = notEnforcedChange(d, saved);
  if (refused) return res.status(400).json({ error: refused.message });
  await validateGatewayTenant(d.sip_gateway_id, tenantId);

  // Three-way gateway_override update semantics:
  //   key absent from body  → preserve existing DB value (CASE returns gateway_override)
  //   key present, non-null → write the new value       (CASE returns $43)
  //   key present, null     → explicitly clear to NULL   (CASE returns $43 = null)
  const gatewayOverrideInBody = Object.prototype.hasOwnProperty.call(req.body, 'gateway_override');

  const { rows } = await guardedQuery([d.queue_announcement_audio, d.queue_hold_audio, d.queue_music_path])(
    `UPDATE ers_configurations SET
       name                         = COALESCE($2,  name),
       description                  = COALESCE($3,  description),
       primary_bridge_number        = COALESCE($4,  primary_bridge_number),
       secondary_bridge_number      = COALESCE($5,  secondary_bridge_number),
       conference_profile           = COALESCE($6,  conference_profile),
       max_concurrent_conferences   = COALESCE($7,  max_concurrent_conferences),
       max_conference_duration_min  = COALESCE($8,  max_conference_duration_min),
       queue_enabled                = COALESCE($9,  queue_enabled),
       queue_announcement_audio     = COALESCE($10, queue_announcement_audio),
       queue_music_path             = COALESCE($11, queue_music_path),
       queue_timeout_sec            = COALESCE($12, queue_timeout_sec),
       queue_priority               = COALESCE($13, queue_priority),
       queue_hold_audio             = COALESCE($14, queue_hold_audio),
       record_conferences           = COALESCE($15, record_conferences),
       recording_directory          = COALESCE($16, recording_directory),
       conference_type              = COALESCE($17, conference_type),
       recording_enabled            = COALESCE($18, recording_enabled),
       recording_mode               = COALESCE($19, recording_mode),
       recording_trigger            = COALESCE($20, recording_trigger),
       recording_format             = COALESCE($21, recording_format),
       max_participants             = COALESCE($22, max_participants),
       conference_lock              = COALESCE($23, conference_lock),
       auto_destroy                 = COALESCE($24, auto_destroy),
       allow_external               = COALESCE($25, allow_external),
       allow_duplicate_responders   = COALESCE($26, allow_duplicate_responders),
       moderator_required           = COALESCE($27, moderator_required),
       bridge_timeout_sec           = COALESCE($28, bridge_timeout_sec),
       retry_ring_count             = COALESCE($29, retry_ring_count),
       retry_ring_interval          = COALESCE($30, retry_ring_interval),
       pin                          = COALESCE($31, pin),
       allow_rejoin                 = COALESCE($32, allow_rejoin),
       cli_authentication           = COALESCE($33, cli_authentication),
       primary_retry_count          = COALESCE($34, primary_retry_count),
       primary_retry_interval_sec   = COALESCE($35, primary_retry_interval_sec),
       secondary_retry_count        = COALESCE($36, secondary_retry_count),
       secondary_retry_interval_sec = COALESCE($37, secondary_retry_interval_sec),
       is_active                    = COALESCE($38, is_active),
       tenant_id                    = COALESCE(tenant_id, $39),
       ring_timeout_seconds         = COALESCE($40, ring_timeout_seconds),
       sip_gateway_id               = CASE WHEN $41::int IS NOT NULL THEN $41 ELSE sip_gateway_id END,
       gateway_override             = CASE WHEN $42::boolean THEN $43 ELSE gateway_override END,
       updated_at                   = now()
     WHERE id = $1 AND deleted_at IS NULL AND ($39::int IS NULL OR tenant_id = $39) RETURNING *`,
    [
      req.params.id,
      d.name, d.description,
      d.primary_bridge_number, d.secondary_bridge_number, d.conference_profile,
      d.max_concurrent_conferences, d.max_conference_duration_min,
      d.queue_enabled, d.queue_announcement_audio, d.queue_music_path,
      d.queue_timeout_sec, d.queue_priority, d.queue_hold_audio,
      d.record_conferences, d.recording_directory,
      d.conference_type, d.recording_enabled, d.recording_mode,
      d.recording_trigger, d.recording_format,
      d.max_participants, d.conference_lock, d.auto_destroy,
      d.allow_external, d.allow_duplicate_responders, d.moderator_required, d.bridge_timeout_sec,
      d.retry_ring_count, d.retry_ring_interval,
      d.pin, d.allow_rejoin, d.cli_authentication,
      d.primary_retry_count, d.primary_retry_interval_sec,
      d.secondary_retry_count, d.secondary_retry_interval_sec,
      d.is_active,
      tenantId,
      d.ring_timeout_seconds,
      d.sip_gateway_id ?? null,
      gatewayOverrideInBody,     // $42 — boolean: was gateway_override key present in body?
      d.gateway_override,        // $43 — validated value (null when explicitly cleared)
    ]
  );
  if (!rows[0]) return res.status(404).json({ error: 'ERS configuration not found' });

  const updates = [];
  if (d.primary_group_ids   !== undefined) updates.push(syncTierGroups(req.params.id,   'primary',   d.primary_group_ids));
  if (d.secondary_group_ids !== undefined) updates.push(syncTierGroups(req.params.id,   'secondary', d.secondary_group_ids));
  if (d.primary_contact_ids   !== undefined) updates.push(syncTierContacts(req.params.id, 'primary',   d.primary_contact_ids));
  if (d.secondary_contact_ids !== undefined) updates.push(syncTierContacts(req.params.id, 'secondary', d.secondary_contact_ids));
  await Promise.all(updates);

  const tierData = await loadTierData(req.params.id);
  res.json({ ...withoutPin(rows[0]), ...tierData });
});

// ── Delete ───────────────────────────────────────────────────────────────────

export const deleteConfiguration = asyncHandler(async (req, res) => {
  const { rowCount } = await query(
    `UPDATE ers_configurations SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2)`,
    [req.params.id, effectiveTenantId(req)]
  );
  if (!rowCount) return res.status(404).json({ error: 'ERS configuration not found' });
  res.status(204).end();
});

// ── Broadcast-users upsert (Phase 5 C3 — external-facing, documented in
//    docs/API_REFERENCE.md) ─────────────────────────────────────────────────
//
// Spec: "user list updated by invoking API." Upserts {name, extension,
// mobile} rows into emergency_contacts and links them to a responder
// group (which ENS configs and ERS tiers both reference). Contacts are matched
// by normalised extension / mobile number with the platform-wide identity rules
// of services/contactIdentity.js (one number = one contact).

const BroadcastUsersSchema = z.object({
  organization_id:  z.number().int().positive(),
  group_name:       z.string().min(1).max(128),
  users: z.array(z.object({
    name:      z.string().min(1).max(128),
    extension: z.string().max(32).optional().nullable(),
    mobile:    z.string().min(1).max(32),
  })).min(1).max(500),
});

export const upsertBroadcastUsers = asyncHandler(async (req, res) => {
  const d = BroadcastUsersSchema.parse(req.body);

  // Verify the target organization belongs to the caller's tenant.
  const tenantId = effectiveTenantId(req);
  const { rows: [org] } = await query(
    `SELECT id, tenant_id FROM organizations WHERE id = $1 AND deleted_at IS NULL
       AND ($2::int IS NULL OR tenant_id = $2)`,
    [d.organization_id, tenantId]
  );
  if (!org) return res.status(404).json({ error: 'Organization not found' });

  const summary = await withTransaction(async tq => {
    // Group: find-or-create by (organization, name)
    const { rows: [existingGroup] } = await tq(
      `SELECT id FROM responder_groups
       WHERE organization_id = $1 AND name = $2 AND deleted_at IS NULL`,
      [d.organization_id, d.group_name]
    );
    let groupId = existingGroup?.id;
    if (!groupId) {
      const { rows: [g] } = await tq(
        `INSERT INTO responder_groups (organization_id, name, is_active)
         VALUES ($1, $2, true) RETURNING id`,
        [d.organization_id, d.group_name]
      );
      groupId = g.id;
    }

    // Contact identity: the platform-wide rules of services/contactIdentity.js (the same
    // as POST /contacts and the import). Same organization → update; another
    // organization's identifier or a split match → that user is rejected (reported).
    await tq(IDENTITY_LOCK);
    let created = 0, updated = 0;
    const rejected = [];
    for (const [index, user] of d.users.entries()) {
      const [firstName, ...rest] = user.name.trim().split(/\s+/);
      const lastName = rest.join(' ') || '-';

      let cls = classifyIdentity(
        await findIdentityMatches(tq, { extension: user.extension ?? null, mobile: user.mobile }), d.organization_id);
      if (cls.kind === 'other_organization' || cls.kind === 'conflict') {
        rejected.push({ index, error: cls.kind === 'other_organization' ? OTHER_ORG_MESSAGE[cls.field] : CONFLICT_MESSAGE });
        continue;
      }
      if (cls.kind === 'new') {
        // Compatibility with this API's original match key: a contact of this organization
        // whose mobile ends in the same 9 digits (e.g. 0501234567 vs +966501234567) is the
        // same user — unless both numbers carry different country codes (legacyMobileMatch).
        // Safe for uniqueness: neither identifier is held by any contact.
        const last9 = user.mobile.replace(/\D/g, '').slice(-9);
        const { rows: candidates } = await tq(
          `SELECT id, mobile_number FROM emergency_contacts
           WHERE organization_id = $1 AND deleted_at IS NULL
             AND RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', '', 'g'), 9) = $2
           ORDER BY id`,
          [d.organization_id, last9]
        );
        const legacy = candidates.find((c) => legacyMobileMatch(c.mobile_number, user.mobile));
        if (legacy) cls = { kind: 'update', contact: legacy, matchedBy: 'mobile' };
      }

      let contactId;
      if (cls.kind === 'update') {
        const { rows: [c] } = await tq(
          `UPDATE emergency_contacts
           SET first_name = $2, last_name = $3, extension_number = COALESCE($4, extension_number),
               mobile_number = $5, is_active = true, updated_at = now()
           WHERE id = $1 RETURNING id`,
          [cls.contact.id, firstName, lastName, user.extension ?? null, user.mobile]
        );
        contactId = c.id;
        updated++;
      } else {
        const { rows: [c] } = await tq(
          `INSERT INTO emergency_contacts
             (organization_id, first_name, last_name, mobile_number, extension_number, is_active)
           VALUES ($1, $2, $3, $4, $5, true) RETURNING id`,
          [d.organization_id, firstName, lastName, user.mobile, user.extension ?? null]
        );
        contactId = c.id;
        created++;
      }

      await tq(
        `INSERT INTO responder_group_members (responder_group_id, emergency_contact_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [groupId, contactId]
      );
    }

    return { group_id: groupId, created, updated, rejected };
  }).catch((err) => {
    if (isIdentityViolation(err)) {
      throw Object.assign(new Error('An extension or mobile number was just assigned to another contact; try again'), { status: 409 });
    }
    throw err;
  });

  // Audit summary (counts only), same convention as the contacts import.
  try {
    await query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, tenant_id)
       VALUES ($1, 'contacts_imported', 'emergency_contact', NULL, $2, $3)`,
      [req.user?.id ?? null, JSON.stringify({ role: req.user?.role ?? null, scope_tenant_id: tenantId,
        tenant_id: org.tenant_id, organization_id: d.organization_id, source: 'ers_broadcast_users',
        total_rows: d.users.length, inserted: summary.created, updated: summary.updated, conflicts: summary.rejected.length }),
       org.tenant_id ?? null]
    );
  } catch (err) {
    logger.error({ module: 'contacts', action: 'contacts_imported', err: err.message }, 'Contact audit failed');
  }

  res.json({ success: true, ...summary, total: d.users.length });
});

// ── Toggle ───────────────────────────────────────────────────────────────────

export const toggleActive = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `UPDATE ers_configurations SET is_active = NOT is_active, updated_at = now()
     WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2) RETURNING id, is_active`,
    [req.params.id, effectiveTenantId(req)]
  );
  if (!rows[0]) return res.status(404).json({ error: 'ERS configuration not found' });
  res.json(rows[0]);
});

// ── Tier groups endpoint (GET / PUT) ─────────────────────────────────────────

export const getTierGroups = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const { rows: [cfg] } = await query(
    `SELECT id FROM ers_configurations WHERE id = $1 AND deleted_at IS NULL
       AND ($2::int IS NULL OR tenant_id = $2)`,
    [req.params.id, tenantId]
  );
  if (!cfg) return res.status(404).json({ error: 'ERS configuration not found' });
  const tierData = await loadTierData(req.params.id);
  res.json(tierData);
});

export const updateTierGroups = asyncHandler(async (req, res) => {
  const tenantId = effectiveTenantId(req);
  const { rows: [cfg] } = await query(
    `SELECT id FROM ers_configurations WHERE id = $1 AND deleted_at IS NULL
       AND ($2::int IS NULL OR tenant_id = $2)`,
    [req.params.id, tenantId]
  );
  if (!cfg) return res.status(404).json({ error: 'ERS configuration not found' });

  const {
    primary_group_ids    = [],
    secondary_group_ids  = [],
    primary_contact_ids  = [],
    secondary_contact_ids = [],
  } = req.body;

  await Promise.all([
    syncTierGroups(req.params.id,   'primary',   primary_group_ids.map(Number)),
    syncTierGroups(req.params.id,   'secondary', secondary_group_ids.map(Number)),
    syncTierContacts(req.params.id, 'primary',   primary_contact_ids.map(Number)),
    syncTierContacts(req.params.id, 'secondary', secondary_contact_ids.map(Number)),
  ]);

  const tierData = await loadTierData(req.params.id);
  res.json(tierData);
});

// ── ERS Incidents ─────────────────────────────────────────────────────────────

export const listIncidents = asyncHandler(async (req, res) => {
  const status = req.query.status || null;
  const { rows } = await query(
    `SELECT i.*,
       e.name AS ers_name,
       COUNT(r.id)::INT AS responder_count
     FROM ers_incidents i
     JOIN ers_configurations e ON e.id = i.ers_configuration_id
     LEFT JOIN ers_incident_responders r ON r.ers_incident_id = i.id
     WHERE i.deleted_at IS NULL
       AND ($3::int IS NULL OR i.tenant_id = $3)
       AND ($1::text IS NULL OR i.status = $1)
     GROUP BY i.id, e.name
     ORDER BY i.started_at DESC
     LIMIT $2`,
    [status, Number(req.query.limit) || 50, effectiveTenantId(req)]
  );
  res.json(rows);
});

export const createIncident = asyncHandler(async (req, res) => {
  const {
    ers_configuration_id,
    caller_number,
    caller_name,
    conference_room,
    group_type,
    recording_path,
  } = req.body;

  const incident = await withTransaction(async (tq) => {
    const callerTenantId = effectiveTenantId(req);
    const { rows: cfgRows } = await tq(
      `SELECT id, tenant_id, max_concurrent_conferences, queue_enabled
       FROM ers_configurations
       WHERE id = $1 AND is_active = true AND deleted_at IS NULL
         AND ($2::int IS NULL OR tenant_id = $2)
       FOR UPDATE`,
      [ers_configuration_id, callerTenantId]
    );
    if (!cfgRows[0]) throw Object.assign(new Error('ERS configuration not found'), { status: 404 });
    const cfg = cfgRows[0];

    const { rows: cntRows } = await tq(
      `SELECT COUNT(*)::INT AS active FROM ers_incidents
       WHERE ers_configuration_id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL`,
      [ers_configuration_id]
    );
    const isQueued = cntRows[0].active >= cfg.max_concurrent_conferences;

    if (isQueued && !cfg.queue_enabled) {
      throw Object.assign(new Error('All conferences active and queue is disabled'), { status: 409 });
    }

    const { rows: incRows } = await tq(
      `INSERT INTO ers_incidents
         (ers_configuration_id, tenant_id, caller_number, caller_name, conference_room,
          group_type, recording_path, status, queued_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        ers_configuration_id, cfg.tenant_id,
        caller_number, caller_name, conference_room, group_type, recording_path,
        isQueued ? 'QUEUED' : 'ACTIVE',
        isQueued ? new Date() : null,
      ]
    );

    if (isQueued) {
      const { rows: qRows } = await tq(
        `SELECT COALESCE(MAX(position), 0) + 1 AS next_pos
         FROM ers_queues WHERE ers_configuration_id = $1 AND status = 'QUEUED'`,
        [ers_configuration_id]
      );
      await tq(
        `INSERT INTO ers_queues
           (ers_configuration_id, incident_id, position, status, caller_number, queued_reason)
         VALUES ($1,$2,$3,'QUEUED',$4,'max_concurrent_reached')`,
        [ers_configuration_id, incRows[0].id, qRows[0].next_pos, caller_number]
      );
    }

    return { ...incRows[0], queued: isQueued };
  });

  res.status(201).json(incident);
});

export const completeIncident = asyncHandler(async (req, res) => {
  const idParam = req.params.id;
  const isUuid  = /^[0-9a-f-]{36}$/i.test(idParam);
  const where   = isUuid ? 'incident_uuid = $1' : 'id = $1';
  const { recording_file } = req.body || {};

  const tenantId = effectiveTenantId(req);
  const result = await withTransaction(async (tq) => {
    const { rows } = await tq(
      `UPDATE ers_incidents
       SET status = 'COMPLETED', ended_at = now(),
           recording_path = COALESCE($3, recording_path)
       WHERE ${where} AND deleted_at IS NULL
         AND ($2::int IS NULL OR tenant_id = $2)
       RETURNING *`,
      [idParam, tenantId, recording_file || null]
    );
    if (!rows[0]) throw Object.assign(new Error('Incident not found'), { status: 404 });
    const incident = rows[0];

    const { rows: nextQ } = await tq(
      `SELECT q.id AS queue_id, q.incident_id FROM ers_queues q
       WHERE q.ers_configuration_id = $1 AND q.status = 'QUEUED'
       ORDER BY q.position ASC LIMIT 1
       FOR UPDATE`,
      [incident.ers_configuration_id]
    );

    let dequeued = null;
    if (nextQ[0]) {
      await tq(
        `UPDATE ers_incidents SET status = 'ACTIVE', dequeued_at = now() WHERE id = $1`,
        [nextQ[0].incident_id]
      );
      const { rows: dq } = await tq(
        `UPDATE ers_queues SET status = 'DEQUEUED', dequeued_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [nextQ[0].queue_id]
      );
      dequeued = dq[0];
    }

    return { incident, dequeued };
  });

  res.json({ ...result.incident, dequeued: result.dequeued });
});

export const listResponders = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT r.*, c.first_name, c.last_name, c.mobile_number, c.role
     FROM ers_incident_responders r
     JOIN emergency_contacts c ON c.id = r.emergency_contact_id
     WHERE r.ers_incident_id = $1
     ORDER BY r.join_time NULLS LAST`,
    [req.params.id]
  );
  res.json(rows);
});

export const getQueue = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT q.*, e.name AS ers_name, i.started_at
     FROM ers_queues q
     JOIN ers_configurations e ON e.id = q.ers_configuration_id
     LEFT JOIN ers_incidents  i ON i.id = q.incident_id
     WHERE q.status = 'QUEUED' AND ($1::int IS NULL OR e.tenant_id = $1)
     ORDER BY q.ers_configuration_id, q.position`,
    [effectiveTenantId(req)]
  );
  res.json(rows);
});

// ── Single incident detail (with responders + participants) ───────────────────

export const getIncident = asyncHandler(async (req, res) => {
  const { uuid } = req.params;
  const { rows: [incident] } = await query(
    `SELECT i.*, e.name AS ers_name,
            e.primary_bridge_number, e.secondary_bridge_number,
            e.record_conferences, e.queue_enabled
     FROM ers_incidents i
     JOIN ers_configurations e ON e.id = i.ers_configuration_id
     WHERE i.incident_uuid = $1 AND i.deleted_at IS NULL AND ($2::int IS NULL OR i.tenant_id = $2)`,
    [uuid, effectiveTenantId(req)]
  );
  if (!incident) return res.status(404).json({ error: 'Incident not found' });

  const [{ rows: responders }, { rows: participants }] = await Promise.all([
    query(
      `SELECT r.*,
              c.first_name, c.last_name, c.mobile_number, c.extension_number, c.role AS contact_role
       FROM ers_incident_responders r
       LEFT JOIN emergency_contacts c ON c.id = r.emergency_contact_id
       WHERE r.ers_incident_id = $1
       ORDER BY r.join_time NULLS LAST`,
      [incident.id]
    ),
    query(
      `SELECT p.*, c.first_name, c.last_name
       FROM ers_incident_participants p
       LEFT JOIN emergency_contacts c ON c.id = p.contact_id
       WHERE p.incident_id = $1
       ORDER BY p.joined_at`,
      [incident.id]
    ).catch(() => ({ rows: [] })), // participants table may not exist in all envs
  ]);

  res.json({ ...incident, responders, participants });
});

// ── Complete incident (external / supervisor-facing) ──────────────────────────

export const completeIncidentExternal = asyncHandler(async (req, res) => {
  // Delegate to internal completion logic for consistent queue promotion
  const { completeIncidentCore } = await import('./internal/ersInternalController.js');
  const result = await completeIncidentCore(req.params.uuid, req.body?.recording_file || null);
  if (!result) return res.status(404).json({ error: 'Incident not found or already completed' });
  res.json({ ok: true, ...result });
});

// ── Cancel a queued incident ──────────────────────────────────────────────────

export const cancelQueuedIncident = asyncHandler(async (req, res) => {
  const { uuid } = req.params;
  const cancelTenantId = effectiveTenantId(req);
  const result = await withTransaction(async tq => {
    const { rows: [incident] } = await tq(
      `UPDATE ers_incidents
       SET status = 'CANCELLED', cancelled_at = now()
       WHERE incident_uuid = $1 AND status = 'QUEUED' AND deleted_at IS NULL
         AND ($2::int IS NULL OR tenant_id = $2)
       RETURNING *`,
      [uuid, cancelTenantId]
    );
    if (!incident) throw Object.assign(new Error('Queued incident not found'), { status: 404 });

    await tq(
      `UPDATE ers_queues SET status = 'CANCELLED', cancelled_at = now(), updated_at = now()
       WHERE incident_id = $1 AND status = 'QUEUED'`,
      [incident.id]
    );

    try {
      const { emitInternal } = await import('../services/socketService.js');
      emitInternal('enrs::ers_incident_ended', { incident_uuid: uuid, ended_at: new Date().toISOString(), status: 'CANCELLED' }, incident.tenant_id);
    } catch (err) {
      console.warn('[ers] cancelQueuedIncident socket emit failed:', err.message);
    }

    return incident;
  });
  res.json({ ok: true, incident: result });
});

// ── Conference control — live member list ─────────────────────────────────────


export const getConferenceMembers = asyncHandler(async (req, res) => {
  const { room } = req.params;
  const members = await confList(room);
  // Enrich with DB responder data where possible
  const numbers = members.map(m => m.callerNum).filter(Boolean);
  let dbMap = {};
  if (numbers.length) {
    const { rows } = await query(
      `SELECT c.mobile_number, c.extension_number, c.first_name, c.last_name, c.role
       FROM emergency_contacts c
       WHERE c.deleted_at IS NULL
         AND (c.extension_number = ANY($1) OR
              RIGHT(REGEXP_REPLACE(c.mobile_number,'[^0-9]','','g'),9) = ANY(
                SELECT RIGHT(REGEXP_REPLACE(n,'[^0-9]','','g'),9) FROM unnest($1::text[]) n
              ))`,
      [numbers]
    );
    for (const r of rows) {
      const key = r.extension_number || r.mobile_number?.replace(/\D/g,'').slice(-9);
      if (key) dbMap[key] = r;
    }
  }

  const enriched = members.map(m => {
    const key = m.callerNum?.replace(/\D/g,'').slice(-9);
    const contact = dbMap[m.callerNum] || dbMap[key] || null;
    return {
      ...m,
      displayName: contact
        ? `${contact.first_name} ${contact.last_name}`.trim()
        : m.callerName || m.callerNum,
      contactRole: contact?.role || null,
    };
  });

  res.json({ room, members: enriched });
});

// ── Conference control — kick member ─────────────────────────────────────────

export const kickConferenceMember = asyncHandler(async (req, res) => {
  const { room } = req.params;
  const { member_id } = req.body;
  if (!/^\d{1,10}$/.test(String(member_id ?? ''))) return res.status(400).json({ error: 'member_id must be a number' });
  await confKick(room, member_id);
  res.json({ ok: true, room, member_id });
});

// ── Conference control — mute / unmute member ─────────────────────────────────

export const muteConferenceMember = asyncHandler(async (req, res) => {
  const { room } = req.params;
  const { member_id, muted } = req.body;
  if (!/^\d{1,10}$/.test(String(member_id ?? ''))) return res.status(400).json({ error: 'member_id must be a number' });
  if (muted) {
    await confMute(room, member_id);
  } else {
    await confUnmute(room, member_id);
  }
  res.json({ ok: true, room, member_id, muted: !!muted });
});

// ── Conference control — inject audio ────────────────────────────────────────

export const playConferenceAudio = asyncHandler(async (req, res) => {
  const { room } = req.params;
  const { audio_path } = req.body;
  if (!isEslToken(audio_path)) return res.status(400).json({ error: 'audio_path required (one file path, no spaces)' });
  await confPlay(room, audio_path);
  res.json({ ok: true, room, audio_path });
});
