/**
 * D-2 — remove a deleted gateway from FreeSWITCH safely, then free its name.
 * Plan: FS-ENGINEERING/feature-briefs/0G1_D2_GATEWAY_CLEANUP_PLAN.md (v2, owner-approved 2026-12-25, decisions 1–4).
 * Contract: GLOBAL_GATEWAY_NAME_UNIQUENESS.md §6, rules R-1…R-10.
 *
 * Order for one gateway name (plan §3.3):
 *   1  per-name → per-profile try-locks (withGatewayLocks, the deploy's rule); busy → "try again", nothing done;
 *      the holding rows (deleted, deployed, not released) are read again under the locks.
 *   2  checks under the shared server lock, released before any ESL command (as deploy):
 *      a server recorded/adopted, profile allowed · b R-1 no active deployed row of the name ·
 *      0 leftover backup of an earlier, interrupted removal (finished → release; else undone) ·
 *      c not dialled by name by the same tenant (ENS campaign destinations, ENS override / sip_gateway,
 *        ERS override; other tenants → operator log only; dialplan / IVR text → warning) ·
 *      d R-3 content proof of the file (marker + fingerprint = deployed_checksum or what the row would
 *        write now), R-9 no-file branches, other profile / other definer / unreadable → kept.
 *   3  the checked file is moved aside to .<name>.xml.<ms>.<random>.removed and re-checked.
 *   4  reloadxml (+OK [Success] only) → killgw → wait gone → settle (gatewayRuntime.removeLoadedGateway).
 *   8  FreeSWITCH no longer runs it AND no file at the path → runtime_released_at on all holding rows of the
 *      name + audit, as the last statements of the transaction that holds the name and profile locks
 *      (so the release commits exactly when the locks are let go; nothing can run in between) → commit →
 *      the backup is deleted (it holds the SIP password).
 *   9  any failure after step 3 puts the file back (after killgw: reloadxml → wait gone → settle → rescan →
 *      verify); nothing is released.
 * Result: { runtime: 'removed' | 'released' | 'waiting' | 'kept', reason, warnings }. Messages are for the
 * admin: plain words, no server paths, nothing about other tenants. Details go to the operator log.
 */

import path from 'path';
import { query, withTransaction } from '../db/pool.js';
import { eslCommand } from './eslService.js';
import { deployRefusal, SERVER_LOCK_SQL, writeAudit } from './fsServerService.js';
import {
  inspectGatewayFile, otherFileDefinesGateway, findGatewayBackups, moveGatewayFileAside,
  restoreGatewayFile, deleteGatewayBackup, pathOccupied,
} from './gatewayFileWriter.js';
import {
  DEPLOY_PROFILE, RELOADXML_OK, gatewayStatus, liveMatches, gatewayNameAllowed, gatewayFilePath,
  withGatewayLocks, removeLoadedGateway, waitGatewayGone, settleAfterRemoval, loadGateway,
} from './gatewayRuntime.js';
import { generateGatewayXml, gatewayContentChecksum } from '../utils/gatewayXmlGenerator.js';
import { gatewayXmlInput, gatewayChecksumMatches } from './gatewayPassword.js';
import { logger } from '../infrastructure/logger.js';
import { withFsWriterScope, acquireInScope, releaseInScope, fenceMutation } from './fsWriterLock.js';

// Shown (deploy_message) on a released gateway whose backup could not be deleted after the removal.
export const CLEANUP_FILE_LEFT =
  'Removed from FreeSWITCH, but a clean-up file was left on the server. Ask the server operator to delete it, or try again.';

const HOLDING_SQL = `
  SELECT * FROM sip_gateways
   WHERE name_key = lower($1::text COLLATE "C")
     AND deleted_at IS NOT NULL AND last_deployed_at IS NOT NULL AND runtime_released_at IS NULL
   ORDER BY last_deployed_at DESC, id DESC`;

// R-1: an active gateway of the name that was deployed runs from this very file.
const ACTIVE_DEPLOYED_SQL = `
  SELECT id, name FROM sip_gateways
   WHERE name_key = lower($1::text COLLATE "C") AND deleted_at IS NULL AND last_deployed_at IS NOT NULL
   LIMIT 1`;

// Still dialled by name (plan §2 / §3.3 2c), compared lower(trim()). By-id references (sip_gateway_id,
// gateway_id) already skip deleted gateways and need no check.
const NAMED_USE_SQL = `
  SELECT kind, tenant_id, config_id, config_name FROM (
    SELECT 'ens_campaign' AS kind, cfg.tenant_id, cfg.id AS config_id, cfg.name AS config_name
      FROM ens_campaigns c
      JOIN ens_campaign_destinations d ON d.campaign_id = c.id
      JOIN ens_configurations cfg ON cfg.id = c.ens_configuration_id
     WHERE c.status IN ('queued', 'running', 'paused') AND d.status IN ('queued', 'dialing')
       AND lower(trim(d.gateway_name)) = lower($1::text)
    UNION ALL
    SELECT 'ens_override', tenant_id, id, name FROM ens_configurations
     WHERE deleted_at IS NULL AND is_active = true AND lower(trim(gateway_override)) = lower($1::text)
    UNION ALL
    SELECT 'ens_sip_gateway', tenant_id, id, name FROM ens_configurations
     WHERE deleted_at IS NULL AND is_active = true AND lower(trim(sip_gateway)) = lower($1::text)
    UNION ALL
    SELECT 'ers_override', tenant_id, id, name FROM ers_configurations
     WHERE deleted_at IS NULL AND is_active = true AND lower(trim(gateway_override)) = lower($1::text)
  ) u
  ORDER BY (tenant_id IS DISTINCT FROM $2::int), kind, config_id
  LIMIT 50`;

