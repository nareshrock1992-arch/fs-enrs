/**
 * The two IVR files on the FreeSWITCH host — enrs_ivr.xml (dialplan) and ivr_executor.lua (the one generic
 * IVR script) — written through the shared managed-file writer (0c, owner decisions C-D1…C-D5, 2026-12-25).
 * Plan: FS-ENGINEERING/feature-briefs/ENRS_EXECUTION_PLAN_2026-12-25.md §3–§6.
 *
 * Ownership. Every file FS-ENRS writes here carries the platform ownership marker (ownership.js):
 * enrs_ivr.xml an XML comment (kind=ivr-dialplan), ivr_executor.lua two Lua comment lines (kind=ivr-executor).
 * An existing file is replaced only when it is
 *   (a) marked owner=fs-enrs with the same kind and a valid checksum, or
 *   (b) an UNMARKED file that is recognisably what the earlier FS-ENRS generator wrote ("legacy takeover",
 *       C-D3) — the strict rules are isLegacyIvrDialplan / isLegacyIvrExecutor below. It is kept as a
 *       ".legacy.bak" backup before the first marked write.
 * Anything else is refused and left unchanged: a marked file whose checksum no longer matches was changed by
 * hand (drift); a file of another owner or kind, an unrecognised unmarked file, a link, a special file, a file
 * over 1 MB or one FS-ENRS cannot read is not ours.
 *
 * Modes: ivr_executor.lua 0640 with the FreeSWITCH group (FS_GID; failing that is a refusal, as for gateways);
 * enrs_ivr.xml 0644 without a group change (as before: it holds no secret and FreeSWITCH must read it).
 *
 * Backups: each write keeps the previous file next to it as .<name>.<ms>.<12 hex>.bak (the newest
 * IVR_BACKUPS_KEPT are kept); a legacy takeover backup is .<name>.<ms>.<12 hex>.legacy.bak and is not pruned.
 * Names start with "." and do not end in .xml / .lua, so FreeSWITCH never loads them.
 */

import path from 'path';
import crypto from 'crypto';
import { parseMarker, withMarker } from '../../platform/configuration/ownership/ownership.js';
import { refuse, writeManagedFile, restoreManagedFile, pruneBackups, inspectFile, withPrevious, ownXmlProblem } from './managedFileWriter.js';
import { eslCommand } from './eslService.js';
import { withTransaction } from '../db/pool.js';
import { logger } from '../infrastructure/logger.js';

export const IVR_KIND = Object.freeze({ dialplan: 'ivr-dialplan', executor: 'ivr-executor' });
export const IVR_BACKUPS_KEPT = 3;
export const IVR_EXECUTOR_MODE = 0o640;
export const IVR_DIALPLAN_MODE = 0o644;
const MARKER_VERSION = '1';
export const ENV_KEY_LINE = 'local API_KEY      = os.getenv("FS_INTERNAL_KEY")   or ""';

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── Legacy recognition (C-D3) ───────────────────────────────────────────────────────────────────────────

// The header every earlier generator version wrote (0515cdd … 02f7b89; "Layout:" was added in b390c35).
const LEGACY_XML_HEAD = new RegExp(
  '^<\\?xml version="1\\.0" encoding="utf-8"\\?>\\n<!--\\n' +
  '  ENRS IVR Dialplan\\n' +
  '  Generated:   \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z\\n' +
  '  Flow count:  (\\d{1,6})\\n' +
  '(?:  Layout:      (?:nested include \\(bare, no <context> wrapper\\)|flat sibling \\(wrapped in <context name="default">\\))\\n)?' +
  '  DO NOT EDIT MANUALLY\\.\\n' +
  '  Regenerate via: IVR Builder UI → Deploy\\.\\n' +
  '-->\\n');

