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
import { writeGatewayFile } from './gatewayFileWriter.js';

// The deploy writes into the external profile folder today (gatewayFilePath); per-profile files are WP6.
const DEPLOY_PROFILE = 'external';

function gatewayFilePath(name) {
  return path.posix.join(fsPathService.getSipProfileDir(), 'external', `${name}.xml`);
}

export async function deployGateway(gatewayId) {
  const { rows: [gw] } = await query(
    `SELECT * FROM sip_gateways WHERE id = $1 AND deleted_at IS NULL`,
    [gatewayId]
  );
  if (!gw) throw Object.assign(new Error('Gateway not found'), { status: 404 });
  // Checked again here (not only in the route): an inactive gateway is never written (0-G1, G16).
  if (!gw.is_active) {
    const message = `Gateway "${gw.name}" is switched off. Switch it on and save before deploying it.`;
    throw Object.assign(new Error(message), { status: 409, httpBody: { error: message, code: 'GATEWAY_INACTIVE' } });
  }
  // M-1 (0-G1 Stage B): nothing is written until a Super Admin has recorded the server and
  // adopted its existing gateway files; on a shared server (model A) the profile needs an
  // owner's approval. A refusal writes no file and is kept on the gateway row.
  // The check and the file write run under the server lock (shared), so a Super Admin cannot
  // withdraw the approval or change the server in between. The lock is released before the
  // FreeSWITCH reload, which can take seconds.
  const xml = generateGatewayXml(gw);
  const filePath = gatewayFilePath(gw.name);
  const refusal = await withTransaction(async (tq) => {
    await tq(`SELECT pg_advisory_xact_lock_shared(${SERVER_LOCK_SQL})`);
    let r = await deployRefusal(gw, DEPLOY_PROFILE, tq);
    if (!r) {
      try {
        // 0640, FreeSWITCH group, never touches the folder or another file (0-G1 Stage C, F3/F8).
        await writeGatewayFile(filePath, xml);
      } catch (err) {
        if (!err.httpBody) throw err;
        r = { code: err.httpBody.code, message: err.httpBody.error };
      }
    }
    if (r) {
      await tq(
        `UPDATE sip_gateways SET deploy_state = 'refused', deploy_message = $2, updated_at = now() WHERE id = $1`,
        [gatewayId, r.message]
      );
    }
    return r;
  });
  if (refusal) {
    throw Object.assign(new Error(refusal.message), { status: 409, httpBody: { error: refusal.message, code: refusal.code } });
  }

  let reloaded = true;
  let reloadError = null;
  try {
    await eslCommand('reloadxml');
    // Rescan the external profile so the new/changed gateway actually
    // registers — reloadxml alone re-parses config but does not by
    // itself force mod_sofia to pick up a new gateway file.
    await eslCommand('sofia profile external rescan');
  } catch (err) {
    reloaded = false;
    reloadError = err.message;
  }

  let verified = false;
  let verifyRaw = '';
  if (reloaded) {
    try {
      // A short settle delay before checking — mirrors the retry
      // rationale in eslService.js's verifyExtensionLoaded: profile
      // rescans are not instantaneous.
      await new Promise(r => setTimeout(r, 500));
      verifyRaw = await eslCommand(`sofia status gateway ${gw.name}`);
      verified = typeof verifyRaw === 'string' && verifyRaw.toLowerCase().includes(gw.name.toLowerCase());
    } catch (err) {
      verifyRaw = err.message;
    }
  }

  const status = reloaded && verified ? 'success' : 'failed';
  await query(
    `UPDATE sip_gateways
        SET last_deployed_at = now(), last_deployment_status = $2::text, updated_at = now(),
            deploy_state = CASE WHEN $2::text = 'success' THEN 'deployed' ELSE 'failed' END,
            deploy_message = CASE WHEN $2::text = 'success' THEN NULL ELSE $3::text END
      WHERE id = $1`,
    [gatewayId, status, reloadError || (verified ? null : 'FreeSWITCH did not report the gateway after the reload.')]
  );

  return {
    status,
    file_path: filePath,
    reloaded,
    reload_error: reloadError,
    verified,
    verify_detail: verifyRaw,
  };
}
