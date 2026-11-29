// R1 lab UAT (2026-11-29) N2–N5: view-only files offer no editing; inspection shows real findings first, each reason
// once, and numbers as an admin dials them.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { dialPattern, numberLabel, groupReasons, splitFindings } from '../platform/config/inspectionView.js';

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(srcRoot, rel), 'utf8');

describe('N5 — numbers in admin form', () => {
  it.each([
    ['^779$', '779'],
    ['^886$', '886'],
    ['^\\*8$', '*8'],
    ['^\\*\\*(\\d+)$', '**<digits>'],
    ['^88(\\d{4})$|^\\*0(.*)$', '88XXXX or *0<anything>'],
    ['^(redial|870)$', 'redial or 870'],
    ['^(5551212)$', '5551212'],
    ['^\\+9714300\\d{3}$', '+9714300XXX'],
  ])('%s → %s', (expr, want) => {
    expect(dialPattern(expr)).toBe(want);
  });

  it('entries without a number show a dash; several numbers are separated', () => {
    expect(numberLabel([])).toBe('—');
    expect(numberLabel(['^1$', '^2$'])).toBe('1 · 2');
  });
});

describe('N3 — each reason once', () => {
  it('identical reasons are merged with a count; different ones stay', () => {
    const d = 'Entry "mad_boss_intercom" in "default" mentions intercept in a form that cannot be evaluated.';
    expect(groupReasons([{ code: 'a', detail: d }, { code: 'a', detail: d }, { code: 'b', detail: 'other' }]))
      .toEqual([{ code: 'a', detail: d, count: 2 }, { code: 'b', detail: 'other', count: 1 }]);
  });
});

describe('N4 — real findings first, background folded', () => {
  it('unsafe, scripts, indirect and hidden unsafe text are attention; plain unverified routes and info are background', () => {
    const f = [
      { severity: 'unverified', name: 'redial', detail: 'destination known only during the call' },
      { severity: 'unsafe', name: 'eavesdrop' },
      { severity: 'unverified', name: 'mad_boss_intercom', applications: ['intercept'] },
      { severity: 'info', name: 'pizza_demo' },
      { severity: 'indirect', name: 'shortcut' },
      { severity: 'unsafe-script', name: 'spy.lua' },
    ];
    const { attention, background } = splitFindings(f);
    expect(attention.map((x) => x.name)).toEqual(['eavesdrop', 'spy.lua', 'shortcut', 'mad_boss_intercom']);
    expect(background.map((x) => x.name)).toEqual(['redial', 'pizza_demo']);
  });

  it('the card uses the split and the grouped reasons', () => {
    const card = read('platform/config/DialplanInspectionCard.jsx');
    expect(card).toMatch(/splitFindings\(result\.findings\)/);
    expect(card).toMatch(/groupReasons\(result\.incompleteReasons\)/);
    expect(card).toMatch(/data-testid="inspection-background"/);
  });
});

describe('N2 — view-only files offer no editing', () => {
  it('the tree editor locks every field and hides Add / Undo / Redo for view-only files', () => {
    const tree = read('platform/config/renderers/HierarchicalRenderer.jsx');
    expect(tree).toMatch(/readOnly = false/);
    expect(tree).toMatch(/const locked = deploying \|\| readOnly/);
    expect(tree).toMatch(/\{readOnly \? \(\s*<span[^>]*data-testid="tree-view-only"/s);
    expect(tree).toMatch(/deploying=\{locked\}/);
    const page = read('platform/config/ConfigPage.jsx');
    expect(page).toMatch(/<HierarchicalRenderer[^>]*readOnly=\{readOnly\}/);
    expect(page).toMatch(/<FlatRenderer[^>]*deploying=\{deploying \|\| readOnly\}/);
  });
});