// The only elements the generator ever wrote after the header, one token at a time (comments removed first).
const XML_TOKEN = new RegExp([
  '\\s+',
  '<include>', '</include>',
  '<context name="default">', '</context>',
  '<extension name="enrs_ivr_[^"<>]{1,64}" continue="false">', '</extension>',
  '<condition field="destination_number" expression="[^"<>]{1,200}">', '</condition>',
  '<action application="set" data="(?:enrs_flow_uuid|caller_id_number|effective_caller_id_name|effective_caller_id_number)=[^"<>]{0,200}"/>',
  '<action application="lua" {1,2}data="ivr_executor\\.lua"/>',
].map(t => `(${t})`).join('|'), 'y');

/**
 * Is this unmarked text what an earlier FS-ENRS generator wrote as enrs_ivr.xml? All must hold:
 *  1. it starts with the generator's exact header (XML declaration, "ENRS IVR Dialplan", a Generated: time,
 *     "Flow count: N", optional "Layout:", "DO NOT EDIT MANUALLY.", "Regenerate via: IVR Builder UI → Deploy.");
 *  2. after the header and with XML comments removed, nothing but the generator's own elements is left:
 *     <include>, <context name="default">, <extension name="enrs_ivr_…" continue="false">,
 *     <condition field="destination_number" …>, set actions of the four variables the generator sets
 *     (enrs_flow_uuid, caller_id_number, effective_caller_id_name, effective_caller_id_number) and
 *     <action application="lua" data="ivr_executor.lua"/> — no other element, attribute or text;
 *  3. exactly one <include> (and at most one <context>), opened and closed;
 *  4. the number of extensions equals "Flow count", every extension has exactly one condition and one lua
 *     action (so every extension is an enrs_ivr_* entry that runs ivr_executor.lua).
 */
export function isLegacyIvrDialplan(text) {
  const t = String(text ?? '').replace(/\r\n/g, '\n');
  const head = LEGACY_XML_HEAD.exec(t);
  if (!head) return false;
  const flowCount = Number(head[1]);
  const body = t.slice(head[0].length);
  const rest = body.replace(/<!--[\s\S]*?-->/g, ' ');
  const n = { include: 0, includeEnd: 0, context: 0, contextEnd: 0, ext: 0, extEnd: 0, cond: 0, condEnd: 0, lua: 0 };
  XML_TOKEN.lastIndex = 0;
  while (XML_TOKEN.lastIndex < rest.length) {
    const m = XML_TOKEN.exec(rest);
    if (!m) return false;                                 // anything the generator never wrote
    if (m[2]) n.include++; else if (m[3]) n.includeEnd++;
    else if (m[4]) n.context++; else if (m[5]) n.contextEnd++;
    else if (m[6]) n.ext++; else if (m[7]) n.extEnd++;
    else if (m[8]) n.cond++; else if (m[9]) n.condEnd++;
    else if (m[11]) n.lua++;
  }
  return n.include === 1 && n.includeEnd === 1 && n.context === n.contextEnd && n.context <= 1 &&
    n.ext === flowCount && n.extEnd === n.ext && n.cond === n.ext && n.condEnd === n.ext && n.lua === n.ext;
}

const LEGACY_LUA_HEAD =
  '-- ============================================================\n' +
  '-- ivr_executor.lua  —  ENRS IVR Flow Executor\n' +
  '-- Generated by ENRS IVR Builder. DO NOT EDIT MANUALLY.\n' +
  '-- Regenerate via: IVR Builder → Deploy button.\n' +
  '-- ============================================================\n';

/**
 * Is this unmarked text what an earlier FS-ENRS generator wrote as ivr_executor.lua? It starts with the
 * generator's exact five header lines and has the generator's configuration lines
 * `local API_BASE     = "…/api/v1/internal"` and `local API_KEY      = …`. The earlier pipeline rewrote this
 * file on every deploy without any check, so taking such a file over changes nothing a deploy did not already
 * do; it is still kept as a backup first.
 */
export function isLegacyIvrExecutor(text) {
  const t = String(text ?? '').replace(/\r\n/g, '\n');
  return t.startsWith(LEGACY_LUA_HEAD) &&
    /\nlocal API_BASE {5}= "[^"\n]*\/api\/v1\/internal"\n/.test(t) &&
    /\nlocal API_KEY {6}= (?:"|os\.getenv\("FS_INTERNAL_KEY"\))/.test(t);
}

