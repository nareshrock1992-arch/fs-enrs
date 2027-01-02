/**
 * Deployment Engine
 *
 * Orchestrates the complete IVR deployment pipeline:
 *
 *   Validate graph
 *     → Validate audio on disk
 *     → (locked, 0c) check FreeSWITCH has FS_INTERNAL_KEY
 *     → Write ivr_executor.lua to FS_SCRIPT_DIR   (managed writer: marker, backup, 0640 + FS group)
 *     → Generate + write enrs_ivr.xml to FS_DIALPLAN_DIR (managed writer: marker, backup)
 *     → reloadxml via ESL (strict "+OK [Success]"; broken → previous files put back)
 *     → Verify the extensions loaded
 *     → Record deployment in ivr_flow_deployments (+ fs_managed_files, audit_logs)
 *
 * Called from deploymentController.deployFlow().
 */

import { promises as fs } from 'fs';
import path from 'path';
import { fsPathService } from './freeSwitchPathService.js';
import { generateIvrExecutorLua } from '../utils/luaGenerator.js';
import { generateDialplanXml }    from '../utils/xmlGenerator.js';
import { eslCommand, verifyExtensionLoaded } from './eslService.js';
import { validateGraph }           from '../utils/ivrGraphValidator.js';
import { query }                   from '../db/pool.js';
import { config }                  from '../config/index.js';
import { RELOADXML_OK }            from './gatewayRuntime.js';
import { writeAudit, getActiveServer } from './fsServerService.js';
import { logger }                  from '../infrastructure/logger.js';
import { withFsWriterLock, fenceMutation, LockLostError } from './fsWriterLock.js';
import { readBounded, ownXmlProblem, withPrevious } from './managedFileWriter.js';
import {
  IVR_KIND, writeIvrFile, restoreIvrFile, pruneIvrBackups, executorReadsKeyFromEnv, internalKeyInFreeSwitch,
  keyMissingError, keyNotConfirmedError, withIvrDeployLock, recordIvrFileState, assertIvrFileReplaceable,
  assertRecordablePath,
} from './ivrFiles.js';

// ── Deployment mutex ──────────────────────────────────────────────────────────
//
// Serialises the COMPLETE write+reloadxml critical section so no two
// deployments can interleave:  write XML → rename → chmod → reloadxml.
//
// Promise-chain mutex — no external library, works in a single-process fork
// (ecosystem.config.cjs: instances=1, exec_mode='fork').
//
// withDeployLock(async () => { ... }) — runs fn() after all previously
// queued holders have finished. fn()'s rejection propagates to the caller
// but does NOT permanently poison the queue: _deployLock is reset via
// run.catch(() => {}) so the next waiter always gets a chance to run.

let _deployLock = Promise.resolve();
function withDeployLock(fn) {
  const run = _deployLock.then(fn);
  _deployLock = run.catch(() => {});
  return run;
}

// ── Step helper ───────────────────────────────────────────────────────────────

function makeReport() {
  return {
    status:   'success',
    steps:    [],
    errors:   [],
    warnings: [],
    files:    {},
  };
}

async function runStep(report, name, fn) {
  const step = { name, status: 'running', started_at: new Date().toISOString() };
  report.steps.push(step);
  try {
    const result = await fn();
    step.status = 'ok';
    step.finished_at = new Date().toISOString();
    return result;
  } catch (err) {
    step.status  = 'failed';
    step.error   = err.message;
    step.finished_at = new Date().toISOString();
    throw err;
  }
}

// ── Audio validation ──────────────────────────────────────────────────────────

// Exported for unit testing (R3). Internal callers use it unchanged.
export async function validateAudioFiles(graph) {
  const issues = [];
  const nodes  = graph.nodes || {};

  for (const [nodeId, node] of Object.entries(nodes)) {
    if (!node) continue;
    const uris = [];

    if (node.audio_url)        uris.push({ field: 'audio_url',        uri: node.audio_url });
    if (node.play_audio_url)   uris.push({ field: 'play_audio_url',   uri: node.play_audio_url });
    if (node.prompt_audio_url) uris.push({ field: 'prompt_audio_url', uri: node.prompt_audio_url });
    // R3 — configurable Gather retry-prompt slots (present only on new-mode
    // gather nodes). Reuses the same /media/ existence check as above; only
    // fields actually present in the graph are inspected.
    if (node.no_input_audio_url)              uris.push({ field: 'no_input_audio_url',              uri: node.no_input_audio_url });
    if (node.invalid_length_audio_url)        uris.push({ field: 'invalid_length_audio_url',        uri: node.invalid_length_audio_url });
    if (node.invalid_option_audio_url)        uris.push({ field: 'invalid_option_audio_url',        uri: node.invalid_option_audio_url });
    if (node.max_attempts_exceeded_audio_url) uris.push({ field: 'max_attempts_exceeded_audio_url', uri: node.max_attempts_exceeded_audio_url });

    for (const { field, uri } of uris) {
      if (!uri.startsWith('/media/')) continue;
      const fsPath = fsPathService.resolveMediaPath(uri);
      try {
        await fs.access(fsPath, fs.constants.F_OK);
      } catch {
        issues.push({
          node:     nodeId,
          field,
          uri,
          fs_path:  fsPath,
          message:  `Audio file not found on disk: ${fsPath}`,
        });
      }
    }
  }

  return issues;
}

