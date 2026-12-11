// "Tidy up" layout for the IVR canvas — positions only.
//
// Lays the flow out left to right in columns, the way Zoom's flow editor
// reads: the start step on the left, each step's outcomes to its right in the
// order of its outcome rows, and a step that has a single next step sits on
// the same line as the row it hangs from, so most lines are straight.
//
// It only returns new { x, y } per node. Nothing about the call flow changes
// (no node, port, edge or config is touched), and the caller makes it
// undoable like any other edit.

export const COL_GAP = 110;  // horizontal space between columns (room for line labels)
export const ROW_GAP = 28;   // vertical space between cards in one column

export function autoLayout({
  nodes, edges, entryNodeId,
  portOrder = () => [],       // node → its output port keys, top to bottom
  portOffset = () => 0,       // (node, portKey) → y of that port's dot, node-local
  inputOffset = 21,           // y where lines enter a card, node-local
  heightOf = () => 100,       // node → rendered height
  width = 220,
  colGap = COL_GAP,
  rowGap = ROW_GAP,
}) {
  const ids = Object.keys(nodes || {});
  if (ids.length === 0) return {};

  // Outgoing edges per node, in outcome-row order.
  const out = new Map(ids.map(id => [id, []]));
  const incoming = new Map(ids.map(id => [id, 0]));
  for (const e of edges || []) {
    if (!nodes[e.from] || !nodes[e.to] || e.from === e.to) continue;
    out.get(e.from).push(e);
    incoming.set(e.to, incoming.get(e.to) + 1);
  }
  for (const id of ids) {
    const order = portOrder(nodes[id]) || [];
    out.get(id).sort((a, b) => rankOf(order, a.fromPort) - rankOf(order, b.fromPort));
  }

  // Roots: the start step first, then steps nothing leads to (top-left first),
  // then anything left over (only reachable through a loop).
  const byPosition = (a, b) => (nodes[a].x - nodes[b].x) || (nodes[a].y - nodes[b].y);
  const roots = [];
  if (entryNodeId && nodes[entryNodeId]) roots.push(entryNodeId);
  roots.push(...ids.filter(id => id !== entryNodeId && incoming.get(id) === 0).sort(byPosition));

  // DFS: preorder (vertical order), tree parent (what a step lines up with)
  // and back edges (loops — ignored for columns so a "try again" line does not
  // push the whole flow to the right).
  const pre = new Map();
  const parent = new Map();     // id → { from, port }
  const state = new Map();      // 1 = on stack, 2 = done
  const back = new Set();
  const visit = (root) => {
    if (state.has(root)) return;
    const stack = [{ id: root, i: 0 }];
    state.set(root, 1); pre.set(root, pre.size);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const list = out.get(top.id);
      if (top.i >= list.length) { state.set(top.id, 2); stack.pop(); continue; }
      const e = list[top.i++];
      const s = state.get(e.to);
      if (s === 1) { back.add(e); continue; }
      if (s === 2) continue;
      state.set(e.to, 1); pre.set(e.to, pre.size);
      parent.set(e.to, { from: top.id, port: e.fromPort });
      stack.push({ id: e.to, i: 0 });
    }
  };
  roots.forEach(visit);
  ids.slice().sort(byPosition).forEach(visit);

  // Column = longest path over forward edges (Kahn's order on the DAG).
  const indeg = new Map(ids.map(id => [id, 0]));
  for (const list of out.values()) for (const e of list) if (!back.has(e)) indeg.set(e.to, indeg.get(e.to) + 1);
  const col = new Map(ids.map(id => [id, 0]));
  const queue = ids.filter(id => indeg.get(id) === 0).sort((a, b) => pre.get(a) - pre.get(b));
  while (queue.length) {
    const id = queue.shift();
    for (const e of out.get(id)) {
      if (back.has(e)) continue;
      col.set(e.to, Math.max(col.get(e.to), col.get(id) + 1));
      indeg.set(e.to, indeg.get(e.to) - 1);
      if (indeg.get(e.to) === 0) queue.push(e.to);
    }
  }

  // Place column by column. Each step tries to sit level with the row it hangs
  // from; if that spot is taken it goes just below the previous card.
  const anchor = nodes[roots[0]] || nodes[ids[0]];
  const x0 = Math.round(anchor.x), y0 = Math.round(anchor.y);
  const columns = [];
  for (const id of ids) (columns[col.get(id)] ||= []).push(id);
  const pos = {};
  columns.forEach((list, c) => {
    if (!list) return;
    list.sort((a, b) => pre.get(a) - pre.get(b));
    let cursor = -Infinity;
    for (const id of list) {
      const p = parent.get(id);
      let want = y0;
      if (p && pos[p.from]) want = pos[p.from].y + portOffset(nodes[p.from], p.port) - inputOffset;
      else if (cursor > -Infinity) want = cursor;
      const y = Math.max(want, cursor);
      pos[id] = { x: x0 + c * (width + colGap), y: Math.round(y) };
      cursor = y + heightOf(nodes[id]) + rowGap;
    }
  });
  return pos;
}

function rankOf(order, key) {
  const i = order.indexOf(key);
  return i === -1 ? order.length : i;
}