// Dialplan files deployed through FS-ENRS (config_versions, active version), IVR flows and their latest
// published version that name the gateway in a dial string: "sofia/gateway/<name>" followed by the end of
// the text or a character that cannot be part of a gateway name ("/", a quote, "<", a space, "," or "|").
// A warning only (not blocking). Dialplan files changed outside FS-ENRS are not seen (known limit).
const DIAL_STRING_SQL = `
  SELECT 'dialplan' AS kind, tenant_id, id FROM config_versions
   WHERE is_active = true AND lower(xml_content) ~ $1::text
  UNION ALL
  SELECT 'ivr', tenant_id, id FROM ivr_flows
   WHERE deleted_at IS NULL AND lower(graph::text) ~ $1::text
  UNION ALL
  SELECT 'ivr_version', f.tenant_id, v.id FROM ivr_flow_versions v JOIN ivr_flows f ON f.id = v.ivr_flow_id
   WHERE f.deleted_at IS NULL AND lower(v.graph::text) ~ $1::text
     AND v.version_number = (SELECT max(x.version_number) FROM ivr_flow_versions x WHERE x.ivr_flow_id = v.ivr_flow_id)
  LIMIT 50`;
// name: [A-Za-z0-9_-] only (gatewayNameAllowed), so it needs no escaping in the pattern.
export const dialStringPattern = (name) => `sofia/gateway/${name.toLowerCase()}($|[^a-z0-9_-])`;

// Time budget (FreeSWITCH review FS-L4, architect A-L2): the request must end well within the 60 s proxy
// read timeout. Worst cases with these numbers (FreeSWITCH answering, or silent):
//   before anything is touched ≤ removalLimits.startBudgetMs (15 s: profile wait ≤ 8 s + 2 status questions ≤ 6 s)
//   success:  + reloadxml ≤ 5 + killgw ≤ 5 + gone wait ≤ 6 (+ one status ≤ 3) + settle 3 + confirm ≤ 3 ≈ 40 s
//   silent FreeSWITCH after killgw: + rename back + reloadxml ≤ 5 → stops ≈ 42 s
//   putting the gateway back after a failure is outside this budget (review FS2-L1): it uses the deploy's
//     normal waits (10 s per command, 10 s gone wait) so a slow FreeSWITCH still gets its gateway back —
//     with FreeSWITCH answering at normal speed ≈ 45 s; at worst the removal finishes on the server after
//     the browser gave up, and the held list shows the result.
export const REMOVAL_PROFILE_WAIT_MS = 8000;
export const REMOVAL_ESL_TIMEOUT_MS = 5000;
export const REMOVAL_GONE_WAIT_MS = 6000;
// An object so tests can change it (as deployLimits).
export const removalLimits = { startBudgetMs: 15000 };

const BUSY = Symbol('gateway removal busy');
const busyError = () => Object.assign(new Error('busy'), { [BUSY]: true });
const lockOpts = { nameBusy: busyError, profileBusy: busyError, waitMs: REMOVAL_PROFILE_WAIT_MS };