// ── Ensure FS directories exist ───────────────────────────────────────────────

async function ensureDirs() {
  const { dir: dialplanTargetDir } = await fsPathService.detectDialplanTargetDir();
  const dirs = [
    fsPathService.getScriptDir(),
    fsPathService.getDialplanDir(),
    dialplanTargetDir,
    fsPathService.getEnrsSoundDir(),
    fsPathService.getIvrRecordingDir(),
  ];
  for (const dir of dirs) {
    await fs.mkdir(dir, { recursive: true }).catch(err => {
      if (err.code !== 'EEXIST') throw err;
    });
  }
}

// ── IVR files (0c: through the shared managed-file writer, ivrFiles.js) ───────────────────────────────

function generateExecutor() {
  // The internal API key is not passed any more: the script reads it from FreeSWITCH's environment (C-D2).
  return generateIvrExecutorLua({
    apiBase:   config.freeswitch?.apiUrl || `http://127.0.0.1:${config.port}`,
    ttsEngine: process.env.FS_TTS_ENGINE || 'flite|kal',
    piperUrl:  process.env.PIPER_LUA_URL || '',
  });
}

// ivr_executor.lua: 0640 with the FreeSWITCH group (FS_GID; failing that refuses the deploy), marker, backup.
async function deployLuaExecutor() {
  return writeIvrFile(IVR_KIND.executor, fsPathService.getExecutorLuaFile(), generateExecutor());
}

// ── Deploy dialplan XML ───────────────────────────────────────────────────────

async function loadTestModeConfig() {
  const { rows } = await query(
    `SELECT key, value FROM system_settings WHERE key IN ('test_mode_enabled', 'test_mode_caller_id')`
  );
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const enabled = map.test_mode_enabled === 'true';

  let testFlowUuids = new Set();
  if (enabled) {
    const { rows: testFlows } = await query(
      `SELECT flow_uuid FROM ivr_flows WHERE is_test_flow = true AND deleted_at IS NULL`
    );
    testFlowUuids = new Set(testFlows.map(f => f.flow_uuid));
  }

  return { enabled, callerId: map.test_mode_caller_id || '', testFlowUuids };
}

async function deployDialplanXml() {
  // Gather ALL published flows that have bound numbers
  const { rows: bindings } = await query(
    `SELECT en.number,
            f.flow_uuid,
            f.name  AS flow_name,
            v.version_number
     FROM emergency_numbers en
     JOIN ivr_flows        f  ON f.id = en.ivr_flow_id
                             AND f.tenant_id IS NOT DISTINCT FROM en.tenant_id   -- F-3: only the number's own tenant's service
     JOIN ivr_flow_versions v  ON v.ivr_flow_id = f.id
       AND v.version_number = (
         SELECT MAX(v2.version_number) FROM ivr_flow_versions v2
         WHERE v2.ivr_flow_id = f.id
       )
     WHERE en.deleted_at IS NULL
       AND en.is_active = true
       AND en.ivr_flow_id IS NOT NULL
     ORDER BY en.number`
  );

  const { dir: dialplanTargetDir, nested } = await fsPathService.detectDialplanTargetDir();
  const testMode  = await loadTestModeConfig();
  const xmlContent = generateDialplanXml(bindings, { nested, testMode });
  const xmlPath    = path.posix.join(dialplanTargetDir, 'enrs_ivr.xml');

  // Private temp file in the same folder → mode → rename (atomic on POSIX; readers never see a partial
  // file), marker, backup of the previous file. Called inside the deploy locks — never take them here.
  const skippedCrossTenant = await crossTenantIvrBindings();   // before the write: never fails after the file changed
  const result = await writeIvrFile(IVR_KIND.dialplan, xmlPath, xmlContent);
  // PR-E: a spread drops the hidden `previous` / `generation`; the restore needs the generation (same lock session only).
  return withPrevious({ ...result, xmlPath, bindingCount: bindings.length, skippedCrossTenant }, result.previous, result.generation);
}

// F-3: numbers whose IVR belongs to another tenant get no dialplan entry. List them (ids only) so the deploy reports
// it and the log has a trace; the data itself is not changed here.
async function crossTenantIvrBindings() {
  let rows;
  try {
    ({ rows } = await query(
    `SELECT en.id AS number_id, en.tenant_id AS number_tenant, f.id AS flow_id, f.tenant_id AS flow_tenant
       FROM emergency_numbers en
       JOIN ivr_flows f ON f.id = en.ivr_flow_id
      WHERE en.deleted_at IS NULL AND en.is_active = true
        AND f.tenant_id IS DISTINCT FROM en.tenant_id
      ORDER BY en.id`
    ));
  } catch (err) {
    // report-only (runs before the write): a failing check must not fail the deploy
    logger.error({ module: 'deploymentEngine', err: err.code || err.message }, 'Cross-tenant IVR link check failed');
    return [];
  }
  for (const r of rows) {
    logger.warn({ module: 'deploymentEngine', ...r }, 'Number skipped: its IVR belongs to another tenant (F-3)');
  }
  return rows.map((r) => ({ numberTenant: r.number_tenant, flowTenant: r.flow_tenant }));
}

