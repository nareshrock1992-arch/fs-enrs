// Orthogonal edge router for the IVR canvas — PRESENTATION ONLY.
//
// Given node boxes and edge end points (output port → input anchor), it returns
// a right-angled polyline per edge that:
//   - never passes through a node box (boxes are inflated by `margin`),
//   - prefers few bends and short length,
//   - lets edges to the SAME target share a trunk (cheaper), and keeps edges to
//     DIFFERENT targets apart (dearer to share, dearer to cross),
//   - spreads parallel segments of different targets into separate lanes.
//
// It never changes nodes, edges, ports or anything that is saved: the result is
// only used to draw lines. Approach: A* over a sparse "orthogonal visibility"
// grid built from node borders, port rows and the gaps between them.

export const ROUTE_MARGIN = 16;  // clearance kept around every node box
export const ROUTE_STUB   = 22;  // straight run out of a port / into an input

const BEND_COST   = 40;   // per 90° turn
const CROSS_COST  = 22;   // crossing a line that goes somewhere else
const SHARE_MULT  = 0.45; // running on a trunk to the same target
const CLASH_MULT  = 2.2;  // running on a line to another target
const LANE_GAP    = 8;    // spacing between parallel lanes
const MAX_POPS    = 250000;

const round2 = v => Math.round(v * 2) / 2;

function sortedUnique(values) {
  const a = values.map(round2).sort((p, q) => p - q);
  return a.filter((v, i) => i === 0 || v !== a[i - 1]);
}

// Add the middle of every wide gap so lines can run centred between nodes.
function withMidpoints(a, minGap = 24) {
  const out = [];
  a.forEach((v, i) => {
    out.push(v);
    if (i < a.length - 1 && a[i + 1] - v > minGap) out.push(round2((v + a[i + 1]) / 2));
  });
  return out;
}

// First index with arr[i] > v.
function upperBound(arr, v) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= v) lo = m + 1; else hi = m; }
  return lo;
}
// First index with arr[i] >= v.
function lowerBound(arr, v) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; }
  return lo;
}

function simplify(points) {
  const p = points.filter((q, i) => i === 0 || q.x !== points[i - 1].x || q.y !== points[i - 1].y);
  if (p.length < 3) return p.map(q => ({ ...q }));
  const out = [p[0]];
  for (let i = 1; i < p.length - 1; i++) {
    const a = out[out.length - 1], b = p[i], c = p[i + 1];
    if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) continue;
    out.push(b);
  }
  out.push(p[p.length - 1]);
  return out.map(q => ({ ...q }));
}

// Simple right-angled route without obstacle avoidance: the fallback when no
// clean route exists, and the quick route for a node being dragged on a big flow.
export function elbow(s, t, stub = ROUTE_STUB) {
  if (t.x - s.x >= 2 * stub) {
    const mx = round2((s.x + t.x) / 2);
    return simplify([s, { x: mx, y: s.y }, { x: mx, y: t.y }, t]);
  }
  const y = round2(Math.max(s.y, t.y) + 48);
  return simplify([s, { x: s.x + stub, y: s.y }, { x: s.x + stub, y }, { x: t.x - stub, y }, { x: t.x - stub, y: t.y }, t]);
}

// Tiny binary min-heap on parallel arrays (cost, state).
function makeHeap() {
  const cost = [], state = [];
  return {
    get size() { return cost.length; },
    push(c, s) {
      cost.push(c); state.push(s);
      let i = cost.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (cost[p] <= cost[i]) break;
        [cost[p], cost[i]] = [cost[i], cost[p]]; [state[p], state[i]] = [state[i], state[p]];
        i = p;
      }
    },
    pop() {
      const c = cost[0], s = state[0];
      const lc = cost.pop(), ls = state.pop();
      if (cost.length) {
        cost[0] = lc; state[0] = ls;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1; let m = i;
          if (l < cost.length && cost[l] < cost[m]) m = l;
          if (r < cost.length && cost[r] < cost[m]) m = r;
          if (m === i) break;
          [cost[m], cost[i]] = [cost[i], cost[m]]; [state[m], state[i]] = [state[i], state[m]];
          i = m;
        }
      }
      return [c, s];
    },
  };
}

/**
 * Route every edge.
 * @param {Array<{id:string,x:number,y:number,w:number,h:number}>} boxes  node boxes (canvas coords)
 * @param {Array<{id:string,from:{x,y},to:{x,y},target:string}>} edges   from = output port, to = input anchor
 * @returns {Map<string, Array<{x:number,y:number}>>} polyline per edge id (first point = port, last = input)
 */
