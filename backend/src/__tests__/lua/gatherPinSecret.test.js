// SEC-ENS-GATHER-PIN — a PIN collected by a Gather (Menu) step for an "ENS PIN valid" condition stays in Lua memory.
// Run against the REAL generated executor (Fengari). Before the fix the digits were written to a channel variable
// (so into FreeSWITCH call records, channel events and the setVariable debug log line) and could be copied into
// report variables or prompts. The backend side (counting, lockout, audit) is tested in integration/pinGuard.test.js.
import { describe, it, expect } from 'vitest';
import { runExecutor } from './executorHarness.js';
import { withReportTags } from '../../utils/ivrReportTags.js';

const PIN = '482915';
const WRONG_PIN = '111111';
const OK = { success: true, authorized: true, pin_required: true };
const WRONG = { success: false, authorized: false, pin_required: true, reason: 'invalid_pin' };
const LOCKED = { success: false, authorized: false, pin_required: true, reason: 'locked' };
const verifyRule = (_u, body) => (JSON.parse(body).pin === PIN ? OK : WRONG);
const NEED = { success: false, authorized: false, pin_required: true, reason: 'pin_required' };

const posts = (r, p) => r.httpLog.filter((h) => h.url.includes(p));
const bodies = (r, p) => posts(r, p).map((h) => JSON.parse(h.body || '{}'));
const setVars = (r) => r.calls.filter((c) => c[0] === 'setVariable');
const transfers = (r) => r.calls.filter((c) => c[0] === 'execute' && c[1] === 'transfer').map((c) => c[2]);
const speaks = (r) => JSON.stringify(r.calls.filter((c) => c[0] !== 'getDigits' && c[0] !== 'playAndGetDigits'));

const GATHER_MODES = {
  legacy: {},
  external: { retry_mode: 'external' },
  internal: { retry_mode: 'internal', max_attempts: 3 },
};

// Menu (PIN) → ENS PIN valid → Trigger ENS, the flow an admin builds with the builder.
function pinFlow(gatherExtra = {}, extraNodes = {}) {
  return {
    entry_node_id: 'g',
    nodes: {
      g: { type: 'gather', variable_name: 'caller_pin', min_digits: 4, max_digits: 12, terminators: '#',
        timeout_seconds: 5, prompt_source_type: 'none', branches: { _default: 'c', timeout: 'c' }, ...gatherExtra },
      c: { type: 'condition', variable: 'caller_pin', operator: 'ens_pin_valid', expected_value: '', true_node: 'e', false_node: 'bad' },
      e: { type: 'ens', ens_config_var: 'ens_configuration_id', next: 'h' },
      bad: { type: 'transfer', destination: '9999' },
      h: { type: 'hangup' },
      ...extraNodes,
    },
  };
}
const http = (verify = verifyRule) => ({
  '/ens/verify-pin': verify,
  '/ens/lookup': { success: true, data: { configuration_id: 7, blast_clid: '7001' } },
  '/ens/campaign/start-by-config': (_u, body) => (JSON.parse(body).pin === PIN ? { success: true, campaign_id: 'c-1' } : NEED),
});
const vars = { destination_number: '500', caller_id_number: '1001' };

// The PIN must never reach a channel variable, a log line or a command line.
function pinNeverExposed(r, pin) {
  expect(Object.values(r.vars)).not.toContain(pin);
  for (const c of r.calls) if (c[0] !== 'getDigits' && c[0] !== 'playAndGetDigits') expect(JSON.stringify(c)).not.toContain(pin);
  // playAndGetDigits(min, max, tries, timeout, terminators, file, invalid_file, regex, var_name, digit_timeout):
  // var_name (index 8) must stay empty, or FreeSWITCH itself would store the digits in a channel variable.
  for (const a of r.pgdArgs || []) { expect(a.length).toBeGreaterThanOrEqual(9); expect(a[8]).toBe(''); }
  for (const c of setVars(r)) expect(String(c[2])).not.toContain(pin);
  for (const [, msg] of r.logs) expect(msg).not.toContain(pin);
  for (const h of r.httpLog) expect(h.cmd).not.toContain(pin);
  expect(r.tmpLeft).toEqual([]);
}

