/**
 * What FreeSWITCH runs for one SIP gateway, and the locks around changing it — shared by the gateway
 * deploy (gatewayDeployment.js) and the D-2 removal of a deleted gateway (gatewayRemoval.js), so both
 * use one lock order, one wait rule and one FreeSWITCH command sequence (D-2 plan §3.2: no copied code).
 *
 * Extracted unchanged from gatewayDeployment.js (D-1, audit F1/F3, fix rounds); gatewayDeployment.js
 * re-exports the constants and helpers it exported before.
 */

import path from 'path';
import { fsPathService } from './freeSwitchPathService.js';
import { eslCommand } from './eslService.js';
import { withTransaction } from '../db/pool.js';
import { fenceMutation } from './fsWriterLock.js';

// The deploy writes into the external profile folder today (gatewayFilePath); per-profile files are WP6.
export const DEPLOY_PROFILE = 'external';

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
// can change it. The D-2 removal waits by the same rule (and counts as a waiting deploy).
export const deployLimits = { profileWaitMs: 20000, maxWaiting: 3 };
let waitingDeploys = 0;
const PROFILE_BUSY = Symbol('profile busy');
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const RELOADXML_OK = /^\s*\+OK \[Success\]\s*$/;   // mod_commands: "+OK [%s]" with "Success" or the error

// The per-name try-lock (deploy, delete — R-10 — and the D-2 removal) and the per-profile try-lock.
export const GATEWAY_NAME_LOCK_SQL =
  `SELECT pg_try_advisory_xact_lock(hashtext('fs-enrs:gateway-deploy'), hashtext(lower($1))) AS ok`;
const PROFILE_LOCK_SQL =
  `SELECT pg_try_advisory_xact_lock(hashtext('fs-enrs:gateway-reload'), hashtext($1)) AS ok`;

// Names FreeSWITCH gives a meaning of its own: "killgw _all_" removes every gateway of the profile.
const GATEWAY_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export function gatewayNameAllowed(name) {
  return typeof name === 'string' && GATEWAY_NAME_RE.test(name) && !/^_all_$/i.test(name);
}

export async function waitFor(check, ms) {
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

export async function gatewayStatus(name) {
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

// An ESL command with an own timeout only when one is given (the deploy's calls stay exactly as they were).
export const esl = (cmd, timeoutMs) => (timeoutMs == null ? eslCommand(cmd) : eslCommand(cmd, timeoutMs));

export function gatewayFilePath(name) {
  return path.posix.join(fsPathService.getSipProfileDir(), 'external', `${name}.xml`);   // = DEPLOY_PROFILE (W6 source check)
}

/**
 * Runs fn(lockq) inside one transaction that holds the per-name and the per-profile try-locks, in that
 * order (R-2). Name busy → nameBusy() is thrown at once. Profile busy → everything is let go (no
 * database connection is held while waiting) and tried again every GATEWAY_POLL_MS, at most
 * deployLimits.profileWaitMs, with at most deployLimits.maxWaiting waiting; then profileBusy() is thrown.
 * The locks are released when the transaction ends, i.e. after fn's statements commit.
 * waitMs: a shorter profile wait for a caller with a tighter time budget (the D-2 removal).
 */
export async function withGatewayLocks(name, fn, { nameBusy, profileBusy, waitMs }) {
  const until = Date.now() + (waitMs == null ? deployLimits.profileWaitMs : Math.min(waitMs, deployLimits.profileWaitMs));
  let waiting = false;
  try {
    for (;;) {
      const result = await withTransaction(async (lockq) => {
        const { rows: [lock] } = await lockq(GATEWAY_NAME_LOCK_SQL, [name]);
        if (!lock?.ok) throw nameBusy();
        const { rows: [turn] } = await lockq(PROFILE_LOCK_SQL, [DEPLOY_PROFILE]);
        if (!turn?.ok) return PROFILE_BUSY;
        return { value: await fn(lockq) };
      });
      if (result !== PROFILE_BUSY) return result.value;
      if (!waiting) {
        if (waitingDeploys >= deployLimits.maxWaiting) throw profileBusy();
        waitingDeploys++;
        waiting = true;
      }
      if (Date.now() >= until) throw profileBusy();
      await sleep(GATEWAY_POLL_MS);
    }
  } finally {
    if (waiting) waitingDeploys--;
  }
}

/** Has FreeSWITCH dropped the gateway? Polled up to ms (default GATEWAY_REMOVE_WAIT_MS); never throws. */
export const waitGatewayGone = (name, ms = GATEWAY_REMOVE_WAIT_MS) => waitFor(async () => {
  try { return !(await gatewayStatus(name)).loaded; } catch { return false; }
}, ms);

/** After a removal: the un-REGISTER wait, unless the gateway did not register (NOREG). */
export const settleAfterRemoval = (before) => (before?.state !== 'NOREG' ? sleep(UNREGISTER_SETTLE_MS) : null);

/**
 * Removes one loaded gateway: killgw → wait until "sofia status" no longer shows it → settle.
 * Returns whether it was seen gone. A killgw that fails (times out) may still have been run by
 * FreeSWITCH: the removal wait and the settle come first, then the error is thrown (review R2-1).
 * Never a profile restart. opts (removal only): { waitMs, timeoutMs } — gone wait and ESL timeout.
 */
export async function removeLoadedGateway(name, before, { waitMs, timeoutMs } = {}) {
  fenceMutation();        // PR-E: killgw changes what FreeSWITCH runs — only while this section still holds the lock
  try {
    await esl(`sofia profile ${DEPLOY_PROFILE} killgw ${name}`, timeoutMs);
  } catch (err) {
    await waitGatewayGone(name, waitMs);
    await settleAfterRemoval(before);
    throw err;
  }
  const gone = await waitGatewayGone(name, waitMs);
  await settleAfterRemoval(before);
  return gone;
}

export const rescanProfile = (timeoutMs) => {
  fenceMutation();        // PR-E: the rescan loads gateways from the files — only while this section still holds the lock
  return esl(`sofia profile ${DEPLOY_PROFILE} rescan`, timeoutMs);
};

/**
 * Waits up to GATEWAY_LOAD_WAIT_MS until FreeSWITCH runs `gw`'s settings (matches(live) when given,
 * else liveMatches). Returns the last status seen (`last` when none could be read).
 */
export async function verifyLoaded(gw, { last = { loaded: false, raw: '' }, matches } = {}) {
  let after = last;
  const check = matches || ((live) => liveMatches(live, gw));
  await waitFor(async () => {
    try { after = await gatewayStatus(gw.name); } catch { return false; }   // keep looking until the wait ends
    return check(after);
  }, GATEWAY_LOAD_WAIT_MS);
  return after;
}

/** rescan → verify: FreeSWITCH loads gateways it does not have yet from the XML it read last. */
export async function loadGateway(gw, opts = {}) {
  await rescanProfile(opts.timeoutMs);
  return verifyLoaded(gw, opts);
}
