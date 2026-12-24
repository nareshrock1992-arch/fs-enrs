/**
 * SIP Gateway deployment — Phase 4.
 *
 * Reuses the exact same pipeline shape deploymentEngine.js already uses
 * for IVR dialplan XML: generate → write to disk → reloadxml via ESL →
 * verify it actually loaded. Adding a real Avaya/Cisco trunk is meant to
 * be a config change through this same mechanism, never a bespoke
 * second deployment path.
 */

import path from 'path';
import { fsPathService } from './freeSwitchPathService.js';
import { generateGatewayXml, gatewayContentChecksum } from '../utils/gatewayXmlGenerator.js';
import { eslCommand } from './eslService.js';
import { query, withTransaction } from '../db/pool.js';
import { deployRefusal, SERVER_LOCK_SQL } from './fsServerService.js';
import { writeGatewayFile, otherFileDefinesGateway } from './gatewayFileWriter.js';
import { logger } from '../infrastructure/logger.js';

// The deploy writes into the external profile folder today (gatewayFilePath); per-profile files are WP6.
const DEPLOY_PROFILE = 'external';

// D-1: how long to wait for FreeSWITCH to drop / load a gateway, and how often to look.
// FreeSWITCH removes a gateway on its next profile tick (about 1–3 s measured), so the removal
// wait has headroom for a busy switch.
export const GATEWAY_REMOVE_WAIT_MS = 10000;
export const GATEWAY_LOAD_WAIT_MS = 5000;
export const GATEWAY_POLL_MS = 250;
// After killgw of a registering gateway: time for FreeSWITCH to send its UN-REGISTER and delete it
// (once-a-second gateway loop) before the new one exists. Otherwise the old expires=0 can reach the
// carrier after the new REGISTER — same Contact — and remove the new binding (FreeSWITCH review R2-1).
export const UNREGISTER_SETTLE_MS = 3000;
const STATUS_TIMEOUT_MS = 3000;            // one "sofia status gateway" while polling
// One gateway reload per SIP profile at a time (audit F3). A deploy of another gateway waits for
// its turn without holding a database connection — it tries the locks again every GATEWAY_POLL_MS —
// at most profileWaitMs; at most maxWaiting deploys wait in one backend process, more are refused
// at once. A crashed backend releases the locks with its database connection. An object so tests
// can change it.
export const deployLimits = { profileWaitMs: 20000, maxWaiting: 3 };
let waitingDeploys = 0;
const PROFILE_BUSY = Symbol('profile busy');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const RELOADXML_OK = /^\s*\+OK \[Success\]\s*$/;   // mod_commands: "+OK [%s]" with "Success" or the error

// Names FreeSWITCH gives a meaning of its own: "killgw _all_" removes every gateway of the profile.
const GATEWAY_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export function gatewayNameAllowed(name) {
  return typeof name === 'string' && GATEWAY_NAME_RE.test(name) && !/^_all_$/i.test(name);
}

async function waitFor(check, ms) {
  const until = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= until) return false;
    await new Promise(r => setTimeout(r, GATEWAY_POLL_MS));
  }
}

/**
 * What FreeSWITCH is running for this gateway, from "sofia status gateway <name>"
 * (lines "Key<tab>Value"; an unknown gateway gives "Invalid Gateway!"). The password is not read.
 * Gateway names are global in FreeSWITCH: the gateway found may be in another SIP profile.
 */
export function parseGatewayStatus(raw, name) {
  const text = typeof raw === 'string' ? raw : '';
  const field = (key) => {
    const m = text.match(new RegExp(`^${key}[ \\t]+(\\S.*?)\\s*$`, 'm'));
    return m ? m[1] : null;
  };
  const loaded = field('Name') === name;
  return { loaded, raw: text, profile: field('Profile'), proxy: field('Proxy'), username: field('Username'),
    realm: field('Realm'), state: field('State') };
}

async function gatewayStatus(name) {
  return parseGatewayStatus(await eslCommand(`sofia status gateway ${name}`, STATUS_TIMEOUT_MS), name);
}

/** Do FreeSWITCH's live settings match the saved gateway (what generateGatewayXml writes)? */
export function liveMatches(live, gw) {
  if (!live.loaded) return false;
  if (live.profile != null && live.profile !== DEPLOY_PROFILE) return false;
  const proxy = `${gw.host}:${gw.port || 5060}`;
  if (live.proxy !== `sip:${proxy}` && live.proxy !== proxy) return false;
  if (live.username !== (gw.username || gw.name)) return false;
  if (live.realm !== gw.host) return false;
  if (live.state != null && (live.state === 'NOREG') === Boolean(gw.register)) return false;
  return true;
}

