/**
 * 0c golden output: the IVR files FS-ENRS writes now are byte for byte what main 02f7b89 generated, apart from
 * (a) the ownership marker header, (b) the one key line of ivr_executor.lua (C-D2: the key is read from
 * FreeSWITCH's environment instead of being written into the file) and (c) the three lines after the
 * configuration that log once per call when FreeSWITCH has no key (fix round 1).
 *
 * The hashes were taken from main 02f7b89's generators with exactly these inputs and the clock at
 * 2026-01-01T00:00:00.000Z (generator script and files: Development-Lab/FS-ENRS/Test-Reports/0c-ivr-safe-deploy/
 * golden-main-02f7b89/). If a later change alters the generators on purpose, regenerate them with that script.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'crypto';

const { generateIvrExecutorLua, KEY_MISSING_LOG } = await import('../../utils/luaGenerator.js');
const { generateDialplanXml } = await import('../../utils/xmlGenerator.js');
const { markedContent, IVR_KIND, ENV_KEY_LINE } = await import('../../services/ivrFiles.js');
const { parseMarker, withoutMarker, bodyOf } = await import('../../../platform/configuration/ownership/ownership.js');

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const MAIN = {
  // W0 PR-A (2026-12-28, owner-approved; ERS nodes back to main 2026-12-31 — ERS invocation open to anyone): the generator gained the Service PIN block (SVC helpers) and the PIN
  // steps in the ens / ers / ers_ring_all / ers_overflow_wait / ens_pin_valid / ens_blast_record nodes, on purpose.
  // Was ae6ac1738ffdaacf9490a7cb81f4b95e453c54c0236778bf04077663c6bdec70 (main 02f7b89).
  // W0 PR-C (2027-01-02, owner-approved): the transfer step runs one plain number to XML + TRANSFER_CONTEXT (set
  // from the lookup's transfer_context), on purpose; nothing else in the file changed (diff checked against main 7be8407).
  // Was 247b3f6d2de7092943e9baeba316f7a586b71abff7e5ca9f623a420b574e6db2 (W0 PR-A).
  lua: 'b6f4b3aaacc8ec599f9043790873b5b51728d022e58b7967d1b638aa0e1cb27b',   // with key "GOLDEN-KEY-not-a-secret"
  flat: '39f587edb9d4f0624cabeacb8c0d126b28a1e05eefeee38209f8206ed3f84968',
  nested: 'cd3b84dbe4673abbc1a7f3d943e7c3dee6cc975ca30e3cf5005d0dae17d6186c',
  empty: '9bd7cf1a86320d547c43b93c8af425e91564c7081bb1369500d6063f8c6fde94',
};
const MAIN_KEY_LINE = 'local API_KEY      = "GOLDEN-KEY-not-a-secret"';
const BINDINGS = [
  { number: '2222', flow_uuid: '11111111-1111-4111-8111-111111111111', flow_name: 'Main & <IVR>', version_number: 3 },
  { number: '2299', flow_uuid: '22222222-2222-4222-8222-222222222222', flow_name: 'Test flow', version_number: 1 },
];
const TEST_MODE = { enabled: true, callerId: '9665000000', testFlowUuids: new Set(['22222222-2222-4222-8222-222222222222']) };

let lua, flat, nested, empty;
beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  lua = generateIvrExecutorLua({ apiBase: 'http://127.0.0.1:4100', apiKey: 'GOLDEN-KEY-not-a-secret', ttsEngine: 'flite|kal', piperUrl: 'http://piper.test:5000' });
  flat = generateDialplanXml(BINDINGS, { nested: false, testMode: TEST_MODE });
  nested = generateDialplanXml(BINDINGS, { nested: true });
  empty = generateDialplanXml([], { nested: true });
});
afterAll(() => { vi.useRealTimers(); });

describe('generated content equals main 02f7b89', () => {
  it('enrs_ivr.xml: identical for the flat, nested and empty layouts', () => {
    expect(sha(flat)).toBe(MAIN.flat);
    expect(sha(nested)).toBe(MAIN.nested);
    expect(sha(empty)).toBe(MAIN.empty);
  });

  it('ivr_executor.lua: identical apart from the key line (no key in it) and the missing-key log', () => {
    expect(lua.split('\n').filter(l => l.startsWith('local API_KEY'))).toEqual([ENV_KEY_LINE]);
    const block = `${KEY_MISSING_LOG.join('\n')}\n`;
    expect(lua.split(block)).toHaveLength(2);                            // exactly once
    expect(block).toBe('if API_KEY == "" then\n  freeswitch.consoleLog("ERR", "[ivr_executor] FS_INTERNAL_KEY is not set in the FreeSWITCH environment\\n")\nend\n');
    expect(lua.indexOf(block)).toBeGreaterThan(lua.indexOf(ENV_KEY_LINE));              // after API_KEY is set
    expect(sha(lua.replace(ENV_KEY_LINE, MAIN_KEY_LINE).replace(block, ''))).toBe(MAIN.lua);
    expect(lua).not.toContain('GOLDEN-KEY-not-a-secret');   // an apiKey passed by an older caller is never written
  });
});

describe('the written files: the generator output plus the marker header, nothing else', () => {
  for (const [name, kind, get] of [
    ['enrs_ivr.xml (flat)', IVR_KIND.dialplan, () => flat],
    ['enrs_ivr.xml (nested)', IVR_KIND.dialplan, () => nested],
    ['ivr_executor.lua', IVR_KIND.executor, () => lua],
  ]) {
    it(name, () => {
      const generated = get();
      const file = markedContent(kind, generated, new Date('2026-12-25T10:00:00.000Z'));
      expect(withoutMarker(file)).toBe(generated);                     // byte for byte
      expect(file.split('\n')).toHaveLength(generated.split('\n').length + 2);   // the two marker lines
      const m = parseMarker(file);
      expect(m).toMatchObject({ owner: 'fs-enrs', kind, version: '1', generated: '2026-12-25T10:00:00.000Z', checksumValid: true });
      expect(m.sha256).toBe(sha(bodyOf(file)));                         // the checksum covers everything but the marker
    });
  }

  it('XML: the declaration stays the first line, the marker follows it', () => {
    const file = markedContent(IVR_KIND.dialplan, flat, new Date('2026-12-25T10:00:00.000Z'));
    const lines = file.split('\n');
    expect(lines[0]).toBe('<?xml version="1.0" encoding="utf-8"?>');
    expect(lines[1]).toMatch(/^<!-- MANAGED BY FS-ENRS\. /);
    expect(lines[2]).toMatch(/^ {5}owner=fs-enrs kind=ivr-dialplan version=1 generated=\S+ sha256=[0-9a-f]{64} -->$/);
    expect(lines.slice(3).join('\n')).toBe(flat.split('\n').slice(1).join('\n'));
    expect(lines[1].slice(4) + lines[2].slice(0, -3)).not.toContain('--');   // XML forbids "--" inside a comment
  });

  it('Lua: the marker is two comment lines at the top', () => {
    const file = markedContent(IVR_KIND.executor, lua, new Date('2026-12-25T10:00:00.000Z'));
    const lines = file.split('\n');
    expect(lines[0]).toBe('-- MANAGED BY FS-ENRS. Do not edit: changes are overwritten.');
    expect(lines[1]).toMatch(/^-- {3}owner=fs-enrs kind=ivr-executor version=1 generated=\S+ sha256=[0-9a-f]{64}$/);
    expect(lines.slice(2).join('\n')).toBe(lua);
  });
});