// reloadxml with the strict check the gateway deploy uses: FreeSWITCH answers "+OK [Success]" only when the
// whole configuration parsed; broken XML gives "+OK [error near line …]" (C4/C6).
async function reloadStrict() {
  let res;
  fenceMutation();                       // PR-E: only while holding the writer lock (throws outside the try)
  try {
    res = await eslCommand('reloadxml');
  } catch (err) {
    return { state: 'unreachable', message: err.message };
  }
  if (RELOADXML_OK.test(String(res ?? ''))) return { state: 'ok' };
  return { state: 'broken', answer: String(res ?? '').trim().slice(0, 300) };
}

// PR-E §5.6 "whose file is bad": after FreeSWITCH refused a reload, are FS-ENRS's own just-written XML files still
// well-formed? Returns the first problem, or null when they are (then another file on the server is the cause).
async function ownXmlFilesProblem(written) {
  for (const w of written) {
    if (w.kind !== IVR_KIND.dialplan) continue;              // ivr_executor.lua is not part of the XML configuration
    const seen = {};
    const r = await readBounded(w.filePath, seen);
    const problem = r === 'read' ? ownXmlProblem(seen.text) : `cannot be read back (${r})`;
    if (problem) return `${path.posix.basename(w.filePath)}: ${problem}`;
  }
  return null;
}
// An object so tests can make FS-ENRS's own file the bad one (the restore branch).
export const reloadCheck = { ownFilesProblem: ownXmlFilesProblem };

const FILE_STATE = {
  success: 'deployed', written_not_loaded: 'written_not_loaded', refused: 'refused',
  failed_restored: 'restored', failed: 'failed', recovery_required: 'failed',
};

// PR-E owner decision: restore outcomes that are not "put back". A lost lock stops the rollback at once.
const LOCK_LOST_REASONS = new Set(['lock_lost', 'FS_WRITER_LOCK_LOST']);

/**
 * PR-E owner decision: after a failed write or a broken reload FS-ENRS ALWAYS puts its own previous IVR files back —
 * also when its new files are valid — because FreeSWITCH keeps running the old dialplan but reads ivr_executor.lua from
 * disk on every call (a new script next to the old dialplan would change live calls). Only FS-ENRS's own files of THIS
 * lock session (allowlist + marker + generation, restoreIvrFile), newest write first, each rename fenced, then one fenced
 * restore reload. The lock lost on the way (FS-CC took over, the child died, the maximum hold) → stop at once: no further
 * restore, no restore reload, outcome recovery_required naming each file. FreeSWITCH's original answer is kept
 * (res.reloadError) and the rollback is reported on its own (res.rollback), next to the deploy failure.
 */