export function routeEdges(boxes, edges, opts = {}) {
  const M = opts.margin ?? ROUTE_MARGIN;
  const STUB = opts.stub ?? ROUTE_STUB;
  const result = new Map();
  if (!edges.length) return result;

  // ── Grid lines ──────────────────────────────────────────────────────────
  const xs = [], ys = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of boxes) {
    xs.push(b.x - M, b.x + b.w + M); ys.push(b.y - M, b.y + b.h + M);
    minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h);
  }
  for (const e of edges) {
    xs.push(e.from.x + STUB, e.to.x - STUB); ys.push(e.from.y, e.to.y);
    minX = Math.min(minX, e.from.x, e.to.x); maxX = Math.max(maxX, e.from.x, e.to.x);
    minY = Math.min(minY, e.from.y, e.to.y); maxY = Math.max(maxY, e.from.y, e.to.y);
  }
  xs.push(minX - 4 * M, maxX + 4 * M); ys.push(minY - 4 * M, maxY + 4 * M);
  const X = withMidpoints(sortedUnique(xs));
  const Y = withMidpoints(sortedUnique(ys));
  const nyG = Y.length;
  const gid = (gi, gj) => gi * nyG + gj;
  const SEG = 2 ** 21; // > max global point id for any realistic canvas

  const segUse = new Map(); // global segment key → Set(target)
  const ptUse  = new Map(); // global point id → { h:Set(target), v:Set(target) }
  const DI = [1, -1, 0, 0], DJ = [0, 0, 1, -1]; // E, W, S, N

  // A* inside a window around the edge's two ends (keeps every search small,
  // so the whole flow re-routes while a node is being dragged).
  function search(e, pad) {
    const s = e.from, t = e.to;
    const wx0 = Math.min(s.x, t.x) - pad, wx1 = Math.max(s.x, t.x) + pad;
    const wy0 = Math.min(s.y, t.y) - pad, wy1 = Math.max(s.y, t.y) + pad;
    const i0 = lowerBound(X, wx0), i1 = upperBound(X, wx1) - 1;
    const j0 = lowerBound(Y, wy0), j1 = upperBound(Y, wy1) - 1;
    const nx = i1 - i0 + 1, ny = j1 - j0 + 1;
    if (nx < 2 || ny < 1) return null;
    const LX = X.slice(i0, i1 + 1), LY = Y.slice(j0, j1 + 1);
    const MX = LX.slice(0, -1).map((v, i) => (v + LX[i + 1]) / 2);
    const MY = LY.slice(0, -1).map((v, j) => (v + LY[j + 1]) / 2);
    const N = nx * ny;
    const ptBlocked = new Uint8Array(N), hBlocked = new Uint8Array(N), vBlocked = new Uint8Array(N);
    for (const b of boxes) {
      const L = b.x - M + 0.5, R = b.x + b.w + M - 0.5, T = b.y - M + 0.5, B = b.y + b.h + M - 0.5;
      if (R < LX[0] || L > LX[nx - 1] || B < LY[0] || T > LY[ny - 1]) continue;
      const a0 = upperBound(LX, L), a1 = lowerBound(LX, R) - 1;
      const b0 = upperBound(LY, T), b1 = lowerBound(LY, B) - 1;
      const m0 = upperBound(MX, L), m1 = lowerBound(MX, R) - 1;
      const n0 = upperBound(MY, T), n1 = lowerBound(MY, B) - 1;
      for (let i = a0; i <= a1; i++) for (let j = b0; j <= b1; j++) ptBlocked[i * ny + j] = 1;
      for (let i = m0; i <= m1; i++) for (let j = b0; j <= b1; j++) hBlocked[i * ny + j] = 1;
      for (let i = a0; i <= a1; i++) for (let j = n0; j <= n1; j++) vBlocked[i * ny + j] = 1;
    }
    const si = lowerBound(LX, round2(s.x + STUB)), sj = lowerBound(LY, round2(s.y));
    const ti = lowerBound(LX, round2(t.x - STUB)), tj = lowerBound(LY, round2(t.y));
    if (si >= nx || ti >= nx || sj >= ny || tj >= ny) return null;
    const goalId = ti * ny + tj;
    const dist = new Float64Array(N * 4).fill(Infinity), prev = new Int32Array(N * 4).fill(-1);
    const heap = makeHeap();
    const st0 = (si * ny + sj) * 4; // facing East
    dist[st0] = 0;
    heap.push(Math.abs(LX[ti] - LX[si]) + Math.abs(LY[tj] - LY[sj]), st0);
    let goal = -1, pops = 0;
    while (heap.size && pops++ < MAX_POPS) {
      const [, st] = heap.pop();
      const id = st >> 2, d = st & 3, c = dist[st];
      const i = (id / ny) | 0, j = id - i * ny;
      if (id === goalId && d === 0) { goal = st; break; }
      const g = gid(i0 + i, j0 + j);
      for (let nd = 0; nd < 4; nd++) {
        if ((d ^ 1) === nd) continue; // no U-turns
        const ni = i + DI[nd], nj = j + DJ[nd];
        if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
        const nid = ni * ny + nj;
        const segBlocked = nd === 0 ? hBlocked[id] : nd === 1 ? hBlocked[nid] : nd === 2 ? vBlocked[id] : vBlocked[nid];
        if (segBlocked) continue;
        if (ptBlocked[nid] && nid !== goalId) continue;
        const ng = gid(i0 + ni, j0 + nj);
        const len = Math.abs(LX[ni] - LX[i]) + Math.abs(LY[nj] - LY[j]);
        const used = segUse.get(g < ng ? g * SEG + ng : ng * SEG + g);
        let mult = 1;
        if (used) {
          let other = false;
          for (const x of used) if (x !== e.target) { other = true; break; }
          mult = other ? CLASH_MULT : SHARE_MULT;
        }
        let cross = 0;
        const pu = ptUse.get(ng);
        if (pu) {
          const perp = nd < 2 ? pu.v : pu.h;
          for (const x of perp) if (x !== e.target) { cross = CROSS_COST; break; }
        }
        const nc = c + len * mult + (nd !== d ? BEND_COST : 0) + cross;
        const ns = nid * 4 + nd;
        if (nc < dist[ns]) {
          dist[ns] = nc; prev[ns] = st;
          heap.push(nc + Math.abs(LX[ti] - LX[ni]) + Math.abs(LY[tj] - LY[nj]), ns);
        }
      }
    }
    if (goal < 0) return null;
    const chain = [];
    for (let st = goal; st >= 0; st = prev[st]) {
      const id = st >> 2, i = (id / ny) | 0;
      chain.push({ gi: i0 + i, gj: j0 + (id - i * ny) });
    }
    return chain.reverse();
  }

  const order = edges.map((e, k) => k).sort((a, b) => {
    const d = k => Math.abs(edges[k].from.x - edges[k].to.x) + Math.abs(edges[k].from.y - edges[k].to.y);
    return d(a) - d(b) || String(edges[a].id).localeCompare(String(edges[b].id));
  });

  for (const k of order) {
    const e = edges[k];
    const chain = search(e, 6 * M + 140) || search(e, 40 * M + 600);
    if (!chain) { result.set(e.id, elbow(e.from, e.to, STUB)); continue; }
    for (let q = 1; q < chain.length; q++) {
      const a = gid(chain[q - 1].gi, chain[q - 1].gj), b = gid(chain[q].gi, chain[q].gj);
      const key = a < b ? a * SEG + b : b * SEG + a;
      if (!segUse.has(key)) segUse.set(key, new Set());
      segUse.get(key).add(e.target);
      const horizontal = chain[q - 1].gi !== chain[q].gi;
      for (const p of [a, b]) {
        if (!ptUse.has(p)) ptUse.set(p, { h: new Set(), v: new Set() });
        ptUse.get(p)[horizontal ? 'h' : 'v'].add(e.target);
      }
    }
    const pts = [{ x: e.from.x, y: e.from.y }, ...chain.map(c => ({ x: X[c.gi], y: Y[c.gj] })), { x: e.to.x, y: e.to.y }];
    result.set(e.id, simplify(pts));
  }

  nudgeLanes(result, edges);
  return result;
}

