// Menu (gather) reporting labels in the REAL generated executor: variables are set
// only for a labelled choice, flows without a category behave exactly as before,
// and awkward label text (quotes, newlines, "]]") reaches the channel intact as data.
import { describe, it, expect } from 'vitest';
import { runExecutor } from './executorHarness.js';
import { withReportTags } from '../../utils/ivrReportTags.js';
import { generateIvrExecutorLua } from '../../utils/luaGenerator.js';

const nodesFor = (menuExtra = {}) => ({
  m: {
    type: 'gather', min_digits: 1, max_digits: 1, timeout_seconds: 5, prompt_source_type: 'none',
    branches: { 1: 'en', 2: 'ar', _default: 'other', timeout: 'other' },
    ...menuExtra,
  },
  en: { type: 'transfer', destination: '100' },
  ar: { type: 'transfer', destination: '200' },
  other: { type: 'transfer', destination: '300' },
});
const run = (nodes, digits, flowName = 'Main IVR') => runExecutor({
  graph: { entry_node_id: 'm', nodes: withReportTags(nodes, flowName) },
  vars: { destination_number: '1222' },
  digits,
});
const setVars = calls => calls.filter(c => c[0] === 'setVariable').map(c => [c[1], c[2]]);
const cxVars = calls => setVars(calls).filter(([k]) => k.startsWith('cx_'));
const transfers = calls => calls.filter(c => c[0] === 'execute' && c[1] === 'transfer').map(c => c[2]);

const labelled = { report_category: 'Language', report_labels: { 1: 'English', 2: 'Arabic' } };
// All three retry models: legacy (no retry fields), external, internal.
const MODES = {
  legacy: {},
  external: { retry_mode: 'external' },
  internal: { retry_mode: 'internal', max_attempts: 3 },
};

describe.each(Object.entries(MODES))('Menu reporting — %s model', (_name, mode) => {
  it('sets the four variables after a labelled choice and still follows the branch', () => {
    const { calls } = run(nodesFor({ ...mode, ...labelled }), ['2']);
    expect(cxVars(calls)).toEqual([
      ['cx_tag_language', 'Arabic'],
      ['cx_digit_language', '2'],
      ['cx_tagname_language', 'Language'],
      ['cx_tagmenu_language', 'Main IVR'],
    ]);
    expect(transfers(calls)).toEqual(['200 XML default']);
  });

  it('sets nothing for a key without a label', () => {
    const { calls } = run(nodesFor({ ...mode, report_category: 'Language', report_labels: { 1: 'English' } }), ['2']);
    expect(cxVars(calls)).toEqual([]);
    expect(transfers(calls)).toEqual(['200 XML default']);
  });

  it('sets nothing for the catch-all, even if the typed key has a label elsewhere', () => {
    const { calls } = run(nodesFor({ ...mode, ...labelled }), ['9']);
    expect(cxVars(calls)).toEqual([]);
    expect(transfers(calls)).toEqual(['300 XML default']);
  });

  it('sets nothing without a category, and routes exactly the same', () => {
    const plain = nodesFor(mode);
    const withLabelsOnly = nodesFor({ ...mode, report_labels: { 1: 'English', 2: 'Arabic' } });
    const a = run(plain, ['2']);
    const b = run(withLabelsOnly, ['2']);
    expect(cxVars(a.calls)).toEqual([]);
    expect(cxVars(b.calls)).toEqual([]);
    expect(b.calls).toEqual(a.calls);
  });

  it('sets nothing when nothing is pressed', () => {
    const { calls } = run(nodesFor({ ...mode, ...labelled }), []);
    expect(cxVars(calls)).toEqual([]);
  });
});

describe('Menu reporting — two menus, same category: last choice wins', () => {
  it('overwrites the earlier tag', () => {
    const nodes = {
      m1: { type: 'gather', prompt_source_type: 'none', branches: { 1: 'm2' }, report_category: 'Language', report_labels: { 1: 'English' } },
      m2: { type: 'gather', prompt_source_type: 'none', branches: { 1: 't' }, report_category: 'language', report_labels: { 1: 'Arabic' } },
      t: { type: 'transfer', destination: '100' },
    };
    const { vars } = runExecutor({
      graph: { entry_node_id: 'm1', nodes: withReportTags(nodes, 'F') },
      vars: { destination_number: '1222' },
      digits: ['1', '1'],
    });
    expect(vars.cx_tag_language).toBe('Arabic');
  });
});

describe('Menu reporting — safe strings', () => {
  const nasty = [
    'say "hi"',
    "it's",
    'a]]b',
    ']]; os.execute("x") --',
    'back\\slash',
    '${uuid}',
    'tab\there',
    'two\nlines',
  ];
  it.each(nasty)('label %j reaches the channel as plain text (control characters become spaces)', (label) => {
    const nodes = nodesFor({ report_category: 'Language', report_labels: { 1: label } });
    const { calls, vars } = run(nodes, ['1'], 'Flow "x" ]] name');
    // eslint-disable-next-line no-control-regex
    const expected = label.replace(/[\u0000-\u001f]/g, ' ').trim();
    expect(vars.cx_tag_language).toBe(expected);
    expect(vars.cx_tagmenu_language).toBe('Flow "x" ]] name');
    expect(transfers(calls)).toEqual(['100 XML default']);
  });

  it('the generated executor has no per-flow text in it (labels are data, not source)', () => {
    const src = generateIvrExecutorLua({ apiBase: 'http://x', apiKey: 'k' });
    expect(src).not.toContain('Arabic');
    expect(src).toContain('local function report_choice(');
  });
});