// ── Specs for the shared writer ─────────────────────────────────────────────────────────────────────────

const WHO_ACTS = 'IVR calls keep using the files that are there now.';

function folderWords(label) {
  return Object.freeze({
    missing: `The ${label} does not exist. Ask the server operator to check the FreeSWITCH installation.`,
    unreadable: `FS-ENRS cannot read the ${label}. Ask the server operator to check its permissions.`,
    notFolder: `The ${label} path is not a folder. Ask the server operator to check the FreeSWITCH installation.`,
    worldWritable: `Every user on the server can change the ${label}, so FS-ENRS will not write IVR files there. ` +
      'Ask the server operator to remove write access for other users on this one folder.',
    readOnly: `The ${label} is mounted read-only for FS-ENRS. Ask the server operator to give FS-ENRS a read-write mount of this one folder.`,
    notWritable: `FS-ENRS is not allowed to write into the ${label}. Ask the server operator to give FS-ENRS write access to this one folder.`,
  });
}

function judgeFor(kind, isLegacy, base) {
  return (text) => {
    const marker = parseMarker(text);
    if (marker) {
      if (marker.owner !== 'fs-enrs' || marker.kind !== kind) return { ok: false, error: notOursError(base) };
      if (!marker.checksumValid) {
        return { ok: false, drift: true, error: refuse('IVR_FILE_CHANGED_BY_HAND',
          `"${base}" on the FreeSWITCH server was changed by hand after FS-ENRS wrote it, so FS-ENRS left it unchanged and deployed nothing. ` +
          `${WHO_ACTS} A Super Admin should ask the server operator to compare it with the IVR flows: if the hand change is not needed, ` +
          'the operator moves the file out of the folder (keeping a copy) and you deploy again at once.') };
      }
      return { ok: true };
    }
    if (isLegacy(text)) return { ok: true, legacy: true };
    return { ok: false, error: notOursError(base) };
  };
}

function notOursError(base) {
  return refuse('IVR_FILE_NOT_OURS',
    `A file named "${base}" is on the FreeSWITCH server, and FS-ENRS cannot recognise it as its own, so it was left unchanged and nothing was deployed. ` +
    `${WHO_ACTS} A Super Admin should ask the server operator about that file: if it is not needed, the operator moves it out of the folder ` +
    '(keeping a copy) and you deploy again at once.');
}

function ivrSpec(kind, base) {
  const executor = kind === IVR_KIND.executor;
  const label = executor ? 'FreeSWITCH scripts folder' : 'FreeSWITCH dialplan folder';
  return Object.freeze({
    module: 'ivrFiles',
    folderWords: folderWords(label),
    folderNotReadyCode: 'IVR_FOLDER_NOT_READY',
    folderMissingCode: 'IVR_FOLDER_MISSING',
    guide: '',
    mode: executor ? IVR_EXECUTOR_MODE : IVR_DIALPLAN_MODE,
    setGroup: executor,
    tempPattern: new RegExp(`^\\.${escRe(base)}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`),
    judge: judgeFor(kind, executor ? isLegacyIvrExecutor : isLegacyIvrDialplan, base),
    // PR-E §5.6: a dialplan FreeSWITCH could not read is never renamed into place (nothing written, no reload).
    validate: executor ? null : (content) => {
      const problem = ownXmlProblem(content);
      if (!problem) return null;
      logger.error({ module: 'ivrFiles', file: base, problem }, 'Generated IVR dialplan is not valid XML; nothing written');
      return refuse('IVR_FILE_INVALID', `FS-ENRS generated an IVR dialplan that FreeSWITCH could not read, so nothing was written or deployed. ${WHO_ACTS} ` +
        'Ask a platform administrator to report this (the server log has the details).');
    },
    sameContent: (a, b) => a === b,
    groupLogMessage: 'Cannot give the IVR script to the FreeSWITCH group',
    notOurs: notOursError,
    unreadable: (b) => refuse('IVR_FILE_NOT_OURS',
      `A file named "${b}" is on the FreeSWITCH server, and FS-ENRS cannot check who wrote it, so it was left unchanged and nothing was deployed. ` +
      `${WHO_ACTS} A Super Admin should ask the server operator to check that file's permissions.`),
    groupNotApplied: () => refuse('FS_GROUP_NOT_APPLIED',
      'FS-ENRS could not give the IVR script to the FreeSWITCH group, so FreeSWITCH would not be able to read it. ' +
      `Nothing was changed. ${WHO_ACTS} Ask the server operator to add the FS-ENRS service to the FreeSWITCH group.`),
    notReplaceable: (b) => refuse('FILE_NOT_REPLACEABLE',
      `FS-ENRS is not allowed to replace "${b}" on the FreeSWITCH server. It was left unchanged. ${WHO_ACTS} ` +
      'Ask the server operator to check who owns that file.'),
    backupFailed: (b) => refuse('BACKUP_FAILED',
      `FS-ENRS could not keep a copy of "${b}" before replacing it, so it was left unchanged. ${WHO_ACTS} Ask the server operator to check the folder.`),
  });
}