// Spread overlapping parallel segments that lead to different targets into
// separate lanes. The first and last segment (port stub / input stub) stay put.
function nudgeLanes(routes, edges) {
  const byId = new Map(edges.map(e => [e.id, e]));
  const groups = new Map();
  for (const [id, P] of routes) {
    for (let k = 1; k < P.length - 2; k++) {
      const a = P[k], b = P[k + 1], v = a.x === b.x;
      const seg = { id, k, v, c: v ? a.x : a.y, lo: Math.min(v ? a.y : a.x, v ? b.y : b.x), hi: Math.max(v ? a.y : a.x, v ? b.y : b.x) };
      const key = (v ? 'v' : 'h') + seg.c;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(seg);
    }
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.lo - b.lo);
    const clusters = [];
    let cur = null, end = -Infinity;
    for (const sg of list) {
      if (!cur || sg.lo > end - 0.5) { cur = []; clusters.push(cur); end = sg.hi; } else end = Math.max(end, sg.hi);
      cur.push(sg);
    }
    for (const cl of clusters) {
      const targets = [...new Set(cl.map(sg => byId.get(sg.id).target))];
      if (targets.length < 2) continue;
      const anchor = tg => {
        const e = edges.find(x => x.target === tg);
        return cl[0].v ? e.to.y : e.to.x;
      };
      targets.sort((a, b) => anchor(a) - anchor(b) || String(a).localeCompare(String(b)));
      const gap = Math.min(LANE_GAP, 26 / (targets.length - 1));
      for (const sg of cl) {
        const off = (targets.indexOf(byId.get(sg.id).target) - (targets.length - 1) / 2) * gap;
        const P = routes.get(sg.id);
        if (sg.v) { P[sg.k].x += off; P[sg.k + 1].x += off; } else { P[sg.k].y += off; P[sg.k + 1].y += off; }
      }
    }
  }
}