describe.each(Object.entries(GATHER_MODES))('Gather PIN for ENS PIN valid — %s menu model', (_name, mode) => {
  it('correct PIN: verified, the campaign starts with it, and it is in no channel variable', () => {
    const r = runExecutor({ graph: pinFlow(mode), vars, digits: [PIN], http: http() });
    expect(bodies(r, '/ens/verify-pin')).toEqual([{ trigger_number: '500', pin: PIN, caller_number: '1001' }]);
    const starts = bodies(r, '/ens/campaign/start-by-config');
    expect(starts).toHaveLength(1);
    expect(starts[0].pin).toBe(PIN);
    expect(r.vars.ens_configuration_id).toBe('7');
    expect('caller_pin' in r.vars).toBe(false);
    pinNeverExposed(r, PIN);
  });

  it('wrong PIN: refused branch, no campaign, the digits are in no channel variable', () => {
    const r = runExecutor({ graph: pinFlow(mode), vars, digits: [WRONG_PIN], http: http() });
    expect(bodies(r, '/ens/verify-pin').map((b) => b.pin)).toEqual([WRONG_PIN]);
    expect(posts(r, '/ens/campaign/start-by-config')).toHaveLength(0);
    expect(transfers(r)).toEqual(['9999 XML default']);
    expect(r.vars.ens_configuration_id).toBeUndefined();
    pinNeverExposed(r, WRONG_PIN);
  });

  it('locked caller: refused branch, no campaign, nothing stored on the channel', () => {
    const r = runExecutor({ graph: pinFlow(mode), vars, digits: [PIN], http: http(() => LOCKED) });
    expect(posts(r, '/ens/campaign/start-by-config')).toHaveLength(0);
    expect(posts(r, '/ens/verify-pin')).toHaveLength(1);
    expect(transfers(r)).toEqual(['9999 XML default']);
    pinNeverExposed(r, PIN);
  });
});

describe('Gather PIN variable — other paths that could copy it', () => {
  it('Menu report labels never copy PIN digits into cx_* variables', () => {
    const flow = pinFlow({ branches: { [PIN]: 'c', _default: 'c' } });
    flow.nodes = withReportTags({ ...flow.nodes,
      g: { ...flow.nodes.g, report_category: 'Pin', report_labels: { [PIN]: 'Leak' } } }, 'Main IVR');
    const r = runExecutor({ graph: flow, vars, digits: [PIN], http: http() });
    expect(setVars(r).filter((c) => c[1].startsWith('cx_'))).toEqual([]);
    pinNeverExposed(r, PIN);
  });

  it('a ${caller_pin} reference in a prompt or a Set Variable step expands to nothing', () => {
    const flow = pinFlow({ branches: { _default: 'say', timeout: 'say' } }, {
      say: { type: 'say', text: 'You entered ${caller_pin}', next: 'copy' },
      copy: { type: 'set_variable', variable: 'copied', value: 'x${caller_pin}x', next: 'c' },
    });
    const r = runExecutor({ graph: flow, vars, digits: [PIN], http: http() });
    expect(r.vars.copied).toBe('xx');
    expect(speaks(r)).not.toContain(PIN);
    expect(bodies(r, '/ens/campaign/start-by-config')).toHaveLength(1);
    pinNeverExposed(r, PIN);
  });

  it('a Set Variable step writing the PIN variable keeps it in memory and the condition still reads it', () => {
    const flow = pinFlow({}, { s: { type: 'set_variable', variable: 'caller_pin', value: PIN, next: 'c' } });
    flow.entry_node_id = 's';
    const r = runExecutor({ graph: flow, vars, digits: [], http: http() });
    expect(bodies(r, '/ens/verify-pin').map((b) => b.pin)).toEqual([PIN]);
    expect('caller_pin' in r.vars).toBe(false);
    pinNeverExposed(r, PIN);
  });
});