const backupPattern = (base) => new RegExp(`^\\.${escRe(base)}\\.(\\d+)\\.[0-9a-f]{12}\\.bak$`);
const backupName = (base, judged) =>
  `.${base}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}${judged?.legacy ? '.legacy' : ''}.bak`;

// The key line of an earlier executor, whatever key it holds (one line: the generator escaped quotes).
const LEGACY_KEY_LINE = /^local API_KEY {6}= ".*$/m;
export const REDACTED_KEY_LINE =
  'local API_KEY      = os.getenv("FS_INTERNAL_KEY")   or ""   -- key removed from this backup by FS-ENRS (0c)';

/** An earlier executor's text with its embedded key replaced by the env lookup (for its backup). */
export function redactLegacyKey(text) {
  return String(text).replace(/\r\n/g, '\n').replace(LEGACY_KEY_LINE, REDACTED_KEY_LINE);
}

/** The marked file content FS-ENRS writes (the generator's output, byte for byte, plus the marker). */
export function markedContent(kind, generated, at = new Date()) {
  return withMarker(generated, { kind, version: MARKER_VERSION, generated: at.toISOString(),
    syntax: kind === IVR_KIND.executor ? 'lua' : 'xml' });
}

/**
 * Writes one IVR file (marker added here) with a backup of the previous one. Throws the writer's 409 refusals.
 * Returns the writer result plus { kind, spec, checksum } for a later restore / record.
 */
export async function writeIvrFile(kind, filePath, generated) {
  const base = path.posix.basename(filePath);
  const spec = ivrSpec(kind, base);
  const content = markedContent(kind, generated);
  // The legacy executor holds the old embedded key: its backup is a private 0600 copy with the key taken out,
  // never a link to the original (fix round 1). A restore in this deploy still puts back the original bytes.
  const copy = kind === IVR_KIND.executor ? (text, judged) => (judged?.legacy ? redactLegacyKey(text) : null) : undefined;
  const r = await writeManagedFile(filePath, content, spec, { backup: { name: backupName, copy } });
  return withPrevious({ ...r, kind, spec, checksum: parseMarker(content).sha256 }, r.previous, r.generation);
}

/**
 * Read-only pre-check before anything is written: throws the same refusal the writer would give when the file
 * at filePath is there and is not one FS-ENRS may replace (so a deploy refuses before touching either file).
 */
export async function assertIvrFileReplaceable(kind, filePath) {
  const base = path.posix.basename(filePath);
  const spec = ivrSpec(kind, base);
  const info = await inspectFile(filePath, spec.judge);
  if (info.state === 'not_ours') throw (info.judged && !info.judged.ok && info.judged.error) || spec.notOurs(base);
  if (info.state === 'unreadable') throw spec.unreadable(base);
}