// SVG path with small rounded corners.
export function roundedPath(points, radius = 8) {
  if (!points?.length) return '';
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1];
    const l1 = Math.hypot(b.x - a.x, b.y - a.y), l2 = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(radius, l1 / 2, l2 / 2);
    if (!r) { d += ` L ${b.x} ${b.y}`; continue; }
    const p1 = { x: b.x - ((b.x - a.x) / l1) * r, y: b.y - ((b.y - a.y) / l1) * r };
    const p2 = { x: b.x + ((c.x - b.x) / l2) * r, y: b.y + ((c.y - b.y) / l2) * r };
    d += ` L ${p1.x} ${p1.y} Q ${b.x} ${b.y} ${p2.x} ${p2.y}`;
  }
  const z = points[points.length - 1];
  return `${d} L ${z.x} ${z.y}`;
}

const overlapArea = (a, b) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/**
 * Place a label pill on each labelled route so that no pill overlaps a node or
 * another pill, and at most one other line passes under it. Labels with no
 * free spot get `hoverOnly: true` (drawn only while that line is hovered).
 * @param {Map<string, Array<{x,y}>>} routes
 * @param {Array<{id:string,label:string}>} items   in drawing order
 * @param {Array<{x,y,w,h}>} boxes
 * @param {{height?:number, measure?:(text:string)=>number}} opts
 * @returns {Map<string,{x,y,w,h,cx,cy,hoverOnly:boolean}>}
 */
export function placeLabels(routes, items, boxes, opts = {}) {
  const H = opts.height ?? 22;
  const measure = opts.measure ?? (txt => String(txt).length * 6.6);
  const nodeRects = boxes.map(b => ({ x: b.x - 4, y: b.y - 4, w: b.w + 8, h: b.h + 8 }));
  const placed = [];
  const out = new Map();
  const lineHits = (rc, self) => {
    let n = 0;
    for (const [id, P] of routes) {
      if (id === self) continue;
      for (let k = 0; k < P.length - 1; k++) {
        const a = P[k], b = P[k + 1];
        if (Math.max(a.x, b.x) >= rc.x && Math.min(a.x, b.x) <= rc.x + rc.w &&
            Math.max(a.y, b.y) >= rc.y && Math.min(a.y, b.y) <= rc.y + rc.h) n++;
      }
    }
    return n;
  };
  for (const { id, label } of items) {
    const P = routes.get(id);
    if (!label || !P || P.length < 2) continue;
    const w = Math.ceil(measure(label)) + 18;
    let best = null, along = 0;
    for (let k = 0; k < P.length - 1; k++) {
      const a = P[k], b = P[k + 1], horiz = a.y === b.y;
      const L = Math.hypot(b.x - a.x, b.y - a.y), need = horiz ? w : H;
      for (let t = (k === 0 ? 10 : 6) + need / 2; t <= L - need / 2 - 6; t += 8) {
        const cx = a.x + ((b.x - a.x) * t) / L, cy = a.y + ((b.y - a.y) * t) / L;
        const rc = { x: cx - w / 2, y: cy - H / 2, w, h: H };
        if (nodeRects.some(n => overlapArea(rc, n) > 0) || placed.some(p => overlapArea(rc, p) > 0)) continue;
        const hits = lineHits(rc, id);
        if (hits > 1) continue;
        const score = hits * 150 - Math.min(L, 360) * 0.5 + Math.abs(t - L / 2) * 0.15 + (horiz ? 0 : 90) + (along + t) * 0.04;
        if (!best || score < best.score) best = { score, ...rc, cx, cy };
      }
      along += L;
    }
    if (best) {
      placed.push(best);
      out.set(id, { x: best.x, y: best.y, w, h: H, cx: best.cx, cy: best.cy, hoverOnly: false });
    } else {
      // Longest segment's middle — only shown while hovering this line.
      let k = 0, longest = -1;
      for (let q = 0; q < P.length - 1; q++) {
        const L = Math.hypot(P[q + 1].x - P[q].x, P[q + 1].y - P[q].y);
        if (L > longest) { longest = L; k = q; }
      }
      const cx = (P[k].x + P[k + 1].x) / 2, cy = (P[k].y + P[k + 1].y) / 2;
      out.set(id, { x: cx - w / 2, y: cy - H / 2, w, h: H, cx, cy, hoverOnly: true });
    }
  }
  return out;
}
