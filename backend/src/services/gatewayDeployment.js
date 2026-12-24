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
import { generateGatewayXml } from '../utils/gatewayXmlGenerator.js';
import { eslCommand } from './eslService.js';
import { query, withTransaction } from '../db/pool.js';
import { deployRefusal, SERVER_LOCK_SQL } from './fsServerService.js';
import { writeGatewayFile, otherFileDefinesGateway } from './gatewayFileWriter.js';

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

export async function deployGateway(gatewayId) {
  const { rows: [gw] } = await query(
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

  // D-1: one deploy of a gateway name at a time (a double click, or two admins): the lock is
  // held until FreeSWITCH has reloaded and been checked. Another deploy of it is refused.
  // It keeps one pooled connection for the deploy (about a second; at most ~20 s when FreeSWITCH
  // is slow) — only admins deploy, one gateway at a time each.
  return withTransaction(async (lockq) => {
    const { rows: [lock] } = await lockq(
      `SELECT pg_try_advisory_xact_lock(hashtext('fs-enrs:gateway-deploy'), hashtext(lower($1))) AS ok`, [gw.name]);
    if (!lock?.ok) {
      throw conflict('GATEWAY_DEPLOY_RUNNING', `Gateway "${gw.name}" is being deployed already. Wait a few seconds and look again.`);
    }
    return deployLocked(gw);
  });
}

async function recordRefusal(tq, gatewayId, r) {
  await tq(
    `UPDATE sip_gateways SET deploy_state = 'refused', deploy_message = $2, updated_at = now() WHERE id = $1`,
    [gatewayId, r.message]
  );
}

async function deployLocked(gw) {
  const gatewayId = gw.id;
  // M-1 first: until the server is set up (and on model A, the profile approved), FreeSWITCH is
  // not even asked. Checked again under the lock below, before the file is written.
  const early = await withTransaction(async (tq) => {
    await tq(`SELECT pg_advisory_xact_lock_shared(${SERVER_LOCK_SQL})`);
    const r = await deployRefusal(gw, DEPLOY_PROFILE, tq);
    if (r) await recordRefusal(tq, gatewayId, r);
    return r;
  });
  if (early) throw conflict(early.code, early.message);

  // What FreeSWITCH runs under this name now (outside the server lock: ESL can be slow).
  // null = FreeSWITCH could not be asked: the file is still written, but nothing is removed.
  let before = null;
  try { before = await gatewayStatus(gw.name); } catch { before = null; }

  // M-1 (0-G1 Stage B): nothing is written until a Super Admin has recorded the server and
  // adopted its existing gateway files; on a shared server (model A) the profile needs an
  // owner's approval. A refusal writes no file and is kept on the gateway row.
  // The check and the file write run under the server lock (shared), so a Super Admin cannot
  // withdraw the approval or change the server in between. The lock is released before the
  // FreeSWITCH reload, which can take seconds.
  const xml = generateGatewayXml(gw);
  const filePath = gatewayFilePath(gw.name);
  let written = null;
  const refusal = await withTransaction(async (tq) => {
    await tq(`SELECT pg_advisory_xact_lock_shared(${SERVER_LOCK_SQL})`);
    let r = await deployRefusal(gw, DEPLOY_PROFILE, tq);
    if (!r) {
      // D-1: gateway names are global in FreeSWITCH; two gateways with one name share one file.
      const { rows: [other] } = await tq(
        `SELECT id FROM sip_gateways WHERE lower(name) = lower($1) AND id <> $2 AND deleted_at IS NULL LIMIT 1`,
        [gw.name, gatewayId]);
      if (other?.id != null) {
        r = { code: 'GATEWAY_NAME_IN_USE', message:
          `Another gateway named "${gw.name}" exists on this FreeSWITCH server (possibly in another tenant). ` +
          'Gateway names must be unique on the server. Add this gateway again with a different name.' };
      }
    }
    if (!r && before?.loaded && before.profile != null && before.profile !== DEPLOY_PROFILE) {
      r = { code: 'GATEWAY_NAME_IN_USE', message:
        `FreeSWITCH already runs a gateway named "${gw.name}" in the SIP profile "${before.profile}", which FS-ENRS does not manage. ` +
        'It was left unchanged. Add this gateway again with a different name.' };
    }
    const other = r ? false : await otherFileDefinesGateway(path.posix.dirname(filePath), gw.name,
      path.posix.basename(filePath), { strict: before?.loaded !== false });
    if (other) {
      // The running gateway may be a customer's defined in another file of this folder: never removed.
      r = { code: 'GATEWAY_NAME_IN_USE', message: other === 'defined'
        ? `Another file in the SIP profile folder also defines a gateway named "${gw.name}", so FS-ENRS cannot tell which one FreeSWITCH runs. ` +
          'Nothing was changed. Add this gateway again with a different name, or ask the server operator about the other file.'
        : `A file in the SIP profile folder cannot be checked, so FS-ENRS cannot be sure the running gateway "${gw.name}" is its own. ` +
          'Nothing was changed. Ask the server operator to make every file in that folder readable by FS-ENRS (see the gateway file permissions guide).' };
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
      try {
        // 0640, FreeSWITCH group, never touches the folder or another file (0-G1 Stage C, F3/F8).
        // D-1: if FreeSWITCH already runs a gateway with this name, it must be ours (our file is there).
        written = await writeGatewayFile(filePath, xml, before?.loaded ? { requireExisting: {
          code: 'GATEWAY_NAME_IN_USE',
          message: `FreeSWITCH already runs a gateway named "${gw.name}" that was not set up by FS-ENRS. ` +
            'It was left unchanged and no file was written. Add this gateway again with a different name, or ask the server operator about that gateway.',
        } } : {});
      } catch (err) {
        if (!err.httpBody) throw err;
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
    const refresh = Boolean(before?.loaded && written.existed && (written.changed || failing || !liveMatches(before, gw)));
    let gone = true;
    let after = null;
    try {
      if (refresh) {
        await eslCommand(`sofia profile ${DEPLOY_PROFILE} killgw ${gw.name}`);
        removed = true;
        gone = await waitFor(async () => {
          try { return !(await gatewayStatus(gw.name)).loaded; } catch { return false; }
        }, GATEWAY_REMOVE_WAIT_MS);
        if (before.state !== 'NOREG') await new Promise(r => setTimeout(r, UNREGISTER_SETTLE_MS));
      }
      await eslCommand('reloadxml');
    } finally {
      // After a killgw the rescan always runs, so the gateway is never left removed.
      await eslCommand(`sofia profile ${DEPLOY_PROFILE} rescan`);
    }
    await waitFor(async () => liveMatches(after = await gatewayStatus(gw.name), gw), GATEWAY_LOAD_WAIT_MS);
    if (refresh && !after.loaded) {
      gone = true;                                                          // removed late: load it now
      await eslCommand(`sofia profile ${DEPLOY_PROFILE} rescan`);
      await waitFor(async () => liveMatches(after = await gatewayStatus(gw.name), gw), GATEWAY_LOAD_WAIT_MS);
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
        : 'FreeSWITCH did not report the gateway after the reload.';
    } else {
      verifyMessage = `FreeSWITCH is still using the previous settings for gateway "${gw.name}". ` +
        'Try Deploy again; if it keeps failing, ask the server operator to restart the external SIP profile in a quiet period.';
    }
  } catch (err) {
    reloaded = false;
    reloadError = removed
      ? `${err.message}. The gateway "${gw.name}" was removed from FreeSWITCH; deploy again to load it.`
      : err.message;
  }

  const status = reloaded && verified ? 'success' : 'failed';
  await query(
    `UPDATE sip_gateways
        SET last_deployed_at = now(), last_deployment_status = $2::text, updated_at = now(),
            deploy_state = CASE WHEN $2::text = 'success' THEN 'deployed' ELSE 'failed' END,
            deploy_message = CASE WHEN $2::text = 'success' THEN NULL ELSE $3::text END
      WHERE id = $1`,
    [gatewayId, status, reloadError || verifyMessage]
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