describe('Gather PIN — audio prompt, letter case, shared variable', () => {
  it.each(Object.entries(GATHER_MODES))('audio prompt (%s): playAndGetDigits gets no variable name, PIN stays in memory', (_n, mode) => {
    const extra = mode.retry_mode ? { prompt_source_type: 'audio', prompt_audio_url: '/media/pin.wav' } : { prompt_source_type: 'audio', prompt_audio_url: '/media/pin.wav' };
    const r = runExecutor({ graph: pinFlow({ ...mode, ...extra }), vars, digits: [PIN], http: http() });
    expect(r.pgdArgs.length).toBeGreaterThan(0);
    expect(bodies(r, '/ens/campaign/start-by-config')).toHaveLength(1);
    pinNeverExposed(r, PIN);
  });

  it('Menu writes Caller_PIN, the check reads caller_pin: still kept out of the channel (names compared without case)', () => {
    const flow = pinFlow({ variable_name: 'Caller_PIN' });
    const r = runExecutor({ graph: flow, vars, digits: [PIN], http: http() });
    expect(bodies(r, '/ens/verify-pin').map((b) => b.pin)).toEqual([PIN]);
    expect(bodies(r, '/ens/campaign/start-by-config')).toHaveLength(1);
    pinNeverExposed(r, PIN);
  });

  it('a later menu that reuses the PIN variable name is treated as secret too (no report label, no ${} value)', () => {
    const flow = pinFlow({ variable_name: 'gather_result', branches: { _default: 'm2', timeout: 'm2' } }, {
      m2: { type: 'gather', min_digits: 1, max_digits: 1, prompt_source_type: 'none', branches: { 1: 'say', _default: 'say' } },
      say: { type: 'say', text: 'Choice ${gather_result}', next: 'c' },
    });
    flow.nodes.c = { ...flow.nodes.c, variable: 'gather_result' };
    flow.nodes = withReportTags({ ...flow.nodes, m2: { ...flow.nodes.m2, report_category: 'Lang', report_labels: { 1: 'One' } } }, 'Main IVR');
    const r = runExecutor({ graph: flow, vars, digits: [PIN, '1'], http: http() });
    expect(setVars(r).filter((c) => c[1].startsWith('cx_'))).toEqual([]);
    expect(speaks(r)).not.toContain('Choice 1');
    expect(bodies(r, '/ens/verify-pin').map((b) => b.pin)).toEqual(['1']);   // the condition reads the latest value
    pinNeverExposed(r, PIN);
  });
});

describe('Unchanged behaviour outside ENS PIN checks', () => {
  it('a Gather variable no ENS PIN valid condition checks is still a channel variable', () => {
    const flow = {
      entry_node_id: 'g',
      nodes: {
        g: { type: 'gather', variable_name: 'account', min_digits: 1, max_digits: 6, prompt_source_type: 'none',
          branches: { _default: 'c' } },
        c: { type: 'condition', variable: 'account', operator: '==', expected_value: '123456', true_node: 'y', false_node: 'n' },
        y: { type: 'transfer', destination: '100' },
        n: { type: 'transfer', destination: '200' },
      },
    };
    const r = runExecutor({ graph: flow, vars, digits: ['123456'] });
    expect(r.vars.account).toBe('123456');
    expect(r.calls.filter((c) => c[0] === 'execute' && c[1] === 'transfer').map((c) => c[2])).toEqual(['100 XML default']);
  });

  it('a PIN check on a variable the flow never writes (e.g. caller_id_number) keeps that variable on the channel', () => {
    const flow = {
      entry_node_id: 'c',
      nodes: {
        c: { type: 'condition', variable: 'caller_id_number', operator: 'ens_pin_valid', expected_value: '', true_node: 's', false_node: 's' },
        s: { type: 'say', text: 'Caller ${caller_id_number}', next: 'h' },
        h: { type: 'hangup' },
      },
    };
    const r = runExecutor({ graph: flow, vars, http: http() });
    expect(bodies(r, '/ens/verify-pin').map((b) => b.pin)).toEqual(['1001']);
    expect(JSON.stringify(r.calls)).toContain('Caller 1001');
  });

  it('other conditions on the PIN variable read the in-memory value (e.g. "exists")', () => {
    const flow = pinFlow({ branches: { _default: 'x', timeout: 'x' } }, {
      x: { type: 'condition', variable: 'caller_pin', operator: 'exists', true_node: 'c', false_node: 'bad' },
    });
    const r = runExecutor({ graph: flow, vars, digits: [PIN], http: http() });
    expect(bodies(r, '/ens/verify-pin')).toHaveLength(1);
    pinNeverExposed(r, PIN);
  });
});
