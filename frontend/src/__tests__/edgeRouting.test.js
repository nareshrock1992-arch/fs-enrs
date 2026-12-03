import { describe, it, expect } from 'vitest';
import { routeEdges, roundedPath, placeLabels, ROUTE_MARGIN } from '../components/ivr/canvas/edgeRouting.js';

const W = 248;
const box = (id, x, y, h = 140) => ({ id, x, y, w: W, h });
const port = (b, i) => ({ x: b.x + b.w, y: b.y + 117 + i * 38 });
const input = b => ({ x: b.x, y: b.y + 26 });
const edge = (id, src, i, dst) => ({ id, from: port(src, i), to: input(dst), target: dst.id });

// Does an axis-aligned segment pass through the interior of a box?
function segHitsBox(a, b, bx) {
  const L = bx.x + 0.5, R = bx.x + bx.w - 0.5, T = bx.y + 0.5, B = bx.y + bx.h - 0.5;
  if (a.y === b.y) {
    const lo = Math.min(a.x, b.x), hi = Math.max(a.x, b.x);
    return a.y > T && a.y < B && hi > L && lo < R;
  }
  const lo = Math.min(a.y, b.y), hi = Math.max(a.y, b.y);
  return a.x > L && a.x < R && hi > T && lo < B;
}

function check(route, boxes, e) {
  expect(route[0]).toEqual(e.from);
  expect(route[route.length - 1]).toEqual(e.to);
  for (let k = 0; k < route.length - 1; k++) {
    const a = route[k], b = route[k + 1];
    expect(a.x === b.x || a.y === b.y).toBe(true); // orthogonal
    for (const bx of boxes) expect(segHitsBox(a, b, bx)).toBe(false);
  }
}

// A HELP_DESK_2222-like layout: menu → three branches, many lines into Hangup.
function sampleFlow() {
  const menu = box('menu', 100, 60, 260), rest = box('rest', 100, 380, 300), qwait = box('qwait', 480, 60, 260);
  const say1 = box('say1', 480, 400), qcheck = box('qcheck', 480, 600, 420), t1 = box('t1', 860, 60, 110);
  const t2 = box('t2', 860, 270, 110), say2 = box('say2', 860, 680), hang = box('hang', 1220, 460, 110);
  const boxes = [menu, rest, qwait, say1, qcheck, t1, t2, say2, hang];
  const edges = [
    edge('e1', menu, 0, t1), edge('e2', menu, 1, rest), edge('e3', menu, 2, qwait), edge('e4', menu, 3, hang),
    edge('e5', qwait, 0, t1), edge('e6', qwait, 1, hang), edge('e7', qwait, 2, hang), edge('e8', qwait, 3, hang),
    edge('e9', rest, 0, say1), edge('e10', rest, 1, hang), edge('e11', rest, 2, hang), edge('e12', rest, 3, t2),
    edge('e13', say1, 0, qcheck), edge('e14', qcheck, 0, t2), edge('e15', qcheck, 1, say2), edge('e16', qcheck, 2, say2),
    edge('e17', qcheck, 5, hang), edge('e18', qcheck, 7, t2), edge('e19', say2, 0, hang),
  ];
  return { boxes, edges };
}

