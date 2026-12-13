/**
 * Only fs-enrs recordings are registered from FreeSWITCH recording events.
 *
 * FreeSWITCH fires RECORD_STOP for every recording on the server. The contact
 * center writes <recordings_dir>/cc/<uuid>.wav on the same server; those (and
 * any other unknown path) must not become fs-enrs recordings. Before this fix
 * every unknown path was registered as type 'ERS'.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const BASE = '/var/lib/freeswitch/recordings';

const mockQuery = vi.fn();
vi.mock('../../db/pool.js', () => ({ query: (...a) => mockQuery(...a) }));
vi.mock('../../controllers/mediaLibraryController.js', () => ({
  extractAudioMetadata: vi.fn(async () => ({})),
  extractWaveformPeaks: vi.fn(async () => null),
}));
vi.mock('../../services/freeSwitchPathService.js', () => ({
  fsPathService: { getRecordingDir: () => BASE },
}));

const {
  enrsRecordingFolder, enrsRecordingType, registerRecordStop, RECORDING_MODULE_DIRS,
} = await import('../../controllers/recordingController.js');

// Default DB: one tenant, no existing recording row, no active ERS incident.
function dbWith({ knownType = null, activeIncident = false } = {}) {
  mockQuery.mockImplementation(async (sql) => {
    if (/FROM tenants/.test(sql)) return { rows: [{ id: 1 }] };
    if (/SELECT recording_type FROM recordings/.test(sql)) {
      return { rows: knownType ? [{ recording_type: knownType }] : [] };
    }
    if (/SELECT 1 FROM ers_incidents/.test(sql)) return { rows: activeIncident ? [{ '?column?': 1 }] : [] };
    if (/FROM ers_incidents/.test(sql)) return { rows: [] };
    if (/INSERT INTO recordings/.test(sql)) return { rows: [{ id: 99 }] };
    return { rows: [], rowCount: 0 };
  });
}
const inserts = () => mockQuery.mock.calls.filter(([sql]) => /INSERT INTO recordings/.test(sql));

beforeEach(() => { mockQuery.mockReset(); dbWith(); });

describe('enrsRecordingFolder', () => {
  it.each([
    ['ers/ers_room1_2026-12-12.wav', 'ers'],
    ['ens/blast_1.wav', 'ens'],
    ['ivr/sub/dir/caller.wav', 'ivr'],
    ['manual/conf_3000_1.wav', 'manual'],
    ['conf/conf_3000_1.wav', 'conf'],
  ])('%s → %s', (rel, folder) => {
    expect(enrsRecordingFolder(`${BASE}/${rel}`, BASE)).toBe(folder);
  });

  it.each([
    [`${BASE}/cc/2f1c-uuid.wav`, 'contact-center folder'],
    [`${BASE}/voicemail/default/x.wav`, 'other app folder'],
    [`${BASE}/loose.wav`, 'file directly in recordings dir'],
    ['/tmp/ers/x.wav', 'outside recordings dir'],
    [`${BASE}/ers/../cc/x.wav`, 'path with ..'],
    [`${BASE}/../recordings/ers/x.wav`, 'path with .. into module dir'],
    ['ers/x.wav', 'relative path'],
    ['', 'empty'],
    [undefined, 'missing'],
  ])('%s (%s) → null', (p) => {
    expect(enrsRecordingFolder(p, BASE)).toBeNull();
  });

  it('tolerates a trailing slash on the recording dir', () => {
    expect(enrsRecordingFolder(`${BASE}/ers/a.wav`, `${BASE}/`)).toBe('ers');
  });

  it('boot scan and events share one module folder list', () => {
    expect(RECORDING_MODULE_DIRS.map(d => d.folder)).toEqual(['ers', 'ens', 'ivr', 'manual', 'conf']);
  });
});

describe('registerRecordStop — module folders register as before', () => {
  it.each([
    ['ers', 'ERS'], ['ens', 'ENS'], ['ivr', 'IVR'], ['manual', 'MANUAL'],
    ['conf', 'ERS'], // legacy conf/ kept its previous RECORD_STOP type
  ])('%s/ → %s', async (folder, type) => {
    const recPath = `${BASE}/${folder}/rec_1.wav`;
    await expect(registerRecordStop({ recPath, confName: null })).resolves.toBe(type);
    const ins = inserts();
    expect(ins).toHaveLength(1);
    expect(ins[0][1][0]).toBe(type);
    expect(ins[0][1][5]).toBe(recPath);
    expect(ins[0][1][6]).toBe(`${folder}/rec_1.wav`);
  });
});

describe('registerRecordStop — foreign recordings are ignored', () => {
  it('contact-center cc/ recording is ignored (no row, no DB lookup without a conference)', async () => {
    await expect(registerRecordStop({ recPath: `${BASE}/cc/7d0e-uuid.wav`, confName: null })).resolves.toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('unknown path is ignored (no silent ERS fallback)', async () => {
    await expect(registerRecordStop({ recPath: '/opt/other/app/x.wav', confName: null })).resolves.toBeNull();
    expect(inserts()).toHaveLength(0);
  });

  it('path with .. is ignored even with a conference name', async () => {
    dbWith({ knownType: 'ERS', activeIncident: true });
    await expect(registerRecordStop({ recPath: `${BASE}/ers/../cc/x.wav`, confName: 'room1' })).resolves.toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('cc/ recording in a conference that is not an fs-enrs incident is ignored', async () => {
    await expect(registerRecordStop({ recPath: `${BASE}/cc/x.wav`, confName: 'cc-conf-1' })).resolves.toBeNull();
    expect(inserts()).toHaveLength(0);
  });
});

describe('registerRecordStop — known ERS conference recordings outside module folders', () => {
  it('existing row for the path (custom recording_directory auto-record) is closed with its own type', async () => {
    dbWith({ knownType: 'ERS' });
    await expect(registerRecordStop({ recPath: '/data/ers-custom/ers_room1_1.wav', confName: 'room1' })).resolves.toBe('ERS');
  });

  it('room of an ACTIVE ERS incident (Lua record_session to custom dir) registers as ERS', async () => {
    dbWith({ activeIncident: true });
    await expect(registerRecordStop({ recPath: '/data/ers-custom/ers_room1_2026-12-12.wav', confName: 'room1' })).resolves.toBe('ERS');
    expect(inserts()).toHaveLength(1);
  });

  it('enrsRecordingType without a conference name never queries the DB for unknown paths', async () => {
    await expect(enrsRecordingType({ recPath: '/data/x.wav', confName: null })).resolves.toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('eslService wiring', () => {
  const src = readFileSync(path.resolve('src/services/eslService.js'), 'utf8');
  const rsStart = src.indexOf("if (name === 'RECORD_STOP')");
  const recordStop = src.slice(rsStart, src.indexOf("if (name === 'CUSTOM'", rsStart));

  it('RECORD_STOP delegates to registerRecordStop and has no default ERS type', () => {
    expect(recordStop.length).toBeGreaterThan(0);
    expect(recordStop).toContain('registerRecordStop');
    expect(recordStop).not.toMatch(/:\s*'ERS'/);
  });

  it('start-recording checks ownership before registering', () => {
    const srStart = src.indexOf("action === 'start-recording'");
    const start = src.slice(srStart, src.indexOf("action === 'energy-level'", srStart));
    expect(start.length).toBeGreaterThan(0);
    expect(start).toContain('enrsRecordingType');
    expect(start).not.toMatch(/:\s*'ERS';/);
  });
});

describe('Migration 053 — hide contact-center rows', () => {
  const sql = readFileSync(path.resolve('src/db/migrations/053_hide_foreign_cc_recordings.sql'), 'utf8');
  const code = sql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n');

  it('soft-deletes only (no DELETE, no file operations)', () => {
    expect(code).toMatch(/UPDATE recordings\s+SET deleted_at = now\(\)/);
    expect(code).not.toMatch(/\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
    expect(code).not.toMatch(/pg_file|lo_unlink|COPY\b/i);
  });

  it('is idempotent and scoped to cc/ rows outside the module folders', () => {
    expect(code).toContain('deleted_at IS NULL');
    expect(code).toContain("relative_path LIKE 'cc/%'");
    expect(code).toContain("recording_path LIKE '%/cc/%'");
    expect(code).toContain('(ers|ens|ivr|manual|conf)/');
    expect(code).toContain('incident_uuid IS NULL');
  });

  it('manages its own transaction', () => {
    expect(code).toMatch(/^BEGIN;/m);
    expect(code).toMatch(/^COMMIT;/m);
  });
});
