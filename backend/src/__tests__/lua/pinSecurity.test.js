// W0 PR-A — ENS operator PIN on every ENS start path, run against the REAL Lua (Fengari).
//   • Generated IVR executor: ens node, ens_blast_record and the ens_pin_valid condition ask for the PIN.
//   • ERS invocation is open to anyone (owner 2026-12-31): the ERS nodes and Lua-scripts/ers_conference_bridge.lua
//     never ask for a PIN or check the caller, whatever the service is configured with (main's behaviour).
// The backend side (counting, lockout, audit) is tested in integration/pinGuard.test.js.
// Proves Lua-side behaviour only. No FreeSWITCH, no network.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { lua, lauxlib, lualib, to_luastring, to_jsstring } from 'fengari';
import * as interop from 'fengari-interop';
import { runExecutor } from './executorHarness.js';
import { generateIvrExecutorLua } from '../../utils/luaGenerator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const flow = (entry, nodes) => ({ entry_node_id: entry, nodes });
const PIN = '4321';
const posts = (r, p) => r.httpLog.filter((h) => h.url.includes(p));
const bodies = (r, p) => posts(r, p).map((h) => JSON.parse(h.body || '{}'));
const NEED = { success: false, authorized: false, pin_required: true, reason: 'pin_required' };
const WRONG = { success: false, authorized: false, pin_required: true, reason: 'invalid_pin' };
const verifyRule = (_u, body) => (JSON.parse(body).pin === PIN ? { success: true, authorized: true, pin_required: true } : WRONG);

function noPinOnCommandLine(r) {
  for (const h of r.httpLog) expect(h.cmd).not.toContain(PIN);
  expect(r.tmpLeft).toEqual([]);
}

// ── IVR executor ─────────────────────────────────────────────────────────────
// ERS invocation is open to anyone (owner 2026-12-31): the ERS nodes never ask for a PIN, whatever the service is
// configured with. Their behaviour is main's, unchanged.
const appsConference = (r) => r.calls.filter((c) => c[0] === 'execute' && c[1] === 'conference');

describe('IVR ERS nodes never ask for a PIN (invocation open to anyone)', () => {
  const vars = { destination_number: '600', caller_id_number: '1001' };

  it('ers node: one /ers/incidents request, no prompt, no PIN check', () => {
    const graph = flow('e', { e: { type: 'ers', ers_configuration_id: 9 } });
    const r = runExecutor({ graph, vars, digits: [PIN], http: { '/ers/incidents': { incident_uuid: 'i-1' } } });
    const starts = bodies(r, '/ers/incidents').filter((b) => b.configuration_id === 9);
    expect(starts).toHaveLength(1);
    expect(starts[0].pin).toBeUndefined();
    expect(posts(r, '/ers/verify-pin')).toHaveLength(0);
    expect(r.calls.some((c) => c[0] === 'getDigits')).toBe(false);
    expect(r.vars.ers_incident_uuid).toBe('i-1');
  });

  it('ers_ring_all node: one ring-all request, no prompt; the caller joins the room', () => {
    const graph = flow('r', { r: { type: 'ers_ring_all', ers_configuration_id: 9, tier: 'primary' } });
    const r = runExecutor({ graph, vars, digits: [PIN],
      http: { '/ers/incidents/': {}, '/ers/ring-all': { success: true, incident_uuid: 'i-3', conference_room: 'ers_9_p' } } });
    expect(bodies(r, '/ers/ring-all')).toHaveLength(1);
    expect(bodies(r, '/ers/ring-all')[0].pin).toBeUndefined();
    expect(posts(r, '/ers/verify-pin')).toHaveLength(0);
    expect(r.calls.some((c) => c[0] === 'getDigits')).toBe(false);
    expect(appsConference(r)).toEqual([['execute', 'conference', 'ers_9_p@default']]);
  });

  it('ers_overflow_wait node and all ERS nodes: the generated code never calls a PIN check', () => {
    // (the overflow node polls while the call is up, so it is checked in the generated source, not run)
    const src = generateIvrExecutorLua({ apiBase: 'http://x', apiKey: 'k', piperUrl: '' });
    for (const fn of ['exec_ers', 'exec_ers_ring_all', 'exec_ers_overflow_wait']) {
      const start = src.indexOf(`local function ${fn}(`);
      expect(start).toBeGreaterThan(-1);
      const body = src.slice(start, src.indexOf('\nlocal function ', start + 10));
      expect(body).not.toMatch(/verify-pin|SVC\.start|ask_pin/);
    }
  });
});

