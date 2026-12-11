// Single source of truth for node geometry, shared by FlowNode (rendering) and
// FlowCanvas (edge/port anchor math). Keeping both in lockstep guarantees edges
// stay attached to the exact centre of each rendered port dot.
//
// Layout (px, node-local, top-left origin):
//   [ HEADER_H ........... type line (icon + type) over the step's name ]
//   [ summary ............ 0, 1 or 2 lines — only as tall as its text ]
//   [ PORT_ROW_H ......... one output row per port (dot centred) ]
//   ...
//   [ BOTTOM_PAD ]
//
// Compact sizes (Dec 2026, "Zoom-like" pass): the card is narrower and an
// empty summary no longer reserves blank space, so flows fit more on screen
// at 100% zoom while titles (14px) and outcome names (12.5px) stay readable.
export const NODE_WIDTH     = 220;
export const TYPE_ROW_H     = 20;   // small grey "type" line at the top of the card
export const TITLE_ROW_H    = 30;   // the step's name (lines arrive here)
export const HEADER_H       = TYPE_ROW_H + TITLE_ROW_H;
export const SUMMARY_LINE_H = 18;
export const SUMMARY_PAD    = 8;    // top + bottom padding when there is a summary
export const PORT_ROW_H     = 30;
export const BOTTOM_PAD     = 6;
export const PORT_INSET     = 0;    // dot centre sits on the node's right edge
export const INPUT_Y        = TYPE_ROW_H + TITLE_ROW_H / 2; // lines arrive at the name row (node-local y)

// Height of the summary block for a given number of summary lines (0–2).
export function summaryHeight(lines = 0) {
  const n = Math.max(0, Math.min(2, lines || 0));
  return n === 0 ? 0 : n * SUMMARY_LINE_H + SUMMARY_PAD;
}

// Top of the first port row (node-local y).
export function portTop(summaryLines = 0) {
  return HEADER_H + summaryHeight(summaryLines);
}

// Back-compat constants (a node with a one-line summary).
export const SUMMARY_H = summaryHeight(1);
export const PORT_TOP  = portTop(1);

// Vertical centre of the i-th output port (node-local y).
export function portCenterY(index, summaryLines = 1) {
  return portTop(summaryLines) + Math.max(0, index) * PORT_ROW_H + PORT_ROW_H / 2;
}

// Total node height for a given port count (nodes grow with their outputs).
export function nodeHeight(portCount, summaryLines = 1) {
  const n = Math.max(0, portCount || 0);
  return portTop(summaryLines) + (n > 0 ? n * PORT_ROW_H + BOTTOM_PAD : BOTTOM_PAD);
}

// Back-compat default (nodes with a single output). Real height is per-node.
export const NODE_HEIGHT = nodeHeight(1);