/**
 * The path rules of fs_managed_files.file_path / backup_path (migration 056): absolute, no "..", no control
 * characters, at most 512 characters (a backup name adds about 40). Checked before anything is written.
 */
export function assertRecordablePath(filePath) {
  const p = String(filePath ?? '');
  // eslint-disable-next-line no-control-regex
  if (!p.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(p) || /[\x00-\x1f\x7f]/.test(p) || p.length > 512 - 64) {
    throw refuse('IVR_PATH_NOT_RECORDABLE',
      'The FreeSWITCH folder configured for the IVR files is not a plain absolute path, so nothing was deployed. ' +
      `${WHO_ACTS} Ask the server operator to check the FreeSWITCH folder settings of FS-ENRS.`);
  }
}

/** Puts the previous file back (see managedFileWriter.restoreManagedFile). */
export function restoreIvrFile(result) {
  return restoreManagedFile(result, result.spec);
}

/** After a kept deploy: only the newest IVR_BACKUPS_KEPT regular backups of the file stay (legacy ones are kept). */
export function pruneIvrBackups(filePath) {
  return pruneBackups(path.posix.dirname(filePath), backupPattern(path.posix.basename(filePath)), IVR_BACKUPS_KEPT);
}

/** Is the executor on disk already the marked version that reads the key from the environment? */
export async function executorReadsKeyFromEnv(filePath) {
  const base = path.posix.basename(filePath);
  const info = await inspectFile(filePath, judgeFor(IVR_KIND.executor, isLegacyIvrExecutor, base));
  return info.state === 'ours' && !info.judged?.legacy && info.text.includes(`\n${ENV_KEY_LINE}\n`);
}

// ── The internal key in FreeSWITCH (C-D2) ───────────────────────────────────────────────────────────────

// mod_lua's "lua" API runs inline code when the argument starts with "~" and gives the script the API
// output as `stream`. Only "yes" or "no" is written back: the key itself never leaves FreeSWITCH.
// Reviewed 2026-12-25 (0c, C-D2): fixed text, no input, reads one environment variable, writes nothing.
export const INTERNAL_KEY_CHECK = 'lua ~stream:write(((os.getenv("FS_INTERNAL_KEY") or "") ~= "") and "yes" or "no")';
const KEY_CHECK_TIMEOUT_MS = 5000;

/**
 * Does the FreeSWITCH process have FS_INTERNAL_KEY (the variable ivr_executor.lua now reads)?
 * Returns { state: 'present' | 'missing' | 'unreachable' | 'unexpected' }.
 */
export async function internalKeyInFreeSwitch() {
  let res;
  try {
    res = await eslCommand(INTERNAL_KEY_CHECK, KEY_CHECK_TIMEOUT_MS);
  } catch (err) {
    return { state: 'unreachable', reason: err.message };
  }
  const answer = String(res ?? '').trim();
  if (answer === 'yes') return { state: 'present' };
  if (answer === 'no') return { state: 'missing' };
  logger.warn({ module: 'ivrFiles', answer: answer.slice(0, 120) }, 'Unexpected answer to the FreeSWITCH internal key check');
  return { state: 'unexpected' };
}

// Where the key must be: FreeSWITCH's own service environment (systemd drop-in or container environment, as
// FS-CP's prepare-freeswitch-env.sh writes it). A vars.xml <X-PRE-PROCESS cmd="set"> does NOT reach os.getenv.
const KEY_WHERE = 'The key (FS_INTERNAL_KEY, the same value as the backend\'s INTERNAL_API_KEY) must be in the environment ' +
  'FreeSWITCH is started with — a systemd drop-in for the FreeSWITCH service or the container environment — not in vars.xml, ' +
  'and FreeSWITCH must be restarted after it is set.';

export const keyMissingError = () => refuse('INTERNAL_KEY_MISSING_IN_FREESWITCH',
  'FreeSWITCH does not have the FS-ENRS connection key, so the IVR script could not reach FS-ENRS during calls. ' +
  `Nothing was changed and nothing was deployed. ${WHO_ACTS} Ask the server operator to set it: ${KEY_WHERE} Then deploy again.`);