describe('IVR ens node + ens_pin_valid condition — PIN bound to the started service', () => {
  it('a PIN verified by ens_pin_valid is reused by the ens node (asked once), kept out of channel variables', () => {
    const graph = flow('c', {
      c: { type: 'condition', variable: 'entered_pin', operator: 'ens_pin_valid', expected_value: '', true_node: 'e', false_node: 'h' },
      e: { type: 'ens', ens_config_var: 'ens_configuration_id', next: 'h' },
      h: { type: 'hangup' },
    });
    const r = runExecutor({ graph, vars: { destination_number: '500', caller_id_number: '1001', entered_pin: PIN },
      http: {
        '/ens/verify-pin': verifyRule,
        '/ens/lookup': { success: true, data: { configuration_id: 7, blast_clid: '' } },
        '/ens/campaign/start-by-config': (_u, body) => (JSON.parse(body).pin === PIN ? { success: true, campaign_id: 'c-9' } : NEED),
      } });
    expect(bodies(r, '/ens/verify-pin')).toEqual([{ trigger_number: '500', pin: PIN, caller_number: '1001' }]);
    const s = bodies(r, '/ens/campaign/start-by-config');
    expect(s).toHaveLength(1);
    expect(s[0].pin).toBe(PIN);
    expect(r.vars.ens_notification_uuid).toBe('c-9');
    expect(r.calls.some((c) => c[0] === 'getDigits')).toBe(false);
    for (const h of r.httpLog) expect(h.cmd).not.toContain(PIN);
  });

  it('ens node without a prior PIN check: pin_required → asks, verifies by configuration id, starts with it', () => {
    const graph = flow('e', { e: { type: 'ens', ens_configuration_id: 7, next: 'h' }, h: { type: 'hangup' } });
    const st = [NEED, { success: true, campaign_id: 'c-10' }];
    const r = runExecutor({ graph, digits: [PIN], vars: { destination_number: '500', caller_id_number: '1001' },
      http: { '/ens/verify-pin': verifyRule, '/ens/campaign/start-by-config': () => st.shift() } });
    expect(bodies(r, '/ens/verify-pin')).toEqual([{ configuration_id: 7, ivr_number: '500', caller_number: '1001', pin: PIN }]);
    expect(bodies(r, '/ens/campaign/start-by-config')[1].pin).toBe(PIN);
    expect(r.vars.ens_notification_uuid).toBe('c-10');
    noPinOnCommandLine(r);
  });

  it('ens_blast_record: verifies against the node\'s own configuration (not the dialled number)', () => {
    const graph = flow('b', { b: { type: 'ens_blast_record', ens_configuration_id: 7, next: 'h' }, h: { type: 'hangup' } });
    const r = runExecutor({ graph, digits: [PIN], vars: { destination_number: '500', caller_id_number: '1001', uuid: 'u' },
      globalVars: { recordings_dir: '/rec' },
      http: { '/ens/verify-pin': verifyRule, '/ens/notifications': { notification_uuid: 'n-1' } } });
    expect(bodies(r, '/ens/verify-pin')).toEqual([{ configuration_id: 7, ivr_number: '500', caller_number: '1001', pin: PIN }]);
    expect(posts(r, '/ens/notifications')).toHaveLength(1);
  });
});

// ── Standalone script: Lua-scripts/ers_conference_bridge.lua ──────────────────
const ERS_SRC = readFileSync(path.resolve(__dirname, '../../../../Lua-scripts/ers_conference_bridge.lua'), 'utf8');
const LUA_JSON = (() => {
  const m = generateIvrExecutorLua({ apiBase: 'http://x', apiKey: 'k', piperUrl: '' }).match(/\n {2}json = (\{[\s\S]*?\n {2}\})\n/);
  if (!m) throw new Error('could not extract the executor JSON fallback');
  return m[1];
})();

