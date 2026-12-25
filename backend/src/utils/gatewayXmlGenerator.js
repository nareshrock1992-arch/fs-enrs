/**
 * FreeSWITCH SIP Gateway XML Generator — Phase 4.
 *
 * Generates the gateway XML fragment FreeSWITCH's mod_sofia loads from
 * ${FS_SIP_PROFILE_DIR}/external/<name>.xml (the standard location for
 * an external/trunk gateway on a default install). Written and reloaded
 * through the same generate → write → reloadxml → verify pipeline
 * deploymentEngine.js already uses for IVR dialplan XML — see
 * services/gatewayDeployment.js.
 */

import { createHash } from 'crypto';

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g,  '&amp;')
    .replace(/</g,  '&lt;')
    .replace(/>/g,  '&gt;')
    .replace(/"/g,  '&quot;')
    .replace(/'/g,  '&apos;');
}

// The file without its "Generated: <time>" line. (0-G2: also the input of the keyed fingerprint.)
export const gatewayBody = (x) => String(x).replace(/^ {2}Generated: [^\n]*\n/m, '');

/**
 * Same gateway file apart from its "Generated: <time>" line? (D-1: an unchanged gateway is not
 * re-registered on deploy.)
 */
export function sameGatewayContent(a, b) {
  return gatewayBody(a) === gatewayBody(b);
}

/**
 * Fix round 2 (H1): a fingerprint of a gateway file's content, without its "Generated:" line. Kept as
 * deployed_checksum once FreeSWITCH is verified to run it, so a deploy knows whether FreeSWITCH has
 * loaded what the file holds — the file on disk alone cannot tell (a deploy can write it and fail).
 */
export function gatewayContentChecksum(xml) {
  return createHash('sha256').update(gatewayBody(xml)).digest('hex');
}

/**
 * @param {{name, host, port, username, password, register, caller_id_in_from}} gw
 */
export function generateGatewayXml(gw) {
  const params = [
    `      <param name="username" value="${escapeXml(gw.username || gw.name)}"/>`,
    gw.password ? `      <param name="password" value="${escapeXml(gw.password)}"/>` : null,
    `      <param name="realm" value="${escapeXml(gw.host)}"/>`,
    `      <param name="proxy" value="${escapeXml(gw.host)}:${escapeXml(gw.port || 5060)}"/>`,
    `      <param name="register" value="${gw.register ? 'true' : 'false'}"/>`,
    `      <param name="caller-id-in-from" value="${gw.caller_id_in_from ? 'true' : 'false'}"/>`,
  ].filter(Boolean).join('\n');

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<!--',
    `  ENRS SIP Gateway: ${escapeXml(gw.name)} (${escapeXml(gw.type || 'generic_sip')})`,
    `  Generated: ${new Date().toISOString()}`,
    '  DO NOT EDIT MANUALLY.',
    '  Regenerate via: Settings → Telephony Gateways.',
    '-->',
    '<include>',
    `  <gateway name="${escapeXml(gw.name)}">`,
    params,
    '  </gateway>',
    '</include>',
  ].join('\n');
}