const say = {
  busy: (n) => `Gateway "${n}" was not removed from FreeSWITCH yet: another change to this gateway, or another gateway change on FreeSWITCH, is running. Nothing was changed. Try again in a minute.`,
  failed: () => 'FS-ENRS could not finish removing the gateway from FreeSWITCH. Nothing was released. Try again in a minute.',
  notReady: (n, m) => `Gateway "${n}" was not removed from FreeSWITCH yet. ${m}`,
  activeOwner: (n, a) => `Gateway "${n}" was left on FreeSWITCH: it is in use by the active gateway "${a}". Nothing was changed.`,
  noAnswer: (n) => `FS-ENRS could not ask FreeSWITCH about gateway "${n}", so nothing was changed. Check that FreeSWITCH is running and connected, then try again.`,
  campaign: (n, c) => `Gateway "${n}" was not removed from FreeSWITCH: an emergency notification campaign of "${c}" is still calling through it. Try again after the campaign has finished.`,
  ensConfig: (n, c) => `Gateway "${n}" was not removed from FreeSWITCH: the emergency notification configuration "${c}" still dials through it. Choose another gateway there first, then remove this one from FreeSWITCH.`,
  ersConfig: (n, c) => `Gateway "${n}" was not removed from FreeSWITCH: the emergency response configuration "${c}" still dials through it. Choose another gateway there first, then remove this one from FreeSWITCH.`,
  dialString: (n) => `A dialplan or IVR flow still names gateway "${n}" in a dial string; calls through it will fail until it is changed.`,
  otherProfile: (n) => `Gateway "${n}" was left on FreeSWITCH: FreeSWITCH runs a gateway of this name in another SIP profile, which FS-ENRS does not manage. Ask the server operator.`,
  notOurs: (n) => `Gateway "${n}" was left on FreeSWITCH: its file on the server was changed outside FS-ENRS or cannot be checked, so FS-ENRS cannot be sure it is this gateway's. Nothing was changed. Ask the server operator.`,
  otherDefiner: (n) => `Gateway "${n}" was left on FreeSWITCH: another FreeSWITCH SIP profile file also defines a gateway of this name. Nothing was changed. Ask the server operator about the other file.`,
  unchecked: (n) => `Gateway "${n}" was left on FreeSWITCH: a file in the FreeSWITCH SIP profiles folder cannot be checked, so FS-ENRS cannot be sure the running gateway is its own. Nothing was changed. Ask the server operator (see the gateway file permissions guide).`,
  unproven: (n) => `Gateway "${n}" was left on FreeSWITCH: FreeSWITCH runs it but its file is missing, and FS-ENRS never confirmed that it set up this gateway. Nothing was changed. Ask the server operator.`,
  otherSpelling: (n) => `Gateway "${n}" was left on FreeSWITCH: a file of a deleted gateway with the same name in other letter case is also on the server. Nothing was changed. Ask the server operator.`,
  oldBackup: (n) => `Gateway "${n}" was left on FreeSWITCH: a file from an earlier removal is on the server next to the gateway's file. Nothing was changed. Ask the server operator.`,
  interrupted: (n) => `An earlier removal of gateway "${n}" from FreeSWITCH was interrupted and has been undone; the gateway runs as before. Try again.`,
  reloadFailed: (n) => `Gateway "${n}" was not removed: FreeSWITCH could not read its configuration (an XML file on the FreeSWITCH server has an error). Nothing was changed. Ask the server operator to fix the file, then try again.`,
  notGone: (n) => `Gateway "${n}" was not removed: FreeSWITCH did not confirm the removal in time. It was put back and runs as before. Try again in a minute.`,
  silent: (n) => `Gateway "${n}" was not removed: FreeSWITCH stopped answering. It was put back and runs as before. Try again in a minute.`,
  notConfirmed: (n) => `Gateway "${n}" may not be removed from FreeSWITCH yet: FreeSWITCH did not confirm it. Nothing was released. Try again in a minute.`,
  notPutBack: (n) => `Gateway "${n}" was removed from FreeSWITCH but could not be put back after a failure. Calls through it can fail. Ask the server operator.`,
  moveFailed: (n) => `Gateway "${n}" was not removed: FS-ENRS could not move its file on the server. Nothing was changed. Ask the server operator to check the gateway file permissions.`,
  removed: () => 'Removed from FreeSWITCH.',
  released: () => 'FreeSWITCH no longer runs this gateway and its file is gone; its name is free again.',
  already: () => 'This gateway is no longer on FreeSWITCH.',
  cleanupLeft: () => 'A clean-up file was left on the FreeSWITCH server; ask the server operator to delete it.',
};

const outcome = (runtime, reason, warnings = []) => ({ runtime, reason, warnings });

// The running gateway is the same one FS-ENRS saw before (put back as it was).
const sameAsBefore = (live, before) => Boolean(live?.loaded && before?.loaded &&
  live.profile === before.profile && live.proxy === before.proxy && live.username === before.username && live.realm === before.realm);

const HOLDING_OF_ID = `
  name_key = (SELECT name_key FROM sip_gateways WHERE id = $1)
  AND deleted_at IS NOT NULL AND last_deployed_at IS NOT NULL AND runtime_released_at IS NULL`;

// Review F-L3: every outcome is written on the rows holding the name, also those decided outside the locks
// (busy, unexpected error), so the held list never shows an older reason. Best effort.
// Review A2-L2: a "busy" answer (onlyIfEmpty) never overwrites a reason the admin can act on.
async function recordReason(gatewayId, reason, { onlyIfEmpty = false } = {}) {
  await query(`UPDATE sip_gateways SET deploy_message = $2, updated_at = now() WHERE ${HOLDING_OF_ID}${onlyIfEmpty ? ' AND deploy_message IS NULL' : ''}`,
    [gatewayId, reason])
    .catch((err) => logger.warn({ module: 'gatewayRemoval', gatewayId, err: err.message }, 'Gateway removal: the reason could not be recorded'));
}

/**
 * Removes the deleted gateway `gatewayId` (and every deleted gateway of its name still holding it) from
 * FreeSWITCH. The caller has checked the tenant scope. Unexpected errors are thrown; see removeGatewaySafely.
 */
