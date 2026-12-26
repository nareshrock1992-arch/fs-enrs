/**
 * 0-G2 — trunk password commands (run from backend/):
 *   npm run gateway:encrypt   encrypt / repair every stored trunk password
 *                             (the same reconcile the backend runs at every start)
 *   npm run gateway:rekey     also move every value still under GATEWAY_KEY_FILE_OLD to GATEWAY_KEY_FILE —
 *                             D4: trunk passwords AND the encrypted Config Center history (config_versions)
 *                             (keep the old key file until "values under another key left: 0")
 * D4 — Config Center history (plan enrs-d4-config-center-secrets.md §2.7):
 *   npm run config:secrets    mask secrets in history written before D4 (the same reconcile the backend runs
 *                             at every start); with the key the exact text is kept encrypted, without it the
 *                             old versions can no longer be rolled back
 *
 * Prints only counts and error codes — never a row, a parameter, a password, a key or an error object.
 * Exit code: 0 done, 1 failures or no key, 2 wrong usage.
 */
import { pathToFileURL } from 'url';

const codeOf = (err) => String(err?.code || 'ERROR').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);

/**
 * Run one command. `say` receives each output line. Returns the exit code; never throws.
 * The database pool is ended only when `endPool` is true (the command line).
 */
export async function main(mode, { say = (line) => process.stdout.write(`${line}\n`), endPool = false } = {}) {
  if (mode !== 'encrypt' && mode !== 'rekey' && mode !== 'config') {
    say('Usage: node scripts/gateway-secrets.js encrypt|rekey|config');
    return 2;
  }
  let pool = null;
  let exitCode = 0;
  try {
    const db = await import('../src/db/pool.js');
    pool = db.pool;
    const { reconcileGatewayPasswords } = await import('../src/services/gatewayPasswordReconcile.js');
    const { gatewayKeyStatus } = await import('../src/services/secretBox.js');
    const configSecrets = await import('../platform/configuration/secrets/configSecretsReconcile.js');
    if (mode === 'config') return await configCommand(configSecrets, gatewayKeyStatus, say);
    const r = await reconcileGatewayPasswords({ rekey: mode === 'rekey' });
    if (r.skipped) {
      say(`[gateway-secrets] no encryption key: ${r.code}. Set GATEWAY_KEY_FILE to a file with 64 hex characters.`);
      exitCode = 1;
    } else {
      const c = r.counts;
      say(`[gateway-secrets] ${mode}: checked ${c.checked}, encrypted ${c.encrypted}, repaired ${c.repaired}, ` +
        `rekeyed ${c.rekeyed}, unchanged ${c.unchanged}, failed ${c.failed}`);
      if (r.errors.length) say(`[gateway-secrets] error codes: ${r.errors.join(', ')}`);
      const key = gatewayKeyStatus();
      const { rows: [left] } = await db.query(
        `SELECT count(*)::int AS n FROM sip_gateways
          WHERE deleted_at IS NULL AND password_enc IS NOT NULL AND password_enc <> '' AND split_part(password_enc, ':', 2) <> $1`,
        [key.keyId]);
      say(`[gateway-secrets] values under another key left: ${left?.n ?? 0}`);
      if (c.failed) exitCode = 1;
      if (mode === 'rekey') {
        const rc = await configCommand(configSecrets, gatewayKeyStatus, say, { rekey: true });
        if (rc) exitCode = rc;
      }
    }
  } catch (err) {
    say(`[gateway-secrets] failed: ${codeOf(err)}`);
    exitCode = 1;
  } finally {
    if (endPool && pool) await pool.end().catch(() => {});
  }
  return exitCode;
}

/** D4: the Config Center history reconcile (mode config, and part of rekey). Counts only. Returns an exit code. */
async function configCommand(configSecrets, gatewayKeyStatus, say, { rekey = false } = {}) {
  const r = await configSecrets.reconcileConfigSecrets({ rekey });
  const c = r.counts;
  say(`[config-secrets] ${rekey ? 'rekey' : 'reconcile'}: checked ${c.checked}, encrypted ${c.encrypted}, ` +
    `masked without key ${c.masked}, rekeyed ${c.rekeyed}, unchanged ${c.unchanged}, audit rows masked ${c.audit}, failed ${c.failed}`);
  if (!r.keyAvailable) say(`[config-secrets] no encryption key: ${r.code}. Versions masked now cannot be rolled back.`);
  if (r.errors.length) say(`[config-secrets] error codes: ${r.errors.join(', ')}`);
  if (r.keyAvailable) {
    const left = await configSecrets.countConfigVersionsUnderOtherKey(gatewayKeyStatus().keyId);
    say(`[config-secrets] versions under another key left: ${left}`);
  }
  return c.failed ? 1 : 0;
}

// Command line only (not when a test imports main).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const say = (line) => process.stdout.write(`${line}\n`);
  // Unhandled errors would otherwise be printed whole by Node (incl. SQL parameters): code only.
  process.on('unhandledRejection', (err) => { say(`[gateway-secrets] failed: ${codeOf(err)}`); process.exit(1); });
  process.on('uncaughtException', (err) => { say(`[gateway-secrets] failed: ${codeOf(err)}`); process.exit(1); });
  await import('../load-env.js');
  process.exit(await main(process.argv[2], { say, endPool: true }));
}