function runErs({ cfg, pins = [], verify, incidents = () => ({ incident_uuid: 'i-1', incident_id: 1 }) }) {
  const logs = [], calls = [], reqs = [], bg = [];
  const vars = { destination_number: '1222', caller_id_number: '1001', caller_id_name: 'Ops', uuid: 'u-1' };
  const tmp = new Map(); let seq = 0;
  const pinQ = [...pins];
  const bodyOf = (cmd) => {
    const d = cmd.match(/-d '([^']*)'/); if (d) return d[1];
    const f = cmd.match(/--data-binary '@([^']+)'/); return f ? (tmp.get(f[1]) ?? null) : null;
  };
  const session = {
    getVariable(k) { return k in vars ? vars[k] : null; },
    setVariable(k, v) { vars[k] = String(v); },
    ready() { return true; },
    flushDigits() { calls.push(['flushDigits']); return true; },
    answer() { calls.push(['answer']); },
    sleep() {},
    execute(app, data) { calls.push(['execute', app, String(data ?? '')]); },
    getDigits() { const d = pinQ.length ? pinQ.shift() : ''; calls.push(['getDigits']); return d; },
    streamFile() {},
    hangup(c) { calls.push(['hangup', String(c ?? '')]); },
  };
  const popen = (cmd) => {
    const url = (cmd.match(/['"](https?:\/\/[^'"]+)['"]/g) || []).pop()?.slice(1, -1) || '';
    if (url.includes('/synthesize')) return '';
    const body = bodyOf(cmd);
    reqs.push({ url, body, cmd });
    if (url.includes('/ers/lookup')) return JSON.stringify({ success: true, data: cfg });
    if (url.includes('/ers/verify-pin')) { const v = verify(JSON.parse(body)); return v ? JSON.stringify(v) : ''; }
    if (/\/ers\/incidents$/.test(url)) { const v = incidents(JSON.parse(body)); return v ? JSON.stringify(v) : ''; }
    return JSON.stringify({ success: true });
  };
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  lauxlib.luaL_requiref(L, to_luastring('js'), interop.luaopen_js, 1); lua.lua_pop(L, 1);
  const setGlobal = (n, v) => { interop.push(L, v); lua.lua_setglobal(L, to_luastring(n)); };
  setGlobal('session', session);
  setGlobal('freeswitch', {
    consoleLog(level, msg) { logs.push([String(level), String(msg)]); },
    API() { return { execute() { return '/var/lib/freeswitch/recordings'; } }; },
    bgapi(cmd) { bg.push(String(cmd)); },
  });
  setGlobal('__h', {
    popen(c) { const out = popen(String(c)); return { read() { return out; }, close() { return true; } }; },
    tmpname() { seq += 1; return `/tmp/lua_ers_${seq}`; },
    writeTmp(p, t) { tmp.set(String(p), String(t)); return true; },
    remove(p) { tmp.delete(String(p)); return true; },
    bg(c) { bg.push(String(c)); return true; },
  });
  const boot = `
    local H = __h
    io.popen = function(c) return H:popen(c) end
    io.open  = function(p, m)
      if m and m:find("w", 1, true) then
        local buf = {}
        return { write = function(self, t) buf[#buf + 1] = tostring(t); return self end,
                 close = function(self) H:writeTmp(p, table.concat(buf)); return true end }
      end
      return nil
    end
    os.tmpname = function() return H:tmpname() end
    -- arguments arrive reliably only through colon calls (see executorHarness.js)
    freeswitch.bgapi = function(c) return H:bg(c) end
    os.execute = function() return 0 end
    os.remove  = function(p) return H:remove(p) end
    os.getenv  = function(k) return nil end
    package.preload["cjson"] = function() return ${LUA_JSON} end
  `;
  for (const [what, code] of [['bootstrap', boot], ['ers_conference_bridge.lua', ERS_SRC]]) {
    if (lauxlib.luaL_loadstring(L, to_luastring(code)) !== lua.LUA_OK || lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) {
      throw new Error(`${what} failed under Fengari: ${to_jsstring(lua.lua_tostring(L, -1))}`);
    }
  }
  const inc = reqs.filter((q) => /\/ers\/incidents$/.test(q.url));
  return { logs, calls, reqs, bg, tmpLeft: [...tmp.keys()], verifies: reqs.filter((q) => q.url.includes('/ers/verify-pin')), inc };
}

const ERS_CFG = {
  configuration_id: 5, name: 'Plant ERS', slot: 1, can_accept: true, primary_bridge_number: '',
  primary_responders: ['2001'], conference_profile: 'default', pin_required: false, cli_authentication: false,
};

describe('ers_conference_bridge.lua (ERS dial-in) — open to anyone, main behaviour unchanged', () => {
  for (const [name, cfg] of [
    ['no PIN, no caller check', ERS_CFG],
    ['service WITH a PIN', { ...ERS_CFG, pin_required: true }],
    ['"CLI Authentication" ticked', { ...ERS_CFG, cli_authentication: true }],
  ]) {
    it(`${name}: no PIN prompt, no check; incident + responder invites as before`, () => {
      const r = runErs({ cfg, pins: [PIN], verify: () => { throw new Error('must not be called'); } });
      expect(r.verifies).toHaveLength(0);
      expect(r.calls.some((c) => c[0] === 'getDigits')).toBe(false);
      expect(r.inc).toHaveLength(1);
      expect(JSON.parse(r.inc[0].body).pin).toBeUndefined();
      expect(r.bg.some((c) => c.includes('originate') && c.includes('2001'))).toBe(true);   // tier 1 responder invited, as on main
      expect(r.calls).not.toContainEqual(['hangup', 'CALL_REJECTED']);
    });
  }

  it('the script is identical to main (no ERS dial-in change in PR-A)', () => {
    expect(ERS_SRC).not.toMatch(/verify-pin|post_secret|getDigits/);
  });
});