export async function removeGatewayFromServer(gatewayId, { userId = null } = {}) {
  const started = Date.now();
  const { rows: [first] } = await query(
    `SELECT id, tenant_id, name, last_deployed_at, runtime_released_at, deploy_message
       FROM sip_gateways WHERE id = $1 AND deleted_at IS NOT NULL`, [gatewayId]);
  if (!first) throw Object.assign(new Error('Gateway not found'), { status: 404 });
  if (first.last_deployed_at == null) return outcome('released', say.already());
  if (first.runtime_released_at != null) {
    if (first.deploy_message === CLEANUP_FILE_LEFT && gatewayNameAllowed(first.name)) return retryCleanupFile(first);
    return outcome('released', say.already());
  }
  if (!gatewayNameAllowed(first.name)) {
    // Never put into a FreeSWITCH command (_all_ would address every gateway). 055 refuses such names.
    logger.warn({ module: 'gatewayRemoval', gatewayId, gateway: first.name }, 'Gateway removal: name not allowed in FreeSWITCH commands; left alone');
    const r = outcome('kept', say.notOurs(first.name));
    await recordReason(gatewayId, r.reason);
    return r;
  }

  let done;
  try {
    // PR-E: the shared FreeSWITCH writer lock is taken in removeLocked under the server lock, before any file is touched.
    done = await withGatewayLocks(first.name, (lockq) => withFsWriterScope(() => removeLocked(first, lockq, { userId, started })), lockOpts);
  } catch (err) {
    if (err?.[BUSY]) {
      const r = outcome('waiting', say.busy(first.name));
      await recordReason(gatewayId, r.reason, { onlyIfEmpty: true });
      return r;
    }
    throw err;
  }

  // After the commit: the backup holds the SIP password (owner decision 2). The release statement already
  // marked the rows CLEANUP_FILE_LEFT (review S-L2: a crash right here leaves the mark, so the held list
  // shows it and a retry deletes the file); the mark goes only once every backup is deleted.
  const result = done.result;
  let left = 0;
  for (const p of done.deleteAfter || []) {
    const code = await deleteGatewayBackup(p);
    if (code) {
      left++;
      logger.warn({ module: 'gatewayRemoval', gatewayId, gateway: first.name, file: p, code },
        'Gateway removal: the backup file could not be deleted after the release; delete it by hand (it holds the SIP password)');
    }
  }
  if (done.releasedIds?.length && done.marked) {
    if (left) result.warnings = [...result.warnings, say.cleanupLeft()];
    else await clearCleanupMark(done.releasedIds);
  }
  return result;
}

const clearCleanupMark = (ids) => query(
  `UPDATE sip_gateways SET deploy_message = NULL WHERE id = ANY($1::int[]) AND deploy_message = $2`, [ids, CLEANUP_FILE_LEFT]);

/** Same, but never throws: an unexpected error is logged and answered "waiting" (the delete already committed). */
export async function removeGatewaySafely(gatewayId, opts) {
  try {
    return await removeGatewayFromServer(gatewayId, opts);
  } catch (err) {
    if (err?.status === 404) throw err;
    logger.error({ module: 'gatewayRemoval', gatewayId, err: err?.message }, 'Gateway removal failed unexpectedly');
    const r = outcome('waiting', say.failed());
    await recordReason(gatewayId, r.reason);
    return r;
  }
}

// A released gateway whose backup was not deleted (a failed delete, or a crash between the release and the
// delete): every backup of the name made up to that release belongs to that life or an earlier one and is
// deleted (review B-M1: the release time is clock_timestamp(), taken after the move, so the backup is never
// newer than it). A later life's backup (crash recovery of a re-created gateway) is never touched. The mark
// goes on all rows released together, and only when no such backup is left.
async function retryCleanupFile(first) {
  try {
    return await withGatewayLocks(first.name, async (lockq) => {
      const { rows: group } = await lockq(
        `SELECT id, runtime_released_at FROM sip_gateways
          WHERE name_key = (SELECT name_key FROM sip_gateways WHERE id = $1)
            AND runtime_released_at = (SELECT runtime_released_at FROM sip_gateways WHERE id = $1)
            AND deploy_message = $2`, [first.id, CLEANUP_FILE_LEFT]);
      if (!group.length) return outcome('released', say.already());
      const until = new Date(group[0].runtime_released_at).getTime();
      const filePath = gatewayFilePath(first.name);
      const found = await findGatewayBackups(filePath, first.name);
      for (const b of found.backups.filter(x => x.ms <= until)) await deleteGatewayBackup(b.path);
      const after = await findGatewayBackups(filePath, first.name);
      const remaining = [...after.backups, ...after.others].filter(x => x.ms <= until);
      if (after.unreadable || remaining.length) {
        logger.warn({ module: 'gatewayRemoval', gatewayId: first.id, gateway: first.name, entries: remaining.map(x => x.path).slice(0, 5) },
          'Gateway removal: clean-up files are still on the server after the retry');
        return outcome('released', say.already(), [say.cleanupLeft()]);
      }
      await lockq(`UPDATE sip_gateways SET deploy_message = NULL WHERE id = ANY($1::int[]) AND deploy_message = $2`,
        [group.map(g => g.id), CLEANUP_FILE_LEFT]);
      return outcome('released', say.already());
    }, lockOpts);
  } catch (err) {
    if (err?.[BUSY]) return outcome('waiting', say.busy(first.name));
    throw err;
  }
}

async function checksBeforeAsking(gw, tq) {
  const r = await deployRefusal(gw, DEPLOY_PROFILE, tq);
  if (r) return outcome('waiting', say.notReady(gw.name, r.message));
  const { rows: [active] } = await tq(ACTIVE_DEPLOYED_SQL, [gw.name]);
  if (active?.id != null) return outcome('kept', say.activeOwner(gw.name, active.name));
  return null;
}

