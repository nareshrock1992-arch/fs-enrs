// business_hours ("Check opening hours", M4c) — real generated executor under Fengari,
// with fs-cc's real cc_hours.lua (fixture copy) loaded through the executor's dofile and
// hours files served from a mocked file map. Proves branch routing, the holiday→closed
// and cant_check→open fallbacks, fail-open on every error path and the id guard.
// Does NOT prove the real FreeSWITCH folders or LuaJIT parity (live test call).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { runExecutor, appsExecuted } from './executorHarness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CC_HOURS_LUA = readFileSync(path.join(here, '../fixtures/cc_hours.lua'), 'utf8');

const NOW = 1_800_000_000;
const SCRIPTS = '/usr/share/freeswitch/scripts';
const STORAGE = '/var/lib/freeswitch/storage';
const HOURS_DIR = `${STORAGE}/cc-hours`;

// Same format v1 fs-cc writes (hoursFileService) for a schedule.
function hoursFile(id, { open = [], holiday = [], validUntil = NOW + 3600 } = {}) {
  return [
    'version=1', `queue=schedule:${id}`, `valid_until=${validUntil}`,
    'action=message', 'target=', 'message=cc_closed_default.wav',
    ...open.map(([a, b]) => `open=${a}-${b}`),
    ...holiday.map(([a, b]) => `holiday=${a}-${b}`),
    'end=1', '',
  ].join('\n');
}
const OPEN_NOW    = { open: [[NOW - 100, NOW + 100]] };
const CLOSED_NOW  = { open: [[NOW + 1000, NOW + 2000]] };
const HOLIDAY_NOW = { open: [[NOW + 1000, NOW + 2000]], holiday: [[NOW - 100, NOW + 100]] };

const T = {
  o: { type: 'transfer', destination: '201' },
  c: { type: 'transfer', destination: '202' },
  h: { type: 'transfer', destination: '203' },
  x: { type: 'transfer', destination: '204' },
};
const ALL = { open: 'o', closed: 'c', holiday: 'h', cant_check: 'x' };
const dest = (calls) => appsExecuted(calls).filter(a => a[0] === 'transfer').map(a => a[1].split(' ')[0]);

function run({ node = {}, branches = ALL, files, globals } = {}) {
  return runExecutor({
    graph: { entry_node_id: 'b', nodes: { b: { type: 'business_hours', schedule_id: 7, branches, ...node }, ...T } },
    vars: { destination_number: '1222', caller_id_number: '5550001111' },
    now: NOW,
    globalVars: globals ?? { script_dir: SCRIPTS, storage_dir: STORAGE },
    files: files ?? { [`${SCRIPTS}/cc_hours.lua`]: CC_HOURS_LUA },
  });
}
const withFile = (id, spec, extra = {}) => ({
  [`${SCRIPTS}/cc_hours.lua`]: CC_HOURS_LUA,
  [`${HOURS_DIR}/schedules/${id}.hrs`]: hoursFile(id, spec),
  ...extra,
});
// The harness records consoleLog's message in l[0] (dot-call through fengari-interop: the level is not seen).
const msgs = (r) => r.logs.map(l => String(l[0]));
const bhLogs = (r) => msgs(r).filter(m => m.includes('] business_hours'));

describe('business_hours — routing (harness + real cc_hours.lua)', () => {
  it('open → Open exit', () => {
    const r = run({ files: withFile(7, OPEN_NOW) });
    expect(dest(r.calls)).toEqual(['201']);
  });

  it('closed → Closed exit', () => {
    const r = run({ files: withFile(7, CLOSED_NOW) });
    expect(dest(r.calls)).toEqual(['202']);
  });

  it('holiday → Holiday exit', () => {
    const r = run({ files: withFile(7, HOLIDAY_NOW) });
    expect(dest(r.calls)).toEqual(['203']);
  });

  it('holiday with no Holiday exit → Closed exit', () => {
    const r = run({ files: withFile(7, HOLIDAY_NOW), branches: { open: 'o', closed: 'c', cant_check: 'x' } });
    expect(dest(r.calls)).toEqual(['202']);
  });

  it('a holiday added in fs-cc changes the path on the next call (file read per call)', () => {
    expect(dest(run({ files: withFile(7, OPEN_NOW) }).calls)).toEqual(['201']);
    // fs-cc rewrites the file when a holiday is added (open time removed, holiday range added).
    expect(dest(run({ files: withFile(7, { holiday: [[NOW - 50, NOW + 50]] }) }).calls)).toEqual(['203']);
  });

  it('reads <cc_hours_dir>/schedules/<id>.hrs when the cc_hours_dir global is set', () => {
    const files = { [`${SCRIPTS}/cc_hours.lua`]: CC_HOURS_LUA, '/srv/hours/schedules/7.hrs': hoursFile(7, CLOSED_NOW) };
    const r = run({ files, globals: { script_dir: SCRIPTS, storage_dir: STORAGE, cc_hours_dir: '/srv/hours' } });
    expect(dest(r.calls)).toEqual(['202']);
  });
});