export const keyNotConfirmedError = (state) => refuse('INTERNAL_KEY_NOT_CONFIRMED', state === 'unexpected'
  ? 'FS-ENRS could not confirm that FreeSWITCH has the FS-ENRS connection key (FreeSWITCH gave an unexpected answer to the check; ' +
    `its Lua module may not be loaded), so nothing was changed and nothing was deployed. ${WHO_ACTS} Ask the server operator to check FreeSWITCH. ${KEY_WHERE} Then deploy again.`
  : 'FS-ENRS could not confirm that FreeSWITCH has the FS-ENRS connection key (FreeSWITCH did not answer the check), ' +
    `so nothing was changed and nothing was deployed. ${WHO_ACTS} Make sure FreeSWITCH is running and connected, then deploy again. ${KEY_WHERE}`);

// ── One IVR deploy at a time, across backend processes (C8) ────────────────────────────────────────────

export const IVR_DEPLOY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('fs-enrs:ivr-deploy'))`;
export const ivrLockLimits = { waitMs: 45000 };   // an object so tests can lower it

/**
 * Runs fn(tq) inside one transaction holding the IVR deploy lock (both files and the reload). Another
 * deploy waits for it, at most ivrLockLimits.waitMs, then is refused (IVR_DEPLOY_BUSY). A crashed backend
 * releases the lock with its database connection.
 */
export async function withIvrDeployLock(fn) {
  return withTransaction(async (tq) => {
    await tq(`SELECT set_config('lock_timeout', $1, true)`, [`${Math.max(1, Math.trunc(ivrLockLimits.waitMs))}ms`]);
    try {
      await tq(IVR_DEPLOY_LOCK_SQL);
    } catch (err) {
      if (err.code === '55P03') {
        throw refuse('IVR_DEPLOY_BUSY', 'Another IVR deploy is still running. Nothing was changed. Please deploy again in a minute.');
      }
      throw err;
    }
    await tq(`SELECT set_config('lock_timeout', '5s', true)`);
    return fn(tq);
  });
}

// ── Deploy state (migration 056) ───────────────────────────────────────────────────────────────────────

/**
 * Records the outcome for one IVR file in fs_managed_files (one row per file path). state/message describe
 * the latest attempt; checksum, backup_path, deployed_by and deployed_at the latest write that stayed on disk
 * (wrote = true). serverId: fsServerService.getActiveServer(tq)?.id (the one server; null before it is recorded).
 */
export async function recordIvrFileState(tq, { kind, filePath, state, message = null, checksum = null, backup = null, userId = null, wrote = false, serverId = null }) {
  await tq(
    `INSERT INTO fs_managed_files (server_id, module, kind, file_path, checksum, state, backup_path, message, deployed_by, deployed_at)
     VALUES ($9::int, 'ivr', $1, $2,
             CASE WHEN $8::boolean THEN $3 END, $4, CASE WHEN $8::boolean THEN $5 END, $6,
             CASE WHEN $8::boolean THEN $7::int END, CASE WHEN $8::boolean THEN now() END)
     ON CONFLICT (file_path) DO UPDATE SET
       server_id   = EXCLUDED.server_id,
       module      = EXCLUDED.module,
       kind        = EXCLUDED.kind,
       state       = EXCLUDED.state,
       message     = EXCLUDED.message,
       checksum    = CASE WHEN $8::boolean THEN EXCLUDED.checksum    ELSE fs_managed_files.checksum    END,
       backup_path = CASE WHEN $8::boolean THEN EXCLUDED.backup_path ELSE fs_managed_files.backup_path END,
       deployed_by = CASE WHEN $8::boolean THEN EXCLUDED.deployed_by ELSE fs_managed_files.deployed_by END,
       deployed_at = CASE WHEN $8::boolean THEN EXCLUDED.deployed_at ELSE fs_managed_files.deployed_at END,
       updated_at  = now()`,
    [kind, filePath, checksum, state, backup, message == null ? null : String(message).slice(0, 4000), userId, wrote, serverId]
  );
}