// reloadxml that must answer +OK [Success]: 'ok' | 'error' | 'silent'.
async function reloadXml(log) {
  let rx;
  fenceMutation();                                          // PR-E: only while holding the writer lock
  try {
    rx = String((await eslCommand('reloadxml', REMOVAL_ESL_TIMEOUT_MS)) ?? '');
  } catch (err) {
    logger.warn({ ...log, err: err.message }, 'Gateway removal: reloadxml did not answer');
    return 'silent';
  }
  if (RELOADXML_OK.test(rx)) return 'ok';
  logger.warn({ ...log, reloadxml: rx.split('\n')[0].slice(0, 200) }, 'Gateway removal: FreeSWITCH reloadxml reported an error');
  return 'error';
}

async function removeLocked(first, lockq, { userId, started }) {
  const { rows } = await lockq(HOLDING_SQL, [first.name]);   // as they are now, under the locks
  if (!rows.length) return { result: outcome('released', say.already()) };
  const gw = rows[0];                                         // the newest deleted holding row (R-3)
  const name = gw.name;
  const ids = rows.map(r => r.id);
  const filePath = gatewayFilePath(name);
  const log = { module: 'gatewayRemoval', gatewayId: first.id, tenantId: gw.tenant_id, gateway: name, rows: ids };
  const stop = async (result, { onlyIfEmpty = false } = {}) => {
    await releaseInScope();                                 // PR-E: FreeSWITCH is done; database updates need no lock
    await lockq(`UPDATE sip_gateways SET deploy_message = $2, updated_at = now() WHERE id = ANY($1::int[])${onlyIfEmpty ? ' AND deploy_message IS NULL' : ''}`,
      [ids, result.reason]);
    return { result };
  };
  if (!gatewayNameAllowed(name)) return stop(outcome('kept', say.notOurs(name)));
  // This life of the name began with the first delete of the rows holding it now. A backup of the name made
  // before that belongs to an earlier, released life (review S-M1 / A-M1): never restored, never blocking.
  const lifeStart = Math.min(...rows.map(r => new Date(r.deleted_at).getTime()));

  // 2a / 2b first: until the server is set up, FreeSWITCH is not even asked (as deploy).
  const early = await withTransaction(async (tq) => {
    await tq(`SELECT pg_advisory_xact_lock_shared(${SERVER_LOCK_SQL})`);
    return checksBeforeAsking(gw, tq);
  });
  if (early) return stop(early);

  // What FreeSWITCH runs under this name now (outside the server lock: ESL can be slow), asked at most twice.
  let before = null;
  for (let i = 0; i < 2 && before === null; i++) {
    try { before = await gatewayStatus(name); } catch { before = null; }
  }
  if (before === null) return stop(outcome('waiting', say.noAnswer(name)));
  const otherProfile = Boolean(before.loaded && before.profile != null && before.profile !== DEPLOY_PROFILE);

  // Checks and the file move under the shared server lock, released before any ESL command.
  const plan = await withTransaction(async (tq) => {
    await tq(`SELECT pg_advisory_xact_lock_shared(${SERVER_LOCK_SQL})`);
    const again = await checksBeforeAsking(gw, tq);
    if (again) return { stop: again };
    // PR-E: last of the locks (name, profile, server), before any file is read for a change, moved or put back. The wait
    // fits the removal's time budget; busy or an unsafe folder stops with nothing touched.
    try {
      await acquireInScope('gateway removal', { limits: { waitMs: REMOVAL_PROFILE_WAIT_MS } });
    } catch (err) {
      if (!err.httpBody) throw err;
      logger.warn({ ...log, code: err.httpBody.code }, 'Gateway removal: the FreeSWITCH writer lock was not available; nothing touched');
      return { stop: outcome('waiting', say.notReady(name, err.httpBody.error)), onlyIfEmpty: err.httpBody.code === 'FS_WRITER_LOCK_BUSY' };
    }

    // Step 0: a backup left by an earlier removal of this life that did not finish (crash, restart).
    const left = await findGatewayBackups(filePath, name);
    if (left.others.length) {
      logger.warn({ ...log, entries: left.others.slice(0, 5).map(o => o.path) }, 'Gateway removal: files with this gateway\'s backup name that FS-ENRS did not write were left alone');
    }
    const stale = left.backups.filter(b => b.ms < lifeStart);
    for (const b of stale) {
      const code = await deleteGatewayBackup(b.path);
      logger.warn({ ...log, file: b.path, code }, code
        ? 'Gateway removal: a backup from an earlier, released gateway of this name could not be deleted; delete it by hand'
        : 'Gateway removal: a backup from an earlier, released gateway of this name was deleted (never restored)');
    }
    const life = left.backups.filter(b => b.ms >= lifeStart);
    let finished = false;
    let extraBackups = [];
    if (life.length) {
      const fileThere = await inspectGatewayFile(filePath);
      if (fileThere.state === 'none' && !before.loaded) {
        finished = true;                                  // the earlier removal had finished; 2c first (FS-L2)
      } else if (fileThere.state === 'none') {
        if (otherProfile) {                               // FS-L3: not ours to put back
          logger.warn({ ...log, profile: before.profile }, 'Gateway removal: an earlier removal left a backup, and FreeSWITCH runs this name in another SIP profile; left alone');
          return { stop: outcome('kept', say.otherProfile(name)) };
        }
        // FreeSWITCH still runs it: put the newest backup back; older ones of this life are stale copies.
        const [newest, ...older] = life;
        const ok = await restoreGatewayFile(newest.path, filePath);
        logger.warn({ ...log, restored: ok }, 'Gateway removal: an earlier removal was interrupted; its file was put back');
        if (!ok) return { stop: outcome('waiting', say.notPutBack(name)) };
        return { kind: 'restored', older: older.map(b => b.path) };
      } else {
        // A file is at the path as well: a backup that is an exact copy of it (a restore whose last step
        // failed) is only a second copy and goes after the release; any other backup → left alone.
        const sum = fileThere.state === 'ours' ? gatewayContentChecksum(fileThere.text) : null;
        if (!sum || life.some(b => gatewayContentChecksum(b.text) !== sum)) {
          logger.warn({ ...log, backups: life.map(b => b.path) }, 'Gateway removal: a backup of an earlier removal and a gateway file are both on the server; left alone');
          return { stop: outcome('kept', say.oldBackup(name)) };
        }
        extraBackups = life.map(b => b.path);
      }
    }

    // 2c: still dialled by name. The same tenant's settings refuse; other tenants' only go to the log.
    const { rows: uses } = await tq(NAMED_USE_SQL, [name, gw.tenant_id]);
    const own = uses.filter(u => u.tenant_id === gw.tenant_id);
    const foreign = uses.filter(u => u.tenant_id !== gw.tenant_id);
    if (foreign.length) {
      logger.warn({ ...log, references: foreign.slice(0, 10).map(u => ({ kind: u.kind, tenantId: u.tenant_id, configId: u.config_id })) },
        'Gateway removal: settings of another tenant still name this gateway; they do not block the removal (owner decision 3)');
    }
    if (own.length) {
      const u = own[0];
      const msg = u.kind === 'ens_campaign' ? say.campaign(name, u.config_name)
        : u.kind === 'ers_override' ? say.ersConfig(name, u.config_name) : say.ensConfig(name, u.config_name);
      return { stop: outcome('waiting', msg) };
    }
    const warnings = [];
    const { rows: dial } = await tq(DIAL_STRING_SQL, [dialStringPattern(name)]);
    if (dial.length) {
      logger.warn({ ...log, references: dial.slice(0, 10) }, 'Gateway removal: a dialplan or IVR flow names this gateway (sofia/gateway/<name>); warning only');
      if (dial.some(d => d.tenant_id == null || d.tenant_id === gw.tenant_id)) warnings.push(say.dialString(name));
    }
    if (finished) {
      logger.info({ ...log }, 'Gateway removal: an earlier removal had finished (no file, FreeSWITCH does not run it); releasing');
      return { kind: 'finished', backups: life.map(b => b.path), warnings };
    }

    // 2d: what exists. A gateway in another profile is never ours.
    if (otherProfile) {
      logger.warn({ ...log, profile: before.profile }, 'Gateway removal: FreeSWITCH runs this name in another SIP profile; left alone');
      return { stop: outcome('kept', say.otherProfile(name), warnings) };
    }
    // Deleted gateways of the name in other letter case have another file path (Linux): never released
    // while such a file is there.
    for (const spelling of new Set(rows.map(r => r.name).filter(n => n !== name && gatewayNameAllowed(n)))) {
      if ((await pathOccupied(gatewayFilePath(spelling))) !== false) {
        logger.warn({ ...log, spelling }, 'Gateway removal: a file of the same name in other letter case is on the server; left alone');
        return { stop: outcome('kept', say.otherSpelling(name), warnings) };
      }
    }

    const file = await inspectGatewayFile(filePath);
    if (file.state === 'not_ours' || file.state === 'unreadable') {
      logger.warn({ ...log, state: file.state }, 'Gateway removal: the gateway file has no FS-ENRS marker, is not a regular file, is too large or cannot be read; left alone');
      return { stop: outcome('kept', say.notOurs(name), warnings) };
    }
    let matched = null;
    if (file.state === 'ours') {
      const sum = gatewayContentChecksum(file.text);
      // 0-G2: the stored fingerprint may be keyed (current or previous key) or plain (before the key).
      // The saved settings are compared only when the stored password can be read; without the key the
      // removal goes by the stored fingerprint / marker alone (never throws).
      let current = null;
      try { current = gatewayContentChecksum(generateGatewayXml(gatewayXmlInput(gw))); }
      catch (err) { logger.warn({ ...log, code: err?.code }, 'Gateway removal: the stored trunk password cannot be read; the saved settings are not compared'); }
      if (gw.deployed_checksum && gatewayChecksumMatches(file.text, gw.deployed_checksum)) matched = 'deployed_checksum';
      else if (current != null && sum === current) matched = 'current_settings';   // R-3 amendment (owner)
      else if (!gw.deployed_checksum) {
        matched = 'marker_only';
        logger.warn({ ...log }, 'Gateway removal: the gateway has no recorded fingerprint (deployed before 054 or never verified); its file is taken on the FS-ENRS marker only');
      } else {
        logger.warn({ ...log }, 'Gateway removal: the gateway file\'s content matches neither the deployed fingerprint nor the saved settings; left alone');
        return { stop: outcome('kept', say.notOurs(name), warnings) };
      }
    }

    if (file.state === 'none' && !before.loaded) return { kind: 'release', warnings, extraBackups, matched: 'nothing_left' };

    // The strict scan: another file that defines the name, or an entry that cannot be checked.
    const scan = { unchecked: [], definedIn: null };
    const other = await otherFileDefinesGateway(path.posix.dirname(filePath), name, path.posix.basename(filePath),
      { strict: before.loaded !== false, report: scan });
    if (other === 'defined') {
      logger.warn({ ...log, file: scan.definedIn }, 'Gateway removal: another SIP profile file defines a gateway of this name; left alone');
      return { stop: outcome('kept', say.otherDefiner(name), warnings) };
    }
    if (other === 'unchecked') {
      logger.warn({ ...log, entry: scan.unchecked[0] }, 'Gateway removal: an entry in the SIP profiles folder cannot be checked; left alone');
      return { stop: outcome('kept', say.unchecked(name), warnings) };
    }
    // Time budget: nothing is touched when the waits so far leave too little time for the removal itself.
    if (Date.now() - started > removalLimits.startBudgetMs) {
      logger.warn({ ...log, elapsedMs: Date.now() - started }, 'Gateway removal: too slow before any change; stopped, nothing touched');
      return { stop: outcome('waiting', say.busy(name), warnings), onlyIfEmpty: true };
    }

    if (file.state === 'none') {
      // R-9: FreeSWITCH runs it without a file. killgw only when FS-ENRS once verified it loaded this gateway.
      if (!gw.deployed_checksum) {
        logger.warn({ ...log }, 'Gateway removal: FreeSWITCH runs this gateway, its file is missing and FS-ENRS never verified it; left alone');
        return { stop: outcome('kept', say.unproven(name), warnings) };
      }
      return { kind: 'kill', warnings, extraBackups, matched: 'no_file_deployed_checksum' };
    }

    // Step 3: move the checked file aside, then check the moved file is the one that was checked. The backup's
    // time comes from the database clock (review S2-L1): the same clock as deleted_at and runtime_released_at,
    // which decide which life of the name a backup belongs to.
    const { rows: [{ ms: dbNow }] } = await tq(`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms`);
    const moved = await moveGatewayFileAside(filePath, file.lstat, Number(dbNow));
    if (!moved.moved) {
      if (moved.reason === 'changed') {
        logger.warn({ ...log }, 'Gateway removal: the gateway file changed after it was checked; left alone');
        return { stop: outcome('kept', say.notOurs(name), warnings) };
      }
      logger.warn({ ...log, code: moved.code }, 'Gateway removal: the gateway file could not be moved aside');
      return { stop: outcome('waiting', say.moveFailed(name), warnings) };
    }
    const check = await inspectGatewayFile(moved.backup);
    if (check.state !== 'ours' || !check.lstat?.isFile() || check.lstat.ino !== file.lstat.ino
        || gatewayContentChecksum(check.text) !== gatewayContentChecksum(file.text)) {
      // The entry moved aside a moment ago (identified by its lstat at the move), put back whatever it holds.
      const back = await restoreGatewayFile(moved.backup, filePath, { movedEntry: moved.lstat });
      logger.warn({ ...log, restored: back }, 'Gateway removal: the moved file is not the one checked (swapped); put back');
      return { stop: outcome(back ? 'kept' : 'waiting', back ? say.notOurs(name) : say.notPutBack(name), warnings) };
    }
    return { kind: 'moved', backup: moved.backup, warnings, extraBackups, matched };
  });

  if (plan.stop) return stop(plan.stop, { onlyIfEmpty: Boolean(plan.onlyIfEmpty) });

  if (plan.kind === 'restored') {
    // FreeSWITCH never lost the gateway; its XML in memory gets the file back too.
    await reloadXml(log);
    const r = await stop(outcome('waiting', say.interrupted(name)));
    return { ...r, deleteAfter: plan.older };
  }

  const backup = plan.backup || null;
  let killed = false;
  const warnings = plan.warnings || [];
  if (plan.kind === 'moved' || plan.kind === 'kill') {
    const fsResult = await applyRemoval({ name, gw, before, backup, filePath, log, warnings });
    if (fsResult) return stop(fsResult);
    killed = before.loaded;
  } else {
    // FS-L1: released without killgw (an earlier removal finished, or nothing was left): FreeSWITCH reads its
    // XML first, so no gateway of this name stays in memory for a later rescan to bring back.
    const rx = await reloadXml(log);
    if (rx !== 'ok') return stop(outcome('waiting', rx === 'silent' ? say.notConfirmed(name) : say.reloadFailed(name), warnings));
  }

  // Step 8: confirm, then release as the last statements of the lock-holding transaction.
  if (plan.kind !== 'finished') {
    let still = null;
    try { still = (await gatewayStatus(name)).loaded; } catch { still = null; }
    const occupied = await pathOccupied(filePath);
    if (still !== false || occupied !== false) {
      logger.warn({ ...log, stillLoaded: still, fileAtPath: occupied }, 'Gateway removal: removal not confirmed; nothing released');
      if (backup && occupied === false) {
        const back = await putBack({ name, gw, before, backup, filePath, log, killed });
        return stop(outcome('waiting', back ? say.notConfirmed(name) : say.notPutBack(name), warnings));
      }
      return stop(outcome('waiting', say.notConfirmed(name), warnings));
    }
  }

  await releaseInScope();                                   // PR-E: the FreeSWITCH part is over
  const deleteAfter = [...(backup ? [backup] : []), ...(plan.backups || []), ...(plan.extraBackups || [])];
  const marked = deleteAfter.length > 0;
  // One release time for all rows (review B-M1): clock_timestamp() now, after the file was moved — never the
  // transaction's start. The clean-up mark is set here and cleared only after the backups are deleted (S-L2).
  const { rows: released } = await lockq(
    `WITH t AS (SELECT clock_timestamp() AS ts)
     UPDATE sip_gateways g SET runtime_released_at = t.ts, deploy_message = $2::text, updated_at = t.ts
       FROM t
      WHERE g.name_key = lower($1::text COLLATE "C")
        AND g.deleted_at IS NOT NULL AND g.last_deployed_at IS NOT NULL AND g.runtime_released_at IS NULL
      RETURNING g.id`, [name, marked ? CLEANUP_FILE_LEFT : null]);
  const releasedIds = released.map(r => r.id);
  const how = plan.kind === 'finished' ? 'earlier_removal_finished' : plan.matched;
  await writeAudit(lockq, userId, 'gateway.runtime_removed', 'sip_gateway', first.id, {
    name, tenant_id: gw.tenant_id, gateway_ids: releasedIds, content_match: how,
    file_moved: Boolean(backup), removed_from_freeswitch: killed,
  }, gw.tenant_id ?? null);
  logger.info({ ...log, released: releasedIds, contentMatch: how, removedFromFreeSwitch: killed }, 'Gateway removed from FreeSWITCH; its name is released');
  const runtime = backup || killed ? 'removed' : 'released';
  return { result: outcome(runtime, runtime === 'removed' ? say.removed() : say.released(), warnings), deleteAfter, releasedIds, marked };
}