async function rollBack(res, written, err, reload, run, warn) {
  res.reloadError = err.reloadBroken ? (reload?.answer || 'no answer') : null;
  // "Whose file is bad" — for the message only (it no longer decides whether to restore).
  const ownProblem = err.reloadBroken ? await reloadCheck.ownFilesProblem(written) : null;
  res.reloadFault = err.reloadBroken ? (ownProblem ? 'own_file' : 'other_file') : null;
  if (err.reloadBroken) {
    logger.error({ module: 'deploymentEngine', reload: res.reloadError, own_file_problem: ownProblem },
      'IVR deploy: FreeSWITCH refused the reload; FS-ENRS puts its previous IVR files back');
  }
  const rollback = { restored: [], reload: null, complete: false, recovery_required: false };
  res.rollback = rollback;
  let lost = false;
  let stopped = false;                                         // an unexpected error: nothing more is tried
  await run('restore_previous_files', async () => {
    for (const w of [...written].reverse()) {
      const file = path.posix.basename(w.filePath);
      if (lost || stopped) {
        rollback.restored.push({ file, restored: false, reason: lost ? 'not_attempted_lock_lost' : 'not_attempted' });
        continue;
      }
      let r;
      try {
        r = await restoreIvrFile(w);
      } catch (e) {
        // Review fix R1: an unexpected error is recorded (never swallowed into "complete") and ends the rollback.
        if (e instanceof LockLostError) { lost = true; r = { restored: false, reason: 'lock_lost' }; }
        else {
          stopped = true;
          r = { restored: false, reason: 'error', error: String(e.code || e.message).slice(0, 120) };
          logger.error({ module: 'deploymentEngine', file, err: e.code || e.message }, 'IVR deploy: restoring a previous file failed');
        }
      }
      rollback.restored.push({ file, ...r });
      if (!r.restored && LOCK_LOST_REASONS.has(r.reason)) lost = true;
    }
    // Review fix R2: the restore reload only for a complete set. After a partial restore FreeSWITCH is not asked to
    // load a set known to be inconsistent; it keeps its in-memory configuration until the operator has checked.
    const allBack = written.length > 0 && rollback.restored.length === written.length && rollback.restored.every((r) => r.restored);
    if (!lost && allBack && err.reloadBroken) {
      try {
        rollback.reload = (await reloadStrict()).state;        // fenced: never by a displaced owner
      } catch (e) {
        if (!(e instanceof LockLostError)) { rollback.reload = 'error'; throw e; }
        lost = true;
      }
    }
    if (lost || !allBack) throw new Error('Not every previous IVR file could be put back.');
  }).catch((e) => {
    if (e?.message !== 'Not every previous IVR file could be put back.') {
      logger.error({ module: 'deploymentEngine', err: e?.code || e?.message }, 'IVR deploy: the rollback stopped on an error');
    }
  });
  // Every written file has an entry (review fix R1): one that was never reached is "not_attempted".
  for (const w of written) {
    const file = path.posix.basename(w.filePath);
    if (!rollback.restored.some((r) => r.file === file)) rollback.restored.push({ file, restored: false, reason: 'not_attempted' });
  }
  res.restored = rollback.restored;
  res.restoreReload = rollback.reload;
  const notBack = rollback.restored.filter((r) => !r.restored).map((r) => r.file);
  const back = rollback.restored.filter((r) => r.restored).map((r) => r.file);
  const fault = res.reloadFault === 'other_file'
    ? ' FS-ENRS\'s own new IVR files were valid, so the fault is probably in a file FS-ENRS does not manage.' : '';
  if (lost) {
    rollback.recovery_required = true;
    res.outcome = 'recovery_required';
    res.code = 'IVR_RECOVERY_REQUIRED';
    rollback.message = 'FS-ENRS lost the FreeSWITCH writer lock while putting its previous IVR files back, so it stopped ' +
      `(another program is changing FreeSWITCH now). Put back: ${back.join(', ') || 'none'}. Not put back: ${notBack.join(', ')}. ` +
      'Recovery required: ask the server operator to check these files on the FreeSWITCH server, then deploy again.';
    logger.error({ module: 'deploymentEngine', restored: rollback.restored, reload: res.reloadError },
      'IVR deploy: writer lock lost during the rollback; recovery required');
  } else if (!notBack.length && rollback.reload !== 'error') {
    rollback.complete = true;
    res.outcome = 'failed_restored';
    rollback.message = 'FS-ENRS put the previous IVR files back; IVR calls keep using them.';
    if (rollback.reload && rollback.reload !== 'ok') {
      warn('FreeSWITCH did not load the restored files either; it keeps running its previous configuration, so calls are not affected. Ask the server operator to check FreeSWITCH.');
    }
  } else {
    // Review fix R2 (owner condition 3): a partial restore is never a plain failure — the file set is inconsistent.
    rollback.recovery_required = true;
    res.outcome = 'recovery_required';
    res.code = 'IVR_RECOVERY_REQUIRED';
    const why = rollback.restored.filter((r) => !r.restored).map((r) => `${r.file} (${r.reason})`).join(', ');
    rollback.message = `FS-ENRS could not put the previous ${notBack.join(', ') || 'IVR files'} back. Put back: ${back.join(', ') || 'none'}. ` +
      `Not put back: ${why || 'the restore reload failed'}. Recovery required: FS-ENRS did not reload FreeSWITCH, which keeps running ` +
      'its previous configuration, but ivr_executor.lua is read on every call. ' +
      `Ask the server operator to check ${notBack.join(', ') || 'the IVR files'} on the FreeSWITCH server now, then deploy again.`;
    logger.error({ module: 'deploymentEngine', restored: rollback.restored, reload: res.reloadError },
      'IVR deploy: the previous IVR files were put back only in part; recovery required');
  }
  // The deploy failure (with FreeSWITCH's own answer) and the rollback result, each said in full.
  res.error = `${res.error}${fault} ${rollback.message}`;
}

/**
 * The locked part of every IVR deploy: (key check →) ivr_executor.lua → enrs_ivr.xml → reloadxml, with the
 * previous files put back when a write fails or FreeSWITCH refuses the new dialplan. Serialised in this
 * process (withDeployLock) and across processes (database advisory lock, withIvrDeployLock). The outcome is
 * recorded in fs_managed_files and audit_logs inside the same transaction, each behind its own savepoint: once
 * files are on the server, a failure to record them is logged and reported as a warning, never as a failed
 * deploy (the outcome stays what happened to the files). fs_managed_files tracks the state of each FILE;
 * ivr_flow_deployments (deployFlow) tracks the result of each DEPLOY, including the extension check after it.
 *
 * outcome: success | written_not_loaded (FreeSWITCH did not answer the reload: files are on disk, not loaded)
 *        | refused (nothing changed) | failed_restored (previous files back) | failed
 *        | recovery_required (the writer lock was lost during the rollback: the operator must check the files).
 */
