/**
 * D-2 — wording for deleting a gateway and removing a deleted one from FreeSWITCH.
 * Plan: FS-ENGINEERING/feature-briefs/0G1_D2_GATEWAY_CLEANUP_PLAN.md §3.4.
 *
 * The server answers { deleted, runtime, reason, warnings }:
 *   runtime 'removed'  — FreeSWITCH ran it; it was removed.
 *   runtime 'released' — FreeSWITCH no longer had it; its name is free.
 *   runtime 'waiting'  — not removed yet (in use, FreeSWITCH busy or not answering); reason says why.
 *   runtime 'kept'     — left on FreeSWITCH on purpose (not provably this gateway's); reason says why.
 *   runtime null       — never deployed: nothing to do on FreeSWITCH.
 */

// Roles that may delete, deploy and remove gateways from FreeSWITCH (backend: superAdminOrAdmin).
export const canManageGateways = (role) => role === 'ADMIN' || role === 'SUPER_ADMIN';

// A gateway that was ever written to FreeSWITCH (the server decides the same way: last_deployed_at).
export const wasDeployed = (gw) => Boolean(gw?.last_deployed_at);

export function deleteConfirmMessage(gw) {
  if (wasDeployed(gw)) {
    return `Delete gateway "${gw.name}"? It will also be removed from FreeSWITCH. ` +
      'New calls that name this gateway will no longer go through it.';
  }
  return `Delete gateway "${gw.name}"? Calls using it will fall back to internal dialing.`;
}

const warningsOf = (r) => (Array.isArray(r?.warnings) ? r.warnings.filter(Boolean).map(String) : []);
const reasonOf = (r) => (r?.reason ? String(r.reason).trim() : '');

/**
 * The notice after a delete (mode 'delete') or a "Remove from FreeSWITCH" / "Finish clean-up" retry
 * (mode 'retry'; gw = the held row). The server's reason is a full sentence about the gateway and is
 * shown as it is, never inside a sentence of ours (review F-M1).
 * Returns { message, type: 'success'|'warning', detail } — detail is the warnings, one per line, or ''.
 */
export function removalNotice(result, mode = 'delete', gw = null) {
  const detail = warningsOf(result).join('\n');
  const runtime = result?.runtime ?? null;
  const reason = reasonOf(result);
  const ok = (message) => ({ message, type: detail ? 'warning' : 'success', detail });
  const attention = (message) => ({ message, type: 'warning', detail });
  const notDone = 'It was not removed from FreeSWITCH yet; see "Deleted — still on FreeSWITCH" below.';

  if (mode === 'delete') {
    if (runtime === 'removed')  return ok('Gateway deleted and removed from FreeSWITCH.');
    if (runtime === 'released') return ok(`Gateway deleted. ${reason || 'FreeSWITCH no longer runs it.'}`);
    if (runtime === 'waiting' || runtime === 'kept') return attention(`Gateway deleted. ${reason || notDone}`);
    return ok('Gateway deleted.');
  }
  const name = gw?.name ? `Gateway "${gw.name}"` : 'The gateway';
  if (runtime === 'removed')  return ok(`${name} was removed from FreeSWITCH.`);
  if (runtime === 'released') {
    if (gw?.cleanup_file_left && !detail) return ok(`Clean-up of gateway "${gw.name}" is finished.`);
    return ok(reason || `${name} is no longer on FreeSWITCH.`);
  }
  if (runtime === 'waiting' || runtime === 'kept') return attention(reason || `${name} is still on FreeSWITCH. Try again in a minute.`);
  return ok(`${name} is not on FreeSWITCH.`);
}

/**
 * A delete or retry whose answer did not arrive (proxy timeout 502/503/504, or the network dropped).
 * The server may still finish the removal, so the admin is pointed at the held list.
 */
export function isSlowAnswer(err) {
  // Only a lost answer counts: a network failure (fetch throws a TypeError; the client maps an unreachable
  // server to status 0) or a proxy timeout. Other errors without a status (e.g. "Session expired") do not.
  if (err instanceof TypeError) return true;
  const status = err?.status;
  return status === 0 || status === 502 || status === 503 || status === 504;
}
export const SLOW_ANSWER = 'FreeSWITCH is taking long. Check the list "Deleted — still on FreeSWITCH" in a minute.';

/**
 * The note under a gateway's Deploy Status when the last deploy did not go through
 * (refused before anything was written, or FreeSWITCH could not load it). '' when there is none.
 */
export function deployNote(gw) {
  const msg = gw?.deploy_message ? String(gw.deploy_message).trim() : '';
  if (!msg) return '';
  if (gw.deploy_state === 'refused') return `Last deploy refused: ${msg}`;
  if (gw.deploy_state === 'failed')  return msg;
  return '';
}

// "Deleted — still on FreeSWITCH" rows: the server's reason (always a full sentence) and the action.
export function heldReason(gw) {
  const reason = gw?.reason ? String(gw.reason).trim() : '';
  if (reason) return reason;
  return gw?.cleanup_file_left
    ? 'Removed from FreeSWITCH; a clean-up file is still on the server.'
    : 'Not removed from FreeSWITCH yet.';
}
export const heldAction = (gw) => (gw?.cleanup_file_left ? 'Finish clean-up' : 'Remove from FreeSWITCH');