/**
 * Step 4: reloadxml (+OK [Success] only) → killgw → wait gone → settle, when FreeSWITCH runs it.
 * Returns null when done, or the outcome to stop with (after the file was put back, step 9).
 */
async function applyRemoval({ name, gw, before, backup, filePath, log, warnings }) {
  const rx = await reloadXml(log);
  if (rx !== 'ok') {
    // Before killgw: FreeSWITCH never changed. (If reloadxml did read the folder without the file but did
    // not answer, the rename back is still right: the running gateway is unchanged, and the next reloadxml
    // reads the file again.)
    if (!backup) return outcome('waiting', rx === 'silent' ? say.notConfirmed(name) : say.reloadFailed(name), warnings);
    const back = await restoreGatewayFile(backup, filePath);
    if (!back) {
      logger.error({ ...log, step: 'rename back before killgw' }, 'Gateway removal: the gateway file could not be put back');
      return outcome('waiting', say.notPutBack(name), warnings);
    }
    return outcome('waiting', rx === 'silent' ? say.silent(name) : say.reloadFailed(name), warnings);
  }
  if (!before.loaded) return null;                     // file only: FreeSWITCH did not run it

  let gone = false;
  let failure = null;
  try {
    gone = await removeLoadedGateway(name, before, { waitMs: REMOVAL_GONE_WAIT_MS, timeoutMs: REMOVAL_ESL_TIMEOUT_MS });
    if (!gone) failure = 'not_gone';
  } catch (err) {
    failure = 'silent';
    logger.warn({ ...log, err: err.message }, 'Gateway removal: killgw did not answer');
  }
  if (!failure) return null;
  if (!backup) {
    // No file to put back (R-9 branch); the next attempt sees what FreeSWITCH runs then.
    return outcome('waiting', say.notConfirmed(name), warnings);
  }
  const back = await putBack({ name, gw, before, backup, filePath, log, killed: true });
  if (!back) return outcome('waiting', say.notPutBack(name), warnings);
  return outcome('waiting', failure === 'silent' ? say.silent(name) : say.notGone(name), warnings);
}

