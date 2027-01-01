/**
 * The live DialplanInspector, wired to this server's FreeSWITCH (ESL) and script folder.
 * Shared by Config Center's read-only inspection (routes/v1/platformConfig.js) and PBX Numbers (routes/v1/pbx.js),
 * so both ask FreeSWITCH the same allow-listed read commands and classify entries the same way.
 */
import { readFile } from 'fs/promises';
import { DialplanInspector } from './DialplanInspector.js';
import { query } from '../../../src/db/pool.js';
import { config } from '../../../src/config/index.js';

/** True when the ESL host is this machine (loopback address). */
export function isLocalHost(host) {
  return /^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/i.test(String(host ?? '').trim());
}

/** Names of the dialplan entries FS-ENRS really generated (enrs_ivr_<bound number>). */
export async function loadGeneratedNames(q = query) {
  const { rows } = await q(
    `SELECT number FROM emergency_numbers
      WHERE deleted_at IS NULL AND is_active = true AND ivr_flow_id IS NOT NULL`
  );
  return new Set(rows.map((r) => `enrs_ivr_${r.number}`));
}

/** A DialplanInspector for the configured FreeSWITCH. Sends only its allow-listed read commands; never writes. */
export async function createLiveInspector() {
  const [eslMod, pathMod] = await Promise.all([
    import('../../../src/services/eslService.js'),
    import('../../../src/services/freeSwitchPathService.js'),
  ]);
  return new DialplanInspector({
    command: (cmd) => eslMod.eslCommand(cmd, 20_000),
    readFile: (p) => readFile(p, 'utf8'),
    scriptDir: pathMod.fsPathService.getScriptDir(),
    loadGeneratedNames,
    // A script missing here proves nothing when FreeSWITCH runs on another host (checkpoint I1).
    scriptsLocal: isLocalHost(config.esl.host),
  });
}