async function deployIvrFiles({ withExecutor, userId, scope, tenantId = null, run, warn }) {
  return withDeployLock(() => withIvrDeployLock(async (tq) => {
    const written = [];
    const res = { outcome: 'success', files: {}, restored: [], error: null, code: null, bindingCount: 0, eslMessage: null };
    let reload = null;
    let targets = [];
    // PR-E: the shared FreeSWITCH writer lock, taken last (after the process and database locks) and let go first;
    // a refusal (FS-CC is writing, no flock, unsafe folder) throws before anything is written, like IVR_DEPLOY_BUSY.
    await withFsWriterLock('IVR deploy', async () => {
      try {
        // Inside the try: a failed path lookup is recorded (audit) like any other failure, nothing written.
        targets = [
          ...(withExecutor ? [{ kind: IVR_KIND.executor, filePath: fsPathService.getExecutorLuaFile() }] : []),
          { kind: IVR_KIND.dialplan, filePath: await fsPathService.getIvrDialplanFile() },
        ];
        // The paths must be ones fs_managed_files accepts (migration 056 rules) — checked before anything is
        // written, so recording the result afterwards cannot fail on them.
        for (const t of targets) assertRecordablePath(t.filePath);
        if (withExecutor) {
          await run('check_internal_key', async () => {
            const key = await internalKeyInFreeSwitch();
            res.internalKey = key.state;
            if (key.state === 'present') return;
            if (key.state === 'missing') throw keyMissingError();
            if (key.state === 'unreachable' && await executorReadsKeyFromEnv(fsPathService.getExecutorLuaFile())) {
              warn('FreeSWITCH did not answer the connection-key check. The IVR script on the server already reads the key from FreeSWITCH, so the deploy goes on.');
              return;
            }
            throw keyNotConfirmedError(key.state);
          });
          // Both files are checked before either is written: a file FS-ENRS may not replace refuses the deploy
          // with nothing changed (the writer checks each one again when it writes).
          await run('check_ivr_files', async () => {
            await assertIvrFileReplaceable(IVR_KIND.executor, fsPathService.getExecutorLuaFile());
            await assertIvrFileReplaceable(IVR_KIND.dialplan, await fsPathService.getIvrDialplanFile());
          });
          const lua = await run('deploy_lua_executor', deployLuaExecutor);
          written.push(lua);
          res.files.lua = lua.filePath;
          if (lua.legacy) warn('FS-ENRS took over the existing IVR script (written by an earlier FS-ENRS version) and kept a copy next to it.');
        }
        const xml = await run('deploy_dialplan_xml', deployDialplanXml);
        written.push(xml);
        res.files.xml = xml.filePath;
        res.bindingCount = xml.bindingCount;
        // Only a count, and only of the deploying tenant's OWN numbers (telling a tenant that another tenant's number
        // points at its flow would reveal that tenant's data). Ids are in the server log. Super Admin ("all" scope, no
        // tenant) sees every one.
        const mine = (xml.skippedCrossTenant || []).filter((r) => tenantId == null
          || Number(r.numberTenant) === Number(tenantId));
        if (mine.length) {
          warn(`${mine.length} number(s) were left out of the phone system file because the number and its IVR belong to different tenants.`);
        }
        if (xml.legacy) warn('FS-ENRS took over the existing IVR dialplan file (written by an earlier FS-ENRS version) and kept a copy next to it.');

        await run('reloadxml', async () => {
          reload = await reloadStrict();
          if (reload.state === 'unreachable') {
            // The raw answer goes to the log and the audit details only; the caller says it once in plain words.
            res.eslMessage = reload.message;
            logger.warn({ module: 'deploymentEngine', reload: reload.message }, 'IVR files written, not loaded: FreeSWITCH did not answer the reload');
            return;
          }
          if (reload.state === 'broken') {
            throw Object.assign(new Error(`FreeSWITCH refused the new IVR dialplan (${reload.answer || 'no answer'}).`), { reloadBroken: true });
          }
        });
        res.outcome = reload.state === 'ok' ? 'success' : 'written_not_loaded';
      } catch (err) {
        res.error = err.message;
        res.code = err.httpBody?.code ?? (err.reloadBroken ? 'RELOAD_FAILED' : null);
        if (written.length === 0) {
          res.outcome = err.status === 409 ? 'refused' : 'failed';
        } else {
          await rollBack(res, written, err, reload, run, warn);
        }
      }
    });

    const kept = res.outcome === 'success' || res.outcome === 'written_not_loaded';
    // Each record in its own savepoint: a failure is logged and becomes a warning (see above).
    const recorded = async (what, fn) => {
      await tq('SAVEPOINT ivr_record');
      try {
        await fn();
        await tq('RELEASE SAVEPOINT ivr_record');
      } catch (err) {
        await tq('ROLLBACK TO SAVEPOINT ivr_record');
        logger.error({ module: 'deploymentEngine', what, err: err.code || err.message }, 'Could not record the IVR deploy');
        warn(`FS-ENRS could not save the ${what} of this deploy. The result shown here is what happened to the files on the server.`);
      }
    };
    await recorded('file state', async () => {
      const server = await getActiveServer(tq);
      for (const t of targets) {
        const w = written.find(x => x.kind === t.kind);
        await recordIvrFileState(tq, {
          kind: t.kind, filePath: t.filePath, state: FILE_STATE[res.outcome], message: res.error, serverId: server?.id ?? null,
          checksum: w?.checksum ?? null, backup: w?.backup ?? null, userId, wrote: Boolean(kept && w),
        });
      }
    });
    if (kept) for (const w of written) await pruneIvrBackups(w.filePath).catch(() => {});
    await recorded('audit entry', () => writeAudit(tq, userId, `ivr.deploy.${res.outcome}`, 'ivr_files', scope, {
      outcome: res.outcome,
      code: res.code,
      message: res.error,
      reload: reload?.state ?? null,
      reload_message: res.eslMessage ?? null,
      internal_key: res.internalKey ?? null,
      files: written.map(w => ({
        file: path.posix.basename(w.filePath), kind: w.kind, checksum: w.checksum, changed: w.changed,
        legacy_taken_over: w.legacy, backup: w.backup ? path.posix.basename(w.backup) : null,
      })),
      restored: res.restored,
      restore_reload: res.restoreReload ?? null,
      reload_error: res.reloadError ?? null,               // FreeSWITCH's original answer, kept after a rollback
      reload_fault: res.reloadFault ?? null,
      rollback: res.rollback ?? null,
    }, tenantId));
    return res;
  }));
}