function gatewayFilePath(name) {
  return path.posix.join(fsPathService.getSipProfileDir(), 'external', `${name}.xml`);
}

function conflict(code, message) {
  return Object.assign(new Error(message), { status: 409, httpBody: { error: message, code } });
}

// Destinations of a queued, running or paused ENS campaign that still dial through this gateway.
const CAMPAIGN_USING_GATEWAY_SQL = `
  SELECT c.id AS campaign_id
    FROM ens_campaigns c
    JOIN ens_campaign_destinations d ON d.campaign_id = c.id
   WHERE c.status IN ('queued', 'running', 'paused')
     AND d.status IN ('queued', 'dialing')
     AND d.gateway_name = $1
   LIMIT 1`;

// The gateway row as it is now. Checked before anything is locked and again under the locks, so a
// gateway switched off, deleted or renamed while its deploy waited is never written (G16).
async function deployableGateway(gatewayId, q = query) {
  const { rows: [gw] } = await q(
    `SELECT * FROM sip_gateways WHERE id = $1 AND deleted_at IS NULL`,
    [gatewayId]
  );
  if (!gw) throw Object.assign(new Error('Gateway not found'), { status: 404 });
  // Checked again here (not only in the route): an inactive gateway is never written (0-G1, G16).
  if (!gw.is_active) {
    throw conflict('GATEWAY_INACTIVE', `Gateway "${gw.name}" is switched off. Switch it on and save before deploying it.`);
  }
  // D-1: the name goes into FreeSWITCH commands; "_all_" would address every gateway.
  if (!gatewayNameAllowed(gw.name)) {
    throw conflict('GATEWAY_NAME_NOT_ALLOWED',
      `The name "${gw.name}" cannot be used for a gateway on FreeSWITCH. Add the gateway again with another name.`);
  }
  return gw;
}

const profileBusy = (name) => conflict('GATEWAY_DEPLOY_RUNNING',
  `Gateway "${name}" was not deployed: FreeSWITCH is still applying another gateway change. Nothing was changed. Try again in a minute.`);

export async function deployGateway(gatewayId) {
  const first = await deployableGateway(gatewayId);

  // D-1: one deploy of a gateway name at a time (a double click, or two admins): refused at once.
  // Audit F3: and one gateway reload per SIP profile at a time — another gateway's rescan during
  // this one's removal and 3 s un-REGISTER wait would load it early. Both are try-locks: while the
  // profile is busy this deploy lets go of everything, so it holds no database connection while it
  // waits (the pool is shared with the call-handling internal API), and tries again, bounded by
  // deployLimits. Once it has both locks they are held until FreeSWITCH has reloaded and been
  // checked (about 1–5 s; longer only when FreeSWITCH is slow, each ESL command being bounded by its
  // own timeout). Lock order: name, profile, then the shared server lock in deployLocked; Super
  // Admin server changes take only the server lock.
  const until = Date.now() + deployLimits.profileWaitMs;
  let waiting = false;
  try {
    for (;;) {
      const result = await withTransaction(async (lockq) => {
        const { rows: [lock] } = await lockq(
          `SELECT pg_try_advisory_xact_lock(hashtext('fs-enrs:gateway-deploy'), hashtext(lower($1))) AS ok`, [first.name]);
        if (!lock?.ok) {
          throw conflict('GATEWAY_DEPLOY_RUNNING', `Gateway "${first.name}" is being deployed already. Wait a few seconds and try again.`);
        }
        const { rows: [turn] } = await lockq(
          `SELECT pg_try_advisory_xact_lock(hashtext('fs-enrs:gateway-reload'), hashtext($1)) AS ok`, [DEPLOY_PROFILE]);
        if (!turn?.ok) return PROFILE_BUSY;
        const gw = await deployableGateway(gatewayId, lockq);   // as it is now, not as it was before a wait
        if (gw.name !== first.name) {
          throw conflict('GATEWAY_DEPLOY_RUNNING',
            `Gateway "${first.name}" was renamed while it waited to be deployed. Nothing was changed. Deploy it again.`);
        }
        return deployLocked(gw);
      });
      if (result !== PROFILE_BUSY) return result;
      if (!waiting) {
        if (waitingDeploys >= deployLimits.maxWaiting) throw profileBusy(first.name);
        waitingDeploys++;
        waiting = true;
      }
      if (Date.now() >= until) throw profileBusy(first.name);
      await sleep(GATEWAY_POLL_MS);
    }
  } finally {
    if (waiting) waitingDeploys--;
  }
}

