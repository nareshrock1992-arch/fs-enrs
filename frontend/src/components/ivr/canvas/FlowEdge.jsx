import { elbow, roundedPath } from './edgeRouting.js';

/**
 * FlowEdge — one right-angled connection line (path from edgeRouting.js).
 * Rendered inside the SVG overlay that sits on top of the canvas div.
 *
 * Props:
 *   d              — SVG path (rounded orthogonal route)
 *   color          — stroke colour while active (the source node's accent)
 *   active         — hovered / traced: thicker, coloured
 *   dimmed         — another path is being traced: fade this one
 *   markerId       — arrowhead marker id (neutral or accent)
 *   onDoubleClick  — disconnect handler
 *   onHoverChange  — (bool) pointer enters / leaves the line
 */
export default function FlowEdge({ d, color, active = false, dimmed = false, markerId, onDoubleClick, onHoverChange }) {
  return (
    <g
      onDoubleClick={onDoubleClick}
      onPointerEnter={() => onHoverChange?.(true)}
      onPointerLeave={() => onHoverChange?.(false)}
      style={{ cursor: onDoubleClick ? 'pointer' : 'default' }}
    >
      {/* Wider invisible hit area */}
      <path d={d} stroke="transparent" strokeWidth={14} fill="none" style={{ pointerEvents: 'stroke' }} />
      {/* Visible line: neutral at rest, the node's colour when traced */}
      <path
        d={d}
        fill="none"
        strokeWidth={active ? 2.4 : 1.6}
        strokeLinejoin="round"
        markerEnd={`url(#${markerId})`}
        opacity={dimmed ? 0.22 : 1}
        style={{ stroke: active ? color : 'rgb(var(--canvas-edge))', pointerEvents: 'none', transition: 'opacity 120ms' }}
      />
    </g>
  );
}

/**
 * EdgeLabel — the outcome name as a pill on its line. Drawn after all lines so
 * pills sit on top. Positions come from edgeRouting.placeLabels (never
 * overlapping a node or another pill).
 */
export function EdgeLabel({ text, box, color, active = false, dimmed = false }) {
  return (
    <g style={{ pointerEvents: 'none' }} opacity={dimmed ? 0.3 : 1}>
      <rect
        x={box.x} y={box.y} width={box.w} height={box.h} rx={box.h / 2}
        strokeWidth={1}
        style={{ fill: 'rgb(var(--node-surface))', stroke: active ? color : 'rgb(var(--node-row-border))' }}
      />
      <text
        x={box.cx} y={box.cy} dy="0.35em" textAnchor="middle" fontSize={12} fontWeight={500}
        style={{ fill: active ? color : 'rgb(var(--text-secondary))', userSelect: 'none' }}
      >
        {text}
      </text>
    </g>
  );
}

/**
 * DraftEdge — the in-progress line drawn while dragging a new connection.
 */
export function DraftEdge({ fromX, fromY, toX, toY }) {
  const d = roundedPath(elbow({ x: fromX, y: fromY }, { x: toX, y: toY }), 8);
  return (
    <path
      d={d}
      fill="none"
      strokeWidth={1.8}
      strokeDasharray="6 4"
      style={{ stroke: 'rgb(var(--brand))', pointerEvents: 'none' }}
    />
  );
}