describe('edgeRouting.routeEdges', () => {
  it('routes a forward edge with right angles only, from port to input', () => {
    const a = box('a', 0, 0), b = box('b', 500, 200);
    const e = edge('e', a, 0, b);
    const r = routeEdges([a, b], [e]).get('e');
    check(r, [a, b], e);
    expect(r.length).toBeLessThanOrEqual(4); // at most two bends
  });

  it('goes around a node that sits between source and target', () => {
    const a = box('a', 0, 0), mid = box('mid', 400, -40, 260), b = box('b', 800, 0);
    const e = edge('e', a, 0, b);
    const r = routeEdges([a, mid, b], [e]).get('e');
    check(r, [a, mid, b], e);
  });

  it('routes a backward link (retry loop) around the nodes', () => {
    const a = box('a', 0, 0), b = box('b', 500, 0);
    const e = edge('back', b, 0, a);
    const r = routeEdges([a, b], [e]).get('back');
    check(r, [a, b], e);
  });

  it('never crosses a node in a realistic flow', () => {
    const { boxes, edges } = sampleFlow();
    const routes = routeEdges(boxes, edges);
    for (const e of edges) check(routes.get(e.id), boxes, e);
  });

  it('is deterministic', () => {
    const { boxes, edges } = sampleFlow();
    expect(JSON.stringify([...routeEdges(boxes, edges)])).toBe(JSON.stringify([...routeEdges(boxes, edges)]));
  });

  it('keeps clear of every node by the margin where it runs beside it', () => {
    const { boxes, edges } = sampleFlow();
    const inflated = boxes.map(b => ({ ...b, x: b.x - ROUTE_MARGIN + 3, y: b.y - ROUTE_MARGIN + 3, w: b.w + 2 * ROUTE_MARGIN - 6, h: b.h + 2 * ROUTE_MARGIN - 6 }));
    for (const [id, r] of routeEdges(boxes, edges)) {
      // Skip the port stub and the input stub: those touch their own nodes by design.
      for (let k = 1; k < r.length - 2; k++) for (const bx of inflated) expect(segHitsBox(r[k], r[k + 1], bx), id).toBe(false);
    }
  });

  it('returns nothing for no edges and survives overlapping nodes', () => {
    expect(routeEdges([], []).size).toBe(0);
    const a = box('a', 0, 0), b = box('b', 10, 10);
    const r = routeEdges([a, b], [edge('e', a, 0, b)]).get('e');
    expect(r.length).toBeGreaterThanOrEqual(2);
  });

  it('is fast enough to re-route a HELP_DESK-size flow on every drag frame', () => {
    const { boxes, edges } = sampleFlow();
    routeEdges(boxes, edges);
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) routeEdges(boxes, edges);
    expect((performance.now() - t0) / 10).toBeLessThan(60); // ~5 ms on a laptop
  });

  it('routes every line of a large flow (60 nodes, 120 lines)', () => {
    const boxes = [];
    for (let i = 0; i < 60; i++) boxes.push(box('n' + i, (i % 10) * 380, Math.floor(i / 10) * 360, 140 + (i % 4) * 38));
    const edges = [];
    for (let i = 0; i < 60; i++) {
      edges.push(edge(`a${i}`, boxes[i], 0, boxes[(i + 1) % 60]));
      edges.push(edge(`b${i}`, boxes[i], 1, boxes[(i * 7 + 3) % 60]));
    }
    const routes = routeEdges(boxes, edges);
    expect(routes.size).toBe(120);
    for (const e of edges) {
      const r = routes.get(e.id);
      expect(r[0]).toEqual(e.from);
      expect(r[r.length - 1]).toEqual(e.to);
    }
  });
});

describe('edgeRouting.roundedPath', () => {
  it('draws straight lines and rounded corners', () => {
    expect(roundedPath([{ x: 0, y: 0 }, { x: 10, y: 0 }])).toBe('M 0 0 L 10 0');
    const d = roundedPath([{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }], 8);
    expect(d).toContain('Q 40 0');
    expect(roundedPath([])).toBe('');
  });
});

describe('edgeRouting.placeLabels', () => {
  it('never lets two shown labels overlap each other or a node', () => {
    const { boxes, edges } = sampleFlow();
    const routes = routeEdges(boxes, edges);
    const items = edges.map(e => ({ id: e.id, label: `Label ${e.id}` }));
    const labels = placeLabels(routes, items, boxes);
    const shown = [...labels.values()].filter(l => !l.hoverOnly);
    expect(shown.length).toBeGreaterThan(0);
    const ov = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    for (let i = 0; i < shown.length; i++) {
      for (let j = i + 1; j < shown.length; j++) expect(ov(shown[i], shown[j])).toBe(false);
      for (const b of boxes) expect(ov(shown[i], b)).toBe(false);
    }
  });

  it('skips edges without a label', () => {
    const a = box('a', 0, 0), b = box('b', 500, 0);
    const routes = routeEdges([a, b], [edge('e', a, 0, b)]);
    expect(placeLabels(routes, [{ id: 'e', label: '' }], [a, b]).size).toBe(0);
  });
});