/** Audit for a deploy that never reached the locked part (busy, or an unexpected error). Best effort. */
async function auditUnlocked(userId, scope, err, tenantId = null) {
  await writeAudit(query, userId, `ivr.deploy.${err.status === 409 ? 'refused' : 'failed'}`, 'ivr_files', scope,
    { outcome: err.status === 409 ? 'refused' : 'failed', code: err.httpBody?.code ?? null, message: err.message },
    tenantId).catch(() => {});
}

// ── Main deploy function ──────────────────────────────────────────────────────

export async function deployFlow(flowUuid, { deployedBy, tenantId }) {
  // Tenant context is mandatory — a NULL tenantId would bypass ownership checks.
  if (!tenantId) {
    throw Object.assign(
      new Error('Tenant context required to deploy. Your account has no tenant assigned.'),
      { status: 403 }
    );
  }

  const report = makeReport();
  let versionNumber = null;
  let luaPath       = null;
  let xmlPath       = null;

  try {
    // 1. Fetch the most recently published version — scoped to the authenticated tenant.
    const flow = await runStep(report, 'fetch_published_version', async () => {
      const { rows } = await query(
        `SELECT f.id, f.name, f.flow_uuid,
                v.version_number, v.graph AS published_graph
         FROM ivr_flows f
         JOIN ivr_flow_versions v ON v.ivr_flow_id = f.id
         WHERE f.flow_uuid = $1
           AND f.tenant_id = $2
         ORDER BY v.version_number DESC
         LIMIT 1`,
        [flowUuid, tenantId]
      );
      if (!rows[0]) throw new Error(`No published version found for flow ${flowUuid}`);
      return rows[0];
    });

    versionNumber = flow.version_number;

    // 2. Validate graph
    await runStep(report, 'validate_graph', async () => {
      const graph = typeof flow.published_graph === 'string'
        ? JSON.parse(flow.published_graph)
        : flow.published_graph;
      // The version was published already: rules added after it was published are
      // reported as warnings, not a refusal (validateGraph alreadyPublished).
      const result = await validateGraph(graph, tenantId, { alreadyPublished: true });
      if (!result.valid) {
        throw new Error('Graph validation failed: ' + result.errors.join('; '));
      }
      if (result.warnings?.length) report.warnings.push(...result.warnings);
    });

    // 3. Check audio files (warnings only — don't block deploy)
    await runStep(report, 'validate_audio_files', async () => {
      const graph = typeof flow.published_graph === 'string'
        ? JSON.parse(flow.published_graph)
        : flow.published_graph;
      const audioIssues = await validateAudioFiles(graph);
      if (audioIssues.length > 0) {
        for (const issue of audioIssues) {
          report.warnings.push(`Node ${issue.node}.${issue.field}: ${issue.message}`);
        }
        report.files.audio_issues = audioIssues;
      }
    });

    // 4. Ensure FS directories exist and are writable
    await runStep(report, 'ensure_directories', ensureDirs);

    // 5–7. Key check, ivr_executor.lua, enrs_ivr.xml, reloadxml — one locked section (0c).
    let ivr;
    try {
      ivr = await deployIvrFiles({
        withExecutor: true, userId: deployedBy, scope: flowUuid, tenantId,
        run: (name, fn) => runStep(report, name, fn),
        warn: (w) => report.warnings.push(w),
      });
    } catch (err) {
      await auditUnlocked(deployedBy, flowUuid, err, tenantId);
      report.outcome = err.status === 409 ? 'refused' : 'failed';
      report.code = err.httpBody?.code ?? null;
      throw err;
    }
    luaPath = ivr.files.lua ?? null;
    xmlPath = ivr.files.xml ?? null;
    if (luaPath) report.files.lua = luaPath;
    if (xmlPath) {
      report.files.xml = xmlPath;
      report.files.bound_numbers = ivr.bindingCount;
    }
    report.outcome = ivr.outcome;
    report.code = ivr.code;
    if (ivr.restored.length) report.restored = ivr.restored;
    if (ivr.rollback) report.rollback = ivr.rollback;             // PR-E: the rollback result, on its own
    if (ivr.reloadError) report.reload_error = ivr.reloadError;   // and FreeSWITCH's original answer
    if (ivr.reloadFault) report.reload_fault = ivr.reloadFault;   // own_file | other_file (wording only)
    if (ivr.outcome !== 'success' && ivr.outcome !== 'written_not_loaded') throw new Error(ivr.error);
    const eslConnected = ivr.outcome === 'success';

    // 8. Verify the deploy actually loaded — do NOT trust reloadxml's "+OK".
    //    A file written to the wrong directory (e.g. a sibling <context>
    //    node that default.xml's nested include never merges in) makes
    //    reloadxml report success while the extension is silently dead.
    if (eslConnected) {
      // A failed check is the deploy's result (ivr_flow_deployments 'failed'); the files themselves stay as
      // written and loaded (fs_managed_files 'deployed'), so it gets its own audit entry.
      await runStep(report, 'verify_extension_loaded', async () => {
        const { rows: boundNumbers } = await query(
          `SELECT number FROM emergency_numbers
           WHERE ivr_flow_id = $1 AND deleted_at IS NULL AND is_active = true
             AND tenant_id IS NOT DISTINCT FROM $2   -- F-3: only the number's own tenant's service`,
          [flow.id, tenantId]
        );

        if (boundNumbers.length === 0) {
          report.warnings.push('No numbers are bound to this flow yet — nothing to verify. Bind a number, then Deploy again to confirm it loads.');
          return;
        }

        const unloaded = [];
        for (const { number } of boundNumbers) {
          const extensionName = `enrs_ivr_${number}`;
          const { loaded } = await verifyExtensionLoaded(extensionName);
          if (!loaded) unloaded.push(extensionName);
        }

        if (unloaded.length > 0) {
          const message =
            `Deployed files were written but SIPCommunication did not load the extension${unloaded.length > 1 ? 's' : ''} ` +
            `(${unloaded.join(', ')}). Ask a platform administrator to open Deployment → Diagnostics.`;
          await writeAudit(query, deployedBy, 'ivr.deploy.verify_failed', 'ivr_files', flowUuid,
            { outcome: 'verify_failed', message, not_loaded: unloaded }, tenantId).catch(() => {});
          throw new Error(message);
        }
      });
    } else {
      // C-D4: written, not loaded — the files are on disk, FreeSWITCH has not loaded the dialplan yet. Said once.
      report.status = 'written_not_loaded';
      report.warnings.push(
        'Files written, not loaded: FreeSWITCH did not answer the reload. ' +
        'The new IVR script is live now; the new dialplan loads at the next FreeSWITCH reload or restart — deploy again when FreeSWITCH is connected. ' +
        'The extension check was skipped.');
    }

    // 9. Update deployment cache on ivr_flows + insert history row
    //    ivr_flow_deployments.status keeps its values: written, not loaded is stored as 'partial'.
    const dbStatus = report.status === 'success' ? 'success' : 'partial';
    await runStep(report, 'record_deployment', async () => {
      await query(
        `UPDATE ivr_flows
         SET last_deployed_at      = now(),
             last_deployment_status = $3,
             last_deployed_version  = $2,
             updated_at             = now()
         WHERE flow_uuid = $1`,
        [flowUuid, versionNumber, dbStatus]
      );
      await query(
        `INSERT INTO ivr_flow_deployments
           (flow_uuid, deployed_by, status, version_number, lua_path, xml_path, report)
         VALUES ($1, $2, $7, $3, $4, $5, $6)`,
        [flowUuid, deployedBy || null, versionNumber, luaPath, xmlPath, JSON.stringify(report), dbStatus]
      );
    });

  } catch (err) {
    report.status = 'failed';
    if (!report.outcome || report.outcome === 'success' || report.outcome === 'written_not_loaded') report.outcome = 'failed';
    report.errors.push(err.message);

    // Best-effort: record the failed deployment
    try {
      await query(
        `UPDATE ivr_flows
         SET last_deployed_at      = now(),
             last_deployment_status = 'failed',
             updated_at             = now()
         WHERE flow_uuid = $1`,
        [flowUuid]
      );
      await query(
        `INSERT INTO ivr_flow_deployments
           (flow_uuid, deployed_by, status, version_number, lua_path, xml_path,
            error_message, report)
         VALUES ($1, $2, 'failed', $3, $4, $5, $6, $7)`,
        [flowUuid, deployedBy || null, versionNumber,
         luaPath, xmlPath, err.message, JSON.stringify(report)]
      );
    } catch { /* ignore recording failure */ }
  }

  return report;
}

