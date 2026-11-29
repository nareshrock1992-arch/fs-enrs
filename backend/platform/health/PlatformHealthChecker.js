import { promises as fs } from 'fs';
import path from 'path';
import { checkBackupPersistence } from './backupPersistence.js';

/**
 * PlatformHealthChecker — gathers platform health without throwing.
 *
 * Always returns a structured result. Individual check failures are surfaced
 * as check-level errors, not as HTTP errors. Callers must never assume this
 * throws; they should read the returned object.
 *
 * Injected dependencies keep this platform-agnostic:
 *  - driver: PlatformDriver — used for ESL connectivity and FS version
 *  - pathService: FreeSwitchPathService — resolves FS directory paths
 */
export class PlatformHealthChecker {

  #driver;
  #pathService;
  #versionStats;
  #io;

  /**
   * @param {object} driver
   * @param {object} pathService
   * @param {object} [deps]
   * @param {() => Promise<{ count: number, latest: string|null }>} [deps.versionStats]  DB version history
   * @param {object} [deps.io]  file helpers for the persistence check (tests inject fakes)
   */
  constructor(driver, pathService, deps = {}) {
    this.#driver       = driver;
    this.#pathService  = pathService;
    this.#versionStats = deps.versionStats ?? null;
    this.#io = deps.io ?? {
      readText:  (p) => fs.readFile(p, 'utf8'),
      exists:    async (p) => { try { await fs.access(p); return true; } catch { return false; } },
      writeText: (p, s) => fs.writeFile(p, s, 'utf8'),
      env:       process.env,
    };
  }

  /**
   * Run all health checks and return a structured summary.
   *
   * @returns {Promise<{
   *   status: 'healthy'|'degraded'|'unhealthy',
   *   checkedAt: string,
   *   checks: Array<{ name, status, detail?, error? }>,
   *   eslConnected: boolean,
   * }>}
   */
  async check() {
    const checks = await Promise.all([
      this.#checkEsl(),
      this.#checkConfigDir(),
      this.#checkVarsXml(),
      this.#checkScriptDir(),
      this.#checkRecordingDir(),
      this.#checkFileBackups(),
      this.#checkVersionHistory(),
    ]);

    const failed  = checks.filter(c => c.status === 'fail');
    const warned  = checks.filter(c => c.status === 'warn');
    const eslOk   = checks.find(c => c.name === 'esl_connection')?.status === 'ok';

    const status =
      failed.length > 0 ? 'unhealthy' :
      warned.length > 0 ? 'degraded'  :
      'healthy';

    return {
      status,
      checkedAt:    new Date().toISOString(),
      checks,
      eslConnected: eslOk,
    };
  }

  // ── Individual checks ─────────────────────────────────────────────────────────

  async #checkEsl() {
    try {
      const connected = await this.#driver.isConnected();
      return connected
        ? { name: 'esl_connection', status: 'ok',   detail: 'ESL connected' }
        : { name: 'esl_connection', status: 'fail',  detail: 'Engine not connected' };
    } catch (err) {
      return { name: 'esl_connection', status: 'fail', error: err.message };
    }
  }

  async #checkConfigDir() {
    return this.#checkDirReadable(
      'config_dir',
      this.#pathService.getConfigDir()
    );
  }

  async #checkVarsXml() {
    const filePath = path.posix.join(this.#pathService.getConfigDir(), 'vars.xml');
    try {
      await fs.access(filePath, fs.constants.R_OK | fs.constants.W_OK);
      return { name: 'vars_xml', status: 'ok', detail: filePath };
    } catch {
      return { name: 'vars_xml', status: 'fail', detail: `Not accessible: ${filePath}` };
    }
  }

  async #checkScriptDir() {
    return this.#checkDirReadable(
      'script_dir',
      this.#pathService.getScriptDir()
    );
  }

  async #checkRecordingDir() {
    return this.#checkDirWritable(
      'recording_dir',
      this.#pathService.getRecordingDir()
    );
  }

  /**
   * "Restorable file backups" (R1 T6, decision 7.3/7.5): exists + writable + REALLY persistent.
   * Writable alone is never reported as persistent.
   */
  async #checkFileBackups() {
    const baseDir = process.env.PLATFORM_DATA_DIR
      ? path.join(process.env.PLATFORM_DATA_DIR, 'config-backups')
      : path.join(process.cwd(), 'data', 'config-backups');
    const label = 'Restorable file backups';
    try {
      await fs.mkdir(baseDir, { recursive: true });
      await fs.access(baseDir, fs.constants.W_OK);
    } catch (err) {
      return { name: 'file_backups', label, status: 'warn', detail: `Backup directory not writable: ${baseDir}`, error: err.message };
    }
    try {
      const p = await checkBackupPersistence(baseDir, this.#io);
      return { name: 'file_backups', label, status: p.status, kind: p.kind, detail: p.detail };
    } catch (err) {
      return { name: 'file_backups', label, status: 'warn', kind: 'unknown', detail: 'Backup persistence could not be verified.', error: err.message };
    }
  }

  /** "Database version history" — shown separately from file backups (decision 7.5). */
  async #checkVersionHistory() {
    const label = 'Database version history';
    if (!this.#versionStats) return { name: 'db_version_history', label, status: 'warn', detail: 'Not checked.' };
    try {
      const { count, latest } = await this.#versionStats();
      return { name: 'db_version_history', label, status: 'ok', detail: `${count} version(s) stored${latest ? `, latest ${latest}` : ''}.` };
    } catch (err) {
      return { name: 'db_version_history', label, status: 'warn', detail: 'Version history could not be read.', error: err.message };
    }
  }

  async #checkDirReadable(name, dirPath) {
    try {
      await fs.access(dirPath, fs.constants.R_OK);
      return { name, status: 'ok', detail: dirPath };
    } catch {
      return { name, status: 'fail', detail: `Not readable: ${dirPath}` };
    }
  }

  async #checkDirWritable(name, dirPath) {
    try {
      await fs.access(dirPath, fs.constants.W_OK);
      return { name, status: 'ok', detail: dirPath };
    } catch {
      return { name, status: 'warn', detail: `Not writable: ${dirPath}` };
    }
  }
}