async function recordRefusal(tq, gatewayId, r) {
  await tq(
    `UPDATE sip_gateways SET deploy_state = 'refused', deploy_message = $2, updated_at = now() WHERE id = $1`,
    [gatewayId, r.message]
  );
}

// Migration 055, rule R-8 (owner decision 2026-12-24): a deleted gateway that was deployed keeps its
// FreeSWITCH name until the D-2 clean-up has confirmed its file is gone (runtime_released_at). Its file
// has the same path as a re-created gateway of the same name (external/<name>.xml), so deploying the new
// gateway would silently replace the old one's running file. Refused instead, before any file is written
// and before FreeSWITCH is asked anything. The new gateway stays saved.
// Review fix H1: only a deleted gateway that was deployed AFTER this gateway's last deploy can own the
// file. A gateway re-created and deployed before migration 055 already owns its file (the old silent
// overwrite happened then); its redeploys are not refused, and nothing changes owner now.
async function previousGatewayRefusal(gw, tq) {
  const { rows: [held] } = await tq(
    `SELECT id FROM sip_gateways
      WHERE name_key = lower($1::text COLLATE "C") AND id <> $2
        AND deleted_at IS NOT NULL AND last_deployed_at IS NOT NULL AND runtime_released_at IS NULL
        AND last_deployed_at >= COALESCE((SELECT g.last_deployed_at FROM sip_gateways g WHERE g.id = $2), '-infinity'::timestamptz)
      LIMIT 1`,
    [gw.name, gw.id]);
  if (held?.id == null) return null;
  return { code: 'PREVIOUS_GATEWAY_STILL_ON_SERVER', message:
    `A deleted gateway named "${gw.name}" is still set up on FreeSWITCH. It must be removed from the server first; ` +
    'deploy again after that. Until automatic clean-up is available, edit the existing gateway instead of deleting and adding it again, or use a different name.' };
}