// ── Re-deploy all flows (called after bind/unbind) ────────────────────────────

export async function redeployAll({ userId = null } = {}) {
  const { rows: flows } = await query(
    `SELECT DISTINCT f.flow_uuid, f.name,
            v.version_number
     FROM ivr_flows f
     JOIN ivr_flow_versions v ON v.ivr_flow_id = f.id
       AND v.version_number = (
         SELECT MAX(v2.version_number) FROM ivr_flow_versions v2
         WHERE v2.ivr_flow_id = f.id
       )
     JOIN emergency_numbers en ON en.ivr_flow_id = f.id
                              AND en.tenant_id IS NOT DISTINCT FROM f.tenant_id   -- F-3: only the number's own tenant's service
     WHERE en.deleted_at IS NULL AND en.is_active = true`
  );

  if (flows.length === 0) return { message: 'No bound flows to deploy' };

  // Only the dialplan XML + reloadxml (the Lua executor is the same for all flows), in the same locks as
  // deployFlow, with the same strict reload check and restore (C6).
  const warnings = [];
  let ivr;
  try {
    ivr = await deployIvrFiles({
      withExecutor: false, userId, scope: 'all',
      run: (_name, fn) => fn(),
      warn: (w) => warnings.push(w),
    });
  } catch (err) {
    await auditUnlocked(userId, 'all', err);
    return { status: 'failed', outcome: err.status === 409 ? 'refused' : 'failed', code: err.httpBody?.code ?? null,
      error: err.message, flow_count: flows.length, esl_reloaded: false };
  }
  if (ivr.outcome === 'written_not_loaded') {
    console.warn('[deploymentEngine] redeployAll: reloadxml failed (non-fatal) —', ivr.eslMessage);
  }

  return {
    status:        ivr.outcome === 'success' ? 'success' : ivr.outcome === 'written_not_loaded' ? 'written_not_loaded' : 'failed',
    outcome:       ivr.outcome,
    xml_path:      ivr.files.xml,
    binding_count: ivr.bindingCount,
    flow_count:    flows.length,
    esl_reloaded:  ivr.outcome === 'success',
    ...(ivr.eslMessage && { esl_warning: ivr.eslMessage }),
    ...(ivr.error && { error: ivr.error, code: ivr.code }),
    ...(ivr.restored.length && { restored: ivr.restored }),
    ...(ivr.rollback && { rollback: ivr.rollback }),
    ...(ivr.reloadError && { reload_error: ivr.reloadError }),
    ...(ivr.reloadFault && { reload_fault: ivr.reloadFault }),
    ...(warnings.length && { warnings }),
  };
}

