import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import {
  REPORT_SUGGESTIONS, reportLabelKeys, reportCategoryPatch, reportLabelPatch, reportCategoryProblem,
  reportLabelCount, removeBranchPatch, renameOptionPatch,
} from '../components/ivr/panels/menu/menuModel.js';

const menu = (extra = {}) => ({
  id: 'm', type: 'gather', retry_mode: 'internal', max_attempts: 3,
  branches: { 1: 'a', 2: 'b', 3: '', 10: 'c', _default: 'd' },
  ...extra,
});

describe('Reporting model', () => {
  it('suggests the agreed categories', () => {
    expect(REPORT_SUGGESTIONS).toEqual(['Language', 'Service', 'Region', 'Customer type']);
  });

  it('offers a label input only for connected single keys', () => {
    expect(reportLabelKeys(menu())).toEqual(['1', '2']);
  });

  it('category: empty clears the field, long text is cut to 40', () => {
    expect(reportCategoryPatch('')).toEqual({ report_category: undefined });
    expect(reportCategoryPatch('Language')).toEqual({ report_category: 'Language' });
    expect(reportCategoryPatch('x'.repeat(60)).report_category).toHaveLength(40);
  });

  it('label: sets, replaces and clears one key; an empty map becomes "not set"', () => {
    let n = menu();
    n = { ...n, ...reportLabelPatch(n, '1', 'English') };
    n = { ...n, ...reportLabelPatch(n, '2', 'Arabic') };
    expect(n.report_labels).toEqual({ 1: 'English', 2: 'Arabic' });
    n = { ...n, ...reportLabelPatch(n, '1', 'EN') };
    expect(n.report_labels[1]).toBe('EN');
    n = { ...n, ...reportLabelPatch(n, '1', '  ') };
    n = { ...n, ...reportLabelPatch(n, '2', '') };
    expect(n.report_labels).toBeUndefined();
  });

  it('label: cuts to 64 characters and removes control characters', () => {
    const p = reportLabelPatch(menu(), '1', `a\nb${'x'.repeat(100)}`);
    expect(p.report_labels[1]).toHaveLength(64);
    expect(p.report_labels[1]).not.toMatch(/\n/);
  });

  it('flags a category that cannot be used', () => {
    expect(reportCategoryProblem(menu({ report_category: 'Language' }))).toBeNull();
    expect(reportCategoryProblem(menu({ report_category: 'Customer type' }))).toBeNull();
    expect(reportCategoryProblem(menu({ report_category: 'a;b' }))).toMatch(/letters/);
    expect(reportCategoryProblem(menu({ report_category: '---' }))).toMatch(/at least one/);
    expect(reportCategoryProblem(menu())).toBeNull();
  });

  it('counts labelled keys only while a category is set', () => {
    const labels = { 1: 'English', 2: 'Arabic' };
    expect(reportLabelCount(menu({ report_labels: labels }))).toBe(0);
    expect(reportLabelCount(menu({ report_category: 'Language', report_labels: labels }))).toBe(2);
  });

  it('removing a key removes its label; other nodes and plain removals are unchanged', () => {
    const n = menu({ report_category: 'Language', report_labels: { 1: 'English', 2: 'Arabic' } });
    const p = removeBranchPatch(n, '1');
    expect(p.branches).not.toHaveProperty('1');
    expect(p.report_labels).toEqual({ 2: 'Arabic' });
    expect(removeBranchPatch(menu(), '1')).toEqual({ branches: { 2: 'b', 3: '', 10: 'c', _default: 'd' } });
  });

  it('renaming a key moves its label; a multi-digit key drops it', () => {
    const n = menu({ report_category: 'Language', report_labels: { 1: 'English' } });
    expect(renameOptionPatch(n, '1', '5').report_labels).toEqual({ 5: 'English' });
    expect(renameOptionPatch(n, '1', '55').report_labels).toBeUndefined();
    expect(renameOptionPatch(menu(), '1', '5')).toEqual({ branches: { 5: 'a', 2: 'b', 3: '', 10: 'c', _default: 'd' } });
  });
});

describe('Reporting section is wired into the Menu inspector', () => {
  const src = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../components/ivr/panels/menu/MenuInspector.jsx'), 'utf8');
  it('renders for key menus with plain-word labels', () => {
    expect(src).toContain('<ReportingSection');
    expect(src).toContain('Report this choice as');
    expect(src).toContain('Option labels for reports');
  });
});