describe("business_hours — Can't check (fail open)", () => {
  it("missing hours file → Can't check exit", () => {
    const r = run();
    expect(dest(r.calls)).toEqual(['204']);
    expect(bhLogs(r)[0]).toContain('reason=no_file');
  });

  it("missing hours file and no Can't check exit → Open exit", () => {
    const r = run({ branches: { open: 'o', closed: 'c' } });
    expect(dest(r.calls)).toEqual(['201']);
  });

  it("missing cc_hours.lua library → Can't check", () => {
    const r = run({ files: { [`${HOURS_DIR}/schedules/7.hrs`]: hoursFile(7, CLOSED_NOW) } });
    expect(dest(r.calls)).toEqual(['204']);
    expect(bhLogs(r)[0]).toContain('reason=no_library');
  });

  it("no script_dir global → Can't check", () => {
    const r = run({ files: withFile(7, CLOSED_NOW), globals: { storage_dir: STORAGE } });
    expect(dest(r.calls)).toEqual(['204']);
  });

  it("library that does not define the helpers → Can't check", () => {
    const r = run({ files: withFile(7, CLOSED_NOW, { [`${SCRIPTS}/cc_hours.lua`]: '-- empty\n' }) });
    expect(dest(r.calls)).toEqual(['204']);
  });

  it("library that raises an error → Can't check (no flow break)", () => {
    const r = run({ files: withFile(7, CLOSED_NOW, { [`${SCRIPTS}/cc_hours.lua`]: 'error("boom")\n' }) });
    expect(dest(r.calls)).toEqual(['204']);
  });

  it("stale file (valid_until passed) → Can't check", () => {
    const r = run({ files: withFile(7, { ...CLOSED_NOW, validUntil: NOW - 1 }) });
    expect(dest(r.calls)).toEqual(['204']);
    expect(bhLogs(r)[0]).toContain('reason=stale');
  });

  it("malformed file → Can't check", () => {
    const r = run({ files: { [`${SCRIPTS}/cc_hours.lua`]: CC_HOURS_LUA, [`${HOURS_DIR}/schedules/7.hrs`]: 'garbage\n' } });
    expect(dest(r.calls)).toEqual(['204']);
  });

  it("decide() throwing at runtime → Can't check (pcall)", () => {
    const lib = CC_HOURS_LUA + '\nfunction cc_hours_decide() error("decide failed") end\n';
    const r = run({ files: withFile(7, CLOSED_NOW, { [`${SCRIPTS}/cc_hours.lua`]: lib }) });
    expect(dest(r.calls)).toEqual(['204']);
    expect(bhLogs(r)[0]).toContain('reason=error');
  });
});

describe('business_hours — schedule id guard', () => {
  for (const bad of [0, -3, 1.5, 'abc', '../../etc/passwd', '7/../8', null, 1e12]) {
    it(`schedule_id ${JSON.stringify(bad)} → Can't check, no file opened outside schedules/<digits>.hrs`, () => {
      const files = withFile(7, CLOSED_NOW, { '/etc/passwd.hrs': 'x', [`${HOURS_DIR}/schedules/../../etc/passwd.hrs`]: 'x' });
      const r = run({ node: { schedule_id: bad }, files });
      expect(dest(r.calls)).toEqual(['204']);
      expect(bhLogs(r)[0]).toContain('reason=bad_schedule_id');
    });
  }

  it('numeric string id "7" is accepted and normalised', () => {
    const r = run({ node: { schedule_id: '7' }, files: withFile(7, CLOSED_NOW) });
    expect(dest(r.calls)).toEqual(['202']);
  });
});

describe('business_hours — library use does not touch the call', () => {
  it('cc_hours.lua main() does not run as a library (no answer/hangup/cc_hours_checked)', () => {
    const r = run({ files: withFile(7, CLOSED_NOW) });
    expect(r.vars.cc_hours_checked).toBeUndefined();
    expect(r.vars.cc_hours_result).toBeUndefined();
    expect(r.calls.filter(c => c[0] === 'answer')).toHaveLength(1); // the executor's own answer only
  });

  it('logs exactly one INFO line per check, without the caller number', () => {
    const r = run({ files: withFile(7, HOLIDAY_NOW) });
    const lines = bhLogs(r);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('schedule=7');
    expect(lines[0]).toContain('result=holiday');
    expect(lines[0]).toContain('exit=holiday');
    expect(msgs(r).some(m => m.includes('5550001111'))).toBe(false);
  });

  it('loads the library once per call even when the step runs twice', () => {
    const lib = 'freeswitch.consoleLog("DEBUG", "LIBLOAD\\n")\n' + CC_HOURS_LUA;
    const files = withFile(7, CLOSED_NOW, { [`${SCRIPTS}/cc_hours.lua`]: lib });
    const r = runExecutor({
      graph: {
        entry_node_id: 'a',
        nodes: {
          a: { type: 'business_hours', schedule_id: 7, branches: { open: 'z', closed: 'b' } },
          b: { type: 'business_hours', schedule_id: 7, branches: { open: 'z', closed: 'c' } },
          c: { type: 'transfer', destination: '202' },
          z: { type: 'transfer', destination: '201' },
        },
      },
      vars: { destination_number: '1222' }, now: NOW,
      globalVars: { script_dir: SCRIPTS, storage_dir: STORAGE }, files,
    });
    expect(bhLogs(r)).toHaveLength(2);                                 // two checks ran
    expect(msgs(r).filter(m => m.startsWith('LIBLOAD'))).toHaveLength(1);    // one library load
    expect(dest(r.calls)).toEqual(['202']);
  });
});
