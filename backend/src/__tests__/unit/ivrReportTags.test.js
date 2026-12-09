/**
 * Menu "Reporting" labels: validation, key derivation and call-time tags.
 */
import { describe, it, expect } from 'vitest';
import { AnyNodeSchema, DraftGraphSchema } from '../../validators/ivrValidator.js';
import { reportCategoryKey, buildGatherReportTags, withReportTags } from '../../utils/ivrReportTags.js';

const menu = (extra = {}) => ({
  type: 'gather',
  branches: { 1: 'en', 2: 'ar', _default: 'x' },
  ...extra,
});
const ok = (n) => AnyNodeSchema.safeParse(n);
const messages = (r) => r.error.issues.map(i => i.message).join(' | ');

describe('reportCategoryKey', () => {
  it.each([
    ['Language', 'language'],
    ['Customer type', 'customer_type'],
    ['  Wi-Fi & Net  ', 'wi_fi_net'],
    ['A'.repeat(40), 'a'.repeat(32)],
    ['العربية', ''],
  ])('%s -> %s', (input, key) => {
    expect(reportCategoryKey(input)).toBe(key);
  });
  it('never ends with an underscore after the 32-char cut', () => {
    expect(reportCategoryKey(`${'a'.repeat(31)} bbb`)).toBe('a'.repeat(31));
  });
});

describe('validation', () => {
  it('old Menu nodes without the fields stay valid', () => {
    expect(ok(menu()).success).toBe(true);
  });
  it('accepts a category with labels for existing keys', () => {
    const r = ok(menu({ report_category: 'Language', report_labels: { 1: 'English', 2: 'Arabic' } }));
    expect(r.success).toBe(true);
  });
  it('accepts an empty category (not reported)', () => {
    expect(ok(menu({ report_category: '' })).success).toBe(true);
  });
  it('rejects a category over 40 characters', () => {
    expect(ok(menu({ report_category: 'a'.repeat(41) })).success).toBe(false);
  });
  it('rejects forbidden characters in the category', () => {
    for (const bad of ['Lang"uage', 'a]]b', 'a;b', 'a\nb', 'a_b']) {
      expect(ok(menu({ report_category: bad })).success).toBe(false);
    }
  });
  it('rejects a category that gives no usable key', () => {
    const r = ok(menu({ report_category: '---' }));
    expect(r.success).toBe(false);
    expect(messages(r)).toMatch(/at least one letter/);
  });
  it('rejects labels for keys that are not options, or that are not single keys', () => {
    expect(ok(menu({ report_labels: { 5: 'Nope' } })).success).toBe(false);
    expect(ok(menu({ report_labels: { 12: 'Nope' } })).success).toBe(false);
    expect(ok(menu({ report_labels: { _default: 'Nope' } })).success).toBe(false);
  });
  it('rejects empty, too long and control-character labels', () => {
    expect(ok(menu({ report_labels: { 1: '' } })).success).toBe(false);
    expect(ok(menu({ report_labels: { 1: 'a'.repeat(65) } })).success).toBe(false);
    expect(ok(menu({ report_labels: { 1: 'a\nb' } })).success).toBe(false);
    expect(ok(menu({ report_labels: { 1: 'a\u0000b' } })).success).toBe(false);
  });
  it('keeps the fields when a draft graph is parsed (not stripped)', () => {
    const g = DraftGraphSchema.parse({
      entry_node_id: 'm',
      nodes: { m: menu({ report_category: 'Service', report_labels: { 1: 'Network' } }) },
    });
    expect(g.nodes.m.report_category).toBe('Service');
    expect(g.nodes.m.report_labels).toEqual({ 1: 'Network' });
  });
});

describe('buildGatherReportTags', () => {
  it('returns null without a category, labels or for other node types', () => {
    expect(buildGatherReportTags(menu(), 'Flow')).toBeNull();
    expect(buildGatherReportTags(menu({ report_category: '' , report_labels: { 1: 'A' } }), 'Flow')).toBeNull();
    expect(buildGatherReportTags(menu({ report_category: 'Language' }), 'Flow')).toBeNull();
    expect(buildGatherReportTags({ type: 'say', report_category: 'L', report_labels: { 1: 'A' } }, 'F')).toBeNull();
  });
  it('builds one tag per labelled option, K computed here', () => {
    const t = buildGatherReportTags(menu({ report_category: 'Customer type', report_labels: { 1: 'VIP', 2: 'Regular' } }), 'Main IVR');
    expect(t).toEqual({
      1: { k: 'customer_type', label: 'VIP', digit: '1', category: 'Customer type', menu: 'Main IVR' },
      2: { k: 'customer_type', label: 'Regular', digit: '2', category: 'Customer type', menu: 'Main IVR' },
    });
  });
  it('skips labels whose key is not an option and blank labels', () => {
    const t = buildGatherReportTags(menu({ report_category: 'L', report_labels: { 1: 'A', 7: 'B', 2: '  ' } }), 'F');
    expect(Object.keys(t)).toEqual(['1']);
  });
  it('strips control characters and caps lengths', () => {
    const t = buildGatherReportTags(menu({ report_category: 'L', report_labels: { 1: `x\ny${'z'.repeat(80)}` } }), 'F\nlow');
    expect(t[1].label).not.toMatch(/[\n]/);
    expect(t[1].label.length).toBeLessThanOrEqual(64);
    expect(t[1].menu).toBe('F low');
  });
});

describe('withReportTags', () => {
  it('returns the very same object when nothing is labelled', () => {
    const nodes = { m: menu(), s: { type: 'say', text: 'hi', next: 'm' } };
    expect(withReportTags(nodes, 'F')).toBe(nodes);
  });
  it('adds report_tags only to labelled Menus and does not mutate the input', () => {
    const labelled = menu({ report_category: 'Language', report_labels: { 1: 'English' } });
    const nodes = { m: labelled, o: menu() };
    const out = withReportTags(nodes, 'F');
    expect(out.m.report_tags[1].label).toBe('English');
    expect(out.o).toBe(nodes.o);
    expect(labelled.report_tags).toBeUndefined();
  });
});