async function deployLocked(gw) {
  const gatewayId = gw.id;
  // M-1 first: until the server is set up (and on model A, the profile approved), FreeSWITCH is
  // not even asked. Checked again under the lock below, before the file is written.
  const early = await withTransaction(async (tq) => {
    await tq(`SELECT pg_advisory_xact_lock_shared(${SERVER_LOCK_SQL})`);
    const r = await deployRefusal(gw, DEPLOY_PROFILE, tq) || await previousGatewayRefusal(gw, tq);
    if (r) await recordRefusal(tq, gatewayId, r);
    return r;
  });
  if (early) throw conflict(early.code, early.message);

  // What FreeSWITCH runs under this name now (outside the server lock: ESL can be slow), asked at
  // most twice. If FreeSWITCH cannot be asked, nothing is written (audit fix round): FS-ENRS could
  // not tell whether a gateway of this name is running, whose it is, or whether a change that
  // "sofia status" does not show (a password) would be applied.
  let before = null;
  for (let i = 0; i < 2 && before === null; i++) {
    try { before = await gatewayStatus(gw.name); } catch { before = null; }
  }
  if (before === null) {
    const r = { code: 'FREESWITCH_NOT_ANSWERING', message:
      `FS-ENRS could not ask FreeSWITCH whether it runs a gateway named "${gw.name}", so nothing was changed. ` +
      'Check that FreeSWITCH is running and connected to FS-ENRS, then deploy again.' };
    await recordRefusal(query, gatewayId, r);
    throw conflict(r.code, r.message);
  }

  // M-1 (0-G1 Stage B): nothing is written until a Super Admin has recorded the server and
  // adopted its existing gateway files; on a shared server (model A) the profile needs an
  // owner's approval. A refusal writes no file and is kept on the gateway row.
  // The check and the file write run under the server lock (shared), so a Super Admin cannot
  // withdraw the approval or change the server in between. The lock is released before the
  // FreeSWITCH reload, which can take seconds.
  const xml = generateGatewayXml(gw);
  const checksum = gatewayContentChecksum(xml);   // what FreeSWITCH should run (fix round 2, H1)
  const filePath = gatewayFilePath(gw.name);
  let written = null;
  const refusal = await withTransaction(async (tq) => {
    await tq(`SELECT pg_advisory_xact_lock_shared(${SERVER_LOCK_SQL})`);
    let r = await deployRefusal(gw, DEPLOY_PROFILE, tq);
    if (!r) {
      // D-1: gateway names are global in FreeSWITCH; two gateways with one name share one file.
      // Migration 055 enforces this in the database; the check stays as defence in depth.
      const { rows: [other] } = await tq(
        `SELECT id FROM sip_gateways WHERE name_key = lower($1::text COLLATE "C") AND id <> $2 AND deleted_at IS NULL LIMIT 1`,
        [gw.name, gatewayId]);
      if (other?.id != null) {
        r = { code: 'GATEWAY_NAME_IN_USE', message:
          `Another gateway named "${gw.name}" exists on this FreeSWITCH server (possibly in another tenant). ` +
          'Gateway names must be unique on the server. Add this gateway again with a different name.' };
      }
    }
    // R-8 again under the server lock, right before the file is written (checked first above).
    if (!r) r = await previousGatewayRefusal(gw, tq);
    if (!r && before?.loaded && before.profile != null && before.profile !== DEPLOY_PROFILE) {
      r = { code: 'GATEWAY_NAME_IN_USE', message:
        `FreeSWITCH already runs a gateway named "${gw.name}" in the SIP profile "${before.profile}", which FS-ENRS does not manage. ` +
        'It was left unchanged. Add this gateway again with a different name.' };
    }
    // Where the scan found the name, and what it could not check: for the server log only (the
    // admin's message names no server file).
    const scan = { unchecked: [], definedIn: null };
    const other = r ? false : await otherFileDefinesGateway(path.posix.dirname(filePath), gw.name,
      path.posix.basename(filePath), { strict: before.loaded !== false, report: scan });
    const ids = { module: 'gatewayDeployment', gatewayId, tenantId: gw.tenant_id, gateway: gw.name };
    if (other === 'defined') {
      logger.warn({ ...ids, file: scan.definedIn }, 'Gateway deploy refused: another SIP profile file defines a gateway of this name');
    } else if (other === 'unchecked') {
      logger.warn({ ...ids, entry: scan.unchecked[0] }, 'Gateway deploy refused: FreeSWITCH runs this gateway and an entry in the ' +
        'SIP profiles folder cannot be checked (a link, a special, unreadable or too large file, an unreadable folder, or too many entries)');
    } else if (scan.unchecked.length) {
      // Not strict (FreeSWITCH does not run this gateway, so nothing running can be removed): what
      // could not be checked is skipped, but never silently. A redeploy while it runs is strict.
      logger.warn({ ...ids, entries: scan.unchecked.slice(0, 5), count: scan.unchecked.length },
        'Gateway deploy goes on: FreeSWITCH does not run this gateway, so SIP profiles entries that could not be checked were skipped');
    }
    if (other) {
      // The running gateway may be a customer's defined in another file of this folder: never removed.
      r = { code: 'GATEWAY_NAME_IN_USE', message: other === 'defined'
        ? `Another FreeSWITCH SIP profile file also defines a gateway named "${gw.name}", so FS-ENRS cannot tell which one FreeSWITCH runs. ` +
          'Nothing was changed. Add this gateway again with a different name, or ask the server operator about the other file.'
        : `A file in the FreeSWITCH SIP profiles folder cannot be checked, so FS-ENRS cannot be sure the gateway "${gw.name}" is its own. ` +
          'Nothing was changed. Ask the server operator to make every file in that folder readable by FS-ENRS and to replace links with regular files (see the gateway file permissions guide).' };
    }
    if (!r && before?.loaded) {
      const { rows: [busy] } = await tq(CAMPAIGN_USING_GATEWAY_SQL, [gw.name]);
      if (busy?.campaign_id != null) {
        r = { code: 'GATEWAY_IN_USE', message:
          `An emergency notification campaign is calling through gateway "${gw.name}" right now. ` +
          'Applying a change re-registers the gateway, and calls placed during those seconds would fail. Deploy again after the campaign has finished.' };
      }
    }
    if (!r) {
      // Review fix M1 (migration 055): "a file may exist" is last_deployed_at IS NOT NULL — the holding set
      // that keeps the name reserved once the gateway is deleted. It is recorded and committed BEFORE the
      // file is written (own connection, not this transaction), so a crash or restart between the write
      // and the final update can never leave a file on the server that no gateway reserves.
      const stamped = gw.last_deployed_at == null ? (await query(
        `UPDATE sip_gateways SET last_deployed_at = now() WHERE id = $1 AND last_deployed_at IS NULL RETURNING last_deployed_at::text AS mark`,
        [gatewayId])).rows[0]?.mark ?? null : null;   // text, not a JS Date: keeps the microseconds for the exact match below
      try {
        // 0640, FreeSWITCH group, never touches the folder or another file (0-G1 Stage C, F3/F8).
        // D-1: if FreeSWITCH already runs a gateway with this name, it must be ours (our file is there).
        written = await writeGatewayFile(filePath, xml, before?.loaded ? { requireExisting: {
          code: 'GATEWAY_NAME_IN_USE',
          message: `FreeSWITCH already runs a gateway named "${gw.name}" that was not set up by FS-ENRS. ` +
            'It was left unchanged and no file was written. Add this gateway again with a different name, or ask the server operator about that gateway.',
        } } : {});
      } catch (err) {
        if (!err.httpBody) throw err;            // unexpected: a file may exist, so the mark stays
        // The writer refused and wrote nothing: the mark set just above is taken back.
        if (stamped) {
          await query(`UPDATE sip_gateways SET last_deployed_at = NULL WHERE id = $1 AND last_deployed_at = $2::timestamptz`, [gatewayId, stamped]);
        }
        r = { code: err.httpBody.code, message: err.httpBody.error };
      }
    }
    if (r) await recordRefusal(tq, gatewayId, r);
    return r;
  });
  if (refusal) throw conflict(refusal.code, refusal.message);

  let reloaded = true;
  let reloadError = null;
  let verified = false;
  let verifyRaw = '';
  let verifyMessage = null;
  let removed = false;
  try {
    // D-1: "sofia profile external rescan" only adds gateways FreeSWITCH does not have yet; a
    // loaded gateway keeps its old settings ("Ignoring duplicate gateway"). So when its file
    // changed, or FreeSWITCH is not running what was saved, that one gateway (ours: checked
    // above) is removed first — killgw; calls already up on it stay up, checked on a real
    // FreeSWITCH — and loaded again. Never a profile restart: it would drop every call on it.
    // A registering gateway that FreeSWITCH reports as failed is refreshed too: it may still hold a
    // password saved before this fix, which "sofia status" does not show.
    const failing = Boolean(gw.register && /^FAIL/.test(before?.state || ''));
    // Audit fix round: "applied" means what FS-ENRS last verified FreeSWITCH loaded (deployed_checksum,
    // written only on a verified success), not what the file on disk holds. A deploy that wrote the
    // file can fail before FreeSWITCH loaded it (an XML error elsewhere, an ESL timeout, a crash);
    // judging by the file, the next deploy would skip the refresh, and a password or
    // caller-id-in-from change, which "sofia status" does not show, would be reported as applied.
    // Gateways deployed by an earlier FS-ENRS version have no checksum: they are refreshed once.
    const pending = Boolean(written.changed || gw.deployed_checksum !== checksum);
    const refresh = Boolean(before?.loaded && written.existed && (pending || failing || !liveMatches(before, gw)));

    // Audit F1: FreeSWITCH reads the XML first, before anything is removed. When any XML file on
    // the server has an error, reloadxml keeps the previous XML and still answers "+OK [<error>]"
    // (FreeSWITCH 1.10.12 on the 0-G1 test server: "+OK [[error near line 147]: unexpected closing
    // tag …]"); only "+OK [Success]" means it read the new files. A rescan after a failed reload
    // would load the previous settings, and a change "sofia status" does not show (a password)
    // would look applied. So anything else stops here: the running gateway is left as it is.
    const rx = String((await eslCommand('reloadxml')) ?? '');
    if (!RELOADXML_OK.test(rx)) {
      // FreeSWITCH's own error line is for the operator (server log), not for the admin's screen.
      logger.warn({ module: 'gatewayDeployment', gatewayId, tenantId: gw.tenant_id, gateway: gw.name,
        reloadxml: rx.split('\n')[0].slice(0, 200) }, 'Gateway deploy stopped before any change: FreeSWITCH reloadxml reported an error');
      throw new Error('FreeSWITCH could not read its configuration (an XML file on the FreeSWITCH server has an error). ' +
        (before.loaded ? `The running gateway "${gw.name}" was left unchanged. ` : `The gateway "${gw.name}" was not loaded. `) +
        'Ask the server operator to fix the file, then deploy again.');
    }

    let gone = true;
    let after = { loaded: false, raw: '' };
    const look = async () => {
      try { after = await gatewayStatus(gw.name); } catch { return false; }   // keep looking until the wait ends
      return liveMatches(after, gw);
    };
    const settle = () => (before?.state !== 'NOREG' ? sleep(UNREGISTER_SETTLE_MS) : null);
    const goneNow = () => waitFor(async () => {
      try { return !(await gatewayStatus(gw.name)).loaded; } catch { return false; }
    }, GATEWAY_REMOVE_WAIT_MS);
    let settled = !refresh;
    try {
      if (refresh) {
        removed = true;                                    // also if killgw times out after FreeSWITCH ran it
        await eslCommand(`sofia profile ${DEPLOY_PROFILE} killgw ${gw.name}`);
        gone = await goneNow();
        await settle();
        settled = true;
      }
    } finally {
      // A killgw that failed (timed out) may still have been run by FreeSWITCH: the removal wait and
      // the 3 s un-REGISTER wait come first here too (review R2-1). Then the rescan always runs, so
      // the gateway is never left removed.
      if (!settled) { await goneNow(); await settle(); }
      await eslCommand(`sofia profile ${DEPLOY_PROFILE} rescan`);
    }
    await waitFor(look, GATEWAY_LOAD_WAIT_MS);
    if (refresh && !after.loaded) {
      gone = true;                                                          // removed late: load it now
      await settle();
      await eslCommand(`sofia profile ${DEPLOY_PROFILE} rescan`);
      await waitFor(look, GATEWAY_LOAD_WAIT_MS);
    }
    verifyRaw = after.raw;
    if (refresh && !gone && after.loaded) {
      // The old gateway was still there when the rescan ran, so the rescan ignored the new file —
      // even if the settings "sofia status" shows look right (a password change is not shown).
      verifyMessage = `FreeSWITCH had not finished removing the old gateway "${gw.name}", so the new settings are not applied yet. ` +
        'Deploy again in a minute; until then the gateway may be missing.';
    } else if (liveMatches(after, gw)) {
      verified = true;
    } else if (!after.loaded) {
      verifyMessage = refresh
        ? `FreeSWITCH removed the old gateway "${gw.name}" but did not load the new settings. Check the gateway settings and deploy again.`
        : 'FreeSWITCH did not report the gateway after the reload. Check the gateway settings and deploy again.';
    } else {
      verifyMessage = `FreeSWITCH is still using the previous settings for gateway "${gw.name}". ` +
        'Try Deploy again; if it keeps failing, ask the server operator to restart the external SIP profile in a quiet period.';
    }
  } catch (err) {
    reloaded = false;
    if (removed) {
      logger.warn({ module: 'gatewayDeployment', gatewayId, tenantId: gw.tenant_id, gateway: gw.name, err: err.message },
        'Gateway deploy: FreeSWITCH stopped answering after the gateway was removed');
      reloadError = `FreeSWITCH did not answer during the deploy. The gateway "${gw.name}" may have been removed from FreeSWITCH, ` +
        'so calls through it can fail: deploy again now to load it.';
    } else {
      reloadError = err.message;
    }
  }

  const status = reloaded && verified ? 'success' : 'failed';
  await query(
    `UPDATE sip_gateways
        SET last_deployed_at = now(), last_deployment_status = $2::text, updated_at = now(),
            deploy_state = CASE WHEN $2::text = 'success' THEN 'deployed' ELSE 'failed' END,
            deploy_message = CASE WHEN $2::text = 'success' THEN NULL ELSE $3::text END,
            deployed_checksum = CASE WHEN $2::text = 'success' THEN $4::text ELSE deployed_checksum END
      WHERE id = $1`,
    [gatewayId, status, reloadError || verifyMessage, checksum]
  );

  return {
    status,
    file_path: filePath,
    reloaded,
    reload_error: reloadError,
    verified,
    verify_message: verifyMessage,
    verify_detail: verifyRaw,
  };
}
