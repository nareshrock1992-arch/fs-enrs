/**
 * 0-G2 — trunk password commands (run from backend/):
 *   npm run gateway:encrypt   encrypt / repair every stored trunk password
 *                             (the same reconcile the backend runs at every start)
 *   npm run gateway:rekey     also move every value still under GATEWAY_KEY_FILE_OLD to GATEWAY_KEY_FILE
 *                             (keep the old key file until "values under another key left: 0")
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
  if (mode !== 'encrypt' && mode !== 'rekey') {
    say('Usage: node scripts/gateway-secrets.js encrypt|rekey');
    return 2;
  }
  let pool = null;
  let exitCode = 0;
  try {
    const db = await import('../src/db/pool.js');
    pool = db.pool;
    const { reconcileGatewayPasswords } = await import('../src/services/gatewayPasswordReconcile.js');
    const { gatewayKeyStatus } = await import('../src/services/secretBox.js');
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
    }
  } catch (err) {
    say(`[gateway-secrets] failed: ${codeOf(err)}`);
    exitCode = 1;
  } finally {
    if (endPool && pool) await pool.end().catch(() => {});
  }
  return exitCode;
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