/**
 * Step 9 after killgw: rename back → reloadxml +OK [Success] → wait gone → settle → rescan → verify that
 * FreeSWITCH runs it as before (liveMatches, or the same live settings as before the removal).
 * Before killgw (killed false): the rename back only. Returns true when it runs as before.
 */
async function putBack({ name, gw, before, backup, filePath, log, killed }) {
  const steps = [];
  const fail = (step, extra = {}) => {
    logger.error({ ...log, step, steps, ...extra }, 'Gateway removal: the gateway could not be put back on FreeSWITCH; the operator must restore it (the backup file is next to its path)');
    return false;
  };
  if (!(await restoreGatewayFile(backup, filePath))) return fail('rename back');
  steps.push('renamed back');
  if (!killed) return true;
  try {
    fenceMutation();                                        // PR-E
    const rx = String((await eslCommand('reloadxml')) ?? '');    // deploy's normal timeouts (FS2-L1)
    if (!RELOADXML_OK.test(rx)) return fail('reloadxml', { reloadxml: rx.split('\n')[0].slice(0, 200) });
    steps.push('reloadxml');
    await waitGatewayGone(name);
    await settleAfterRemoval(before);
    const matches = (live) => liveMatches(live, gw) || sameAsBefore(live, before);
    const after = await loadGateway(gw, { matches });
    steps.push('rescan');
    if (!matches(after)) return fail('verify', { loaded: after.loaded });
  } catch (err) {
    return fail('freeswitch', { err: err.message });
  }
  logger.warn({ ...log }, 'Gateway removal failed; the gateway was put back and FreeSWITCH runs it as before');
  return true;
}