// ── Deployment history ────────────────────────────────────────────────────────

export async function getDeploymentHistory(flowUuid, limit = 10) {
  const { rows } = await query(
    `SELECT d.id, d.deployed_at, d.status, d.version_number,
            d.lua_path, d.xml_path, d.error_message,
            u.email AS deployed_by_email
     FROM ivr_flow_deployments d
     LEFT JOIN users u ON u.id = d.deployed_by
     WHERE d.flow_uuid = $1
     ORDER BY d.deployed_at DESC
     LIMIT $2`,
    [flowUuid, limit]
  );
  return rows;
}

// ── Generate preview (no file write) ─────────────────────────────────────────

export async function previewDeployment(flowUuid, tenantId) {
  if (!tenantId) return null;
  const { rows: [flow] } = await query(
    `SELECT f.name, f.flow_uuid, v.version_number, v.graph AS published_graph
     FROM ivr_flows f
     JOIN ivr_flow_versions v ON v.ivr_flow_id = f.id
     WHERE f.flow_uuid = $1
       AND f.tenant_id = $2
     ORDER BY v.version_number DESC LIMIT 1`,
    [flowUuid, tenantId]
  );
  if (!flow) return null;

  const graph  = typeof flow.published_graph === 'string'
    ? JSON.parse(flow.published_graph)
    : flow.published_graph;

  const audioIssues = await validateAudioFiles(graph);

  const { rows: bindings } = await query(
    `SELECT en.number FROM emergency_numbers en
     JOIN ivr_flows f ON f.id = en.ivr_flow_id AND f.tenant_id IS NOT DISTINCT FROM en.tenant_id   -- F-3: only the number's own tenant's service
     WHERE f.flow_uuid = $1
       AND en.deleted_at IS NULL AND en.is_active = true`,
    [flowUuid]
  );

  return {
    flow_name:       flow.name,
    version_number:  flow.version_number,
    lua_target:      fsPathService.getExecutorLuaFile(),
    xml_target:      await fsPathService.getIvrDialplanFile(),
    bound_numbers:   bindings.map(b => b.number),
    audio_issues:    audioIssues,
    paths:           fsPathService.getSummary(),
  };
}
