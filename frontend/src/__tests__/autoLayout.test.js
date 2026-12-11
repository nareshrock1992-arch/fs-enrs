import { describe, it, expect } from 'vitest';
import { autoLayout, COL_GAP } from '../components/ivr/canvas/autoLayout.js';
import { nodeHeight, portCenterY, portTop, summaryHeight, HEADER_H } from '../components/ivr/canvas/nodeGeometry.js';
import { summaryLineCount } from '../components/ivr/canvas/nodeSubtitle.js';

const W = 220;
const ports = { start: ['next'], menu: ['1', '2', 'timeout'], end: [] };
const portOrder = (n) => ports[n.kind];
const portOffset = (n, key) => portCenterY(ports[n.kind].indexOf(key), 0);
const heightOf = (n) => nodeHeight(ports[n.kind].length, 0);
const layout = (nodes, edges, entry = 'a') =>
  autoLayout({ nodes, edges, entryNodeId: entry, portOrder, portOffset, inputOffset: HEADER_H / 2, heightOf, width: W });

describe('autoLayout (Tidy up)', () => {
  it('puts steps in columns left to right, keeping the start step where it was', () => {
    const nodes = {
      a: { kind: 'start', x: 40, y: 60 },
      b: { kind: 'menu',  x: 900, y: 700 },
      c: { kind: 'end',   x: 20, y: 900 },
    };
    const pos = layout(nodes, [
      { from: 'a', fromPort: 'next', to: 'b' },
      { from: 'b', fromPort: '1', to: 'c' },
    ]);
    expect(pos.a).toEqual({ x: 40, y: 60 });
    expect(pos.b.x).toBe(40 + W + COL_GAP);
    expect(pos.c.x).toBe(40 + 2 * (W + COL_GAP));
  });

  it('lines a single next step up with the row it hangs from (straight line)', () => {
    const nodes = { a: { kind: 'start', x: 0, y: 0 }, b: { kind: 'end', x: 500, y: 500 } };
    const pos = layout(nodes, [{ from: 'a', fromPort: 'next', to: 'b' }]);
    expect(pos.b.y + HEADER_H / 2).toBe(pos.a.y + portOffset(nodes.a, 'next'));
  });

  it('stacks a menu\'s outcomes in row order without overlapping', () => {
    const nodes = {
      a: { kind: 'menu', x: 0, y: 0 },
      t: { kind: 'end', x: 0, y: 0 }, one: { kind: 'end', x: 0, y: 900 }, two: { kind: 'end', x: 0, y: 10 },
    };
    const pos = layout(nodes, [
      { from: 'a', fromPort: 'timeout', to: 't' },
      { from: 'a', fromPort: '2', to: 'two' },
      { from: 'a', fromPort: '1', to: 'one' },
    ]);
    expect(pos.one.y).toBeLessThan(pos.two.y);
    expect(pos.two.y).toBeLessThan(pos.t.y);
    expect(pos.two.y).toBeGreaterThanOrEqual(pos.one.y + heightOf(nodes.one));
    expect(pos.t.y).toBeGreaterThanOrEqual(pos.two.y + heightOf(nodes.two));
  });

  it('a loop back to an earlier step does not push the flow to the right', () => {
    const nodes = { a: { kind: 'menu', x: 0, y: 0 }, b: { kind: 'start', x: 0, y: 0 } };
    const pos = layout(nodes, [
      { from: 'a', fromPort: '1', to: 'b' },
      { from: 'b', fromPort: 'next', to: 'a' },
    ]);
    expect(pos.a.x).toBe(0);
    expect(pos.b.x).toBe(W + COL_GAP);
  });

  it('places steps not connected to the start too, without overlap', () => {
    const nodes = { a: { kind: 'start', x: 0, y: 0 }, lone: { kind: 'end', x: 300, y: 300 } };
    const pos = layout(nodes, []);
    expect(Object.keys(pos).sort()).toEqual(['a', 'lone']);
    expect(pos.lone.y).toBeGreaterThanOrEqual(pos.a.y + heightOf(nodes.a));
  });

  it('returns nothing for an empty flow', () => {
    expect(layout({}, [])).toEqual({});
  });
});

describe('compact card geometry', () => {
  it('an empty summary takes no space; rows start right under the title', () => {
    expect(summaryHeight(0)).toBe(0);
    expect(portTop(0)).toBe(HEADER_H);
    expect(portTop(2)).toBeGreaterThan(portTop(1));
    expect(nodeHeight(2, 0)).toBeLessThan(nodeHeight(2, 1));
  });

  it('summaryLineCount matches what the card shows', () => {
    const cfg = { summaryTemplate: 'to ${x}' };
    expect(summaryLineCount({ type: 't', x: '7352' }, cfg)).toBe(1);
    expect(summaryLineCount({ type: 't', x: '7352', description: 'night line' }, cfg)).toBe(2);
    expect(summaryLineCount({ type: 't' }, {})).toBe(0);
  });
});
