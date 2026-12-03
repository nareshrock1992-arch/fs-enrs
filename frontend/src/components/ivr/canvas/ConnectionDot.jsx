import { PORT_INSET } from './nodeGeometry.js';

// One output row: the outcome name in its own bordered box, and a connection
// dot whose CENTRE sits PORT_INSET px left of the node's right edge (0 = on the
// edge), matching the edge anchor math in FlowCanvas.portPosition. The visible
// dot stays small; the interactive hit area is much larger so ports are easy to
// grab. `active` = a line from this row is hovered (row takes the node colour).
export default function ConnectionDot({ portKey, label, color = '#2563EB', connected, active, onDragStart }) {
  return (
    <div className="relative h-full select-none">
      {/* Boxed row */}
      <span
        aria-hidden
        className="absolute rounded-lg pointer-events-none"
        style={{
          left: 12, right: 12, top: 4, bottom: 4,
          border: `1px solid ${active ? color : 'rgb(var(--node-row-border))'}`,
          background: active ? `${color}14` : 'rgb(var(--node-row-bg))',
          transition: 'border-color 120ms, background 120ms',
        }}
      />
      {/* Short stub from the row box to the dot */}
      <span
        aria-hidden
        className="absolute pointer-events-none"
        style={{
          right: PORT_INSET + 6, width: 6, top: '50%',
          borderTop: `1.5px solid ${connected ? color : 'rgb(var(--node-row-border))'}`,
        }}
      />
      {/* Outcome name */}
      <span
        className="absolute top-1/2 -translate-y-1/2 text-[13px] truncate leading-tight text-left"
        style={{
          left: 24, right: PORT_INSET + 22,
          color: active ? color : 'rgb(var(--text-primary))',
          fontWeight: active ? 600 : 450,
        }}
        title={label}
      >
        {label}
      </span>

      {/* Large invisible hit target (easy to grab) */}
      <div
        onPointerDown={(e) => { e.stopPropagation(); onDragStart?.(portKey); }}
        title={`Drag to connect: ${label}`}
        className="absolute top-1/2 cursor-crosshair group"
        style={{ right: PORT_INSET, transform: 'translate(50%, -50%)', width: 28, height: 28,
                 display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      >
        {/* Visible dot */}
        <span
          className="rounded-full transition-transform group-hover:scale-125"
          style={{
            width: 12, height: 12,
            background: connected ? color : 'rgb(var(--node-surface))',
            border: `2px solid ${color}`,
            boxShadow: active ? `0 0 0 4px ${color}33` : 'none',
          }}
        />
      </div>
    </div>
  );
}
