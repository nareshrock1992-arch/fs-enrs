import { useRef, useState } from 'react';
import { Trash2, Copy, AlertTriangle, XCircle } from 'lucide-react';
import { useDrag } from '../../../hooks/useDrag.js';
import { useNodeTypes } from '../../../hooks/useNodeTypes.js';
import { getPortsForNode } from './nodePorts.js';
import { nodeSubtitleLines } from './nodeSubtitle.js';
import { nodeHeaderParts } from './nodeIdentity.js';
import { menuExitLabel } from '../panels/menu/menuModel.js';
import { nodeStyle, NODE_TEXT } from './nodeStyle.js';
import {
  NODE_WIDTH, TYPE_ROW_H, TITLE_ROW_H, PORT_ROW_H, portTop, summaryHeight, nodeHeight,
} from './nodeGeometry.js';
import ConnectionDot from './ConnectionDot.jsx';

// Re-export geometry so existing importers (FlowCanvas) keep working.
export { NODE_WIDTH } from './nodeGeometry.js';
export { NODE_HEIGHT } from './nodeGeometry.js';

const FALLBACK_CFG = { label: 'Unknown', type: '', category: '', ports: [] };

export default function FlowNode({
  node, isSelected, isEntry, hasErrors, hasWarnings, errorCount = 0, warningCount = 0, edges, scale,
  onSelect, onMove, onDelete, onDuplicate, onPortDragStart, onPortClick,
  onDragStart, onDragEnd, onContextMenu, onHover, summaryResolvers, activePort,
}) {
  const { byType } = useNodeTypes();
  const cfg   = byType[node.type] || FALLBACK_CFG;
  // Menu exits use the Menu panel's names ("1 · Opening hours", "Retries used
  // up"); the port keys — and so the wiring — are unchanged.
  const isMenu = node.type === 'gather';
  const rawPorts = getPortsForNode(node, cfg.ports, cfg.branchKeys, cfg.portLabels);
  const ports = isMenu
    ? rawPorts.map(p => ({ ...p, label: menuExitLabel(node, p.key, { nameOf: summaryResolvers?.node }) }))
    : rawPorts;
  const v = nodeStyle(cfg);
  const { accent, Icon } = v;
  const startPos = useRef({ x: node.x, y: node.y });
  const [isDragging, setIsDragging] = useState(false);
  const [hovered, setHovered] = useState(false);

  const { onPointerDown: headerPointerDown } = useDrag({
    threshold: 5,
    onStart: (e) => {
      startPos.current = { x: node.x, y: node.y };
      setIsDragging(true);
      onSelect(node.id);            // dragging a card also selects it (as in Zoom)
      onDragStart?.(node.id, e);
    },
    onMove:  (dx, dy) => onMove(node.id, startPos.current.x + dx / scale, startPos.current.y + dy / scale),
    onEnd:   (dx, dy, e, moved) => {
      setIsDragging(false);
      if (moved) onMove(node.id, startPos.current.x + dx / scale, startPos.current.y + dy / scale);
      onDragEnd?.(node.id, e);
    },
  });

  const connectedPorts = new Set(edges.filter(e => e.from === node.id).map(e => e.fromPort));
  const { primary, secondary, detail } = nodeSubtitleLines(node, cfg, summaryResolvers);
  // Card header hierarchy (Phase 2b): prominent title + a type eyebrow shown
  // only when it adds information (a real configured name/summary is present).
  // Preserves Phase-1 identity exactly (title === previous cardTitle).
  const { title: cardTitle, typeLabel } = nodeHeaderParts(node, cfg, summaryResolvers);
  const summaryLines = (primary ? 1 : 0) + (secondary ? 1 : 0);
  const height = nodeHeight(ports.length, summaryLines);
  const firstPortTop = portTop(summaryLines);

  // Flat, quiet cards (Zoom-like): neutral surface, the step's colour only on
  // its icon, a blue outline when selected. Errors/warnings still override.
  const BRAND = 'rgb(var(--brand))';
  const surface = isSelected ? v.surfaceSel : hovered ? v.surfaceHover : v.surface;
  const borderColor = hasErrors ? '#DC2626'
    : hasWarnings ? '#D97706'
    : isSelected ? BRAND
    : v.border;
  const ring = hasErrors ? '0 0 0 1px #DC2626' : isSelected ? `0 0 0 1px ${BRAND}` : null;
  const shadow = isDragging
    ? '0 10px 24px rgb(15 23 42 / 0.18)'
    : isSelected
    ? '0 2px 8px rgb(15 23 42 / 0.12)'
    : '0 1px 2px rgb(15 23 42 / 0.06)';
  const typeText = typeLabel || cfg.label || node.type;

  return (
    <div
      data-node-id={node.id}
      style={{
        position: 'absolute', left: node.x, top: node.y, width: NODE_WIDTH, height,
        zIndex: isDragging ? 100 : isSelected ? 10 : 1,
        willChange: isDragging ? 'transform' : undefined,
        transition: isDragging ? 'none' : 'box-shadow 140ms',
      }}
      // A click anywhere on the card (type line, name, summary, outcome rows)
      // opens its settings. Before, only the summary strip did, so clicking
      // the name or a row looked like it "did nothing" and needed a 2nd click.
      onClick={e => { e.stopPropagation(); onSelect(node.id); }}
      onPointerUp={e => { e.stopPropagation(); onPortClick?.(node.id); }}
      onPointerEnter={() => { setHovered(true); onHover?.(node.id); }}
      onPointerLeave={() => { setHovered(false); onHover?.(null); }}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); onContextMenu?.(node.id, e); }}
    >
      {isEntry && (
        <div
          title="This node executes first when a call arrives"
          style={{ position: 'absolute', top: -20, left: 0, background: BRAND }}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded-md text-white text-[10px]
                     font-semibold uppercase tracking-wide select-none whitespace-nowrap pointer-events-none"
        >
          ▶ Start
        </div>
      )}

      {/* Floating actions on the selected card (outside it, top right) */}
      {isSelected && !isDragging && (
        <div className="absolute flex gap-1" style={{ top: -32, right: 0 }}
             onPointerDown={e => e.stopPropagation()}>
          {onDuplicate && (
            <button
              className="w-7 h-7 flex items-center justify-center rounded-full bg-surface-panel border border-surface-border
                         shadow-sm text-text-secondary hover:text-text-primary hover:border-primary/50"
              title="Duplicate (Ctrl+D)" aria-label="Duplicate node"
              onClick={e => { e.stopPropagation(); onDuplicate(node.id); }}
            >
              <Copy size={13} />
            </button>
          )}
          <button
            className="w-7 h-7 flex items-center justify-center rounded-full bg-surface-panel border border-surface-border
                       shadow-sm text-red-500 hover:border-red-400"
            title="Delete (Del)" aria-label="Delete node"
            onClick={e => { e.stopPropagation(); onDelete(node.id); }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      )}

      <div
        className="h-full rounded-lg overflow-hidden"
        style={{
          background: surface,
          border: `1px solid ${borderColor}`,
          boxShadow: [ring, shadow].filter(Boolean).join(', '),
          transform: isDragging ? 'scale(1.02)' : undefined,
          transition: isDragging ? 'none' : 'background 140ms, border-color 140ms, box-shadow 140ms',
        }}
      >
        {/* Header — drag handle: grey type line over the step's name */}
        <div onPointerDown={headerPointerDown} style={{ cursor: isDragging ? 'grabbing' : 'grab' }}>
          <div style={{ height: TYPE_ROW_H, background: 'rgb(var(--node-row-bg))' }}
               className="pl-2.5 pr-2 flex items-center gap-1.5 select-none">
            <Icon size={12} strokeWidth={2.2} style={{ color: accent }} className="shrink-0" />
            <span className="text-[11px] truncate flex-1" style={{ color: NODE_TEXT.muted }}>{typeText}</span>
            {errorCount > 0 ? (
              <span className="shrink-0 flex items-center gap-0.5 text-[11px] font-bold" style={{ color: '#DC2626' }}
                    title={`${errorCount} error${errorCount !== 1 ? 's' : ''} — open to fix`}>
                <XCircle size={12} />{errorCount}
              </span>
            ) : warningCount > 0 ? (
              <span className="shrink-0 flex items-center gap-0.5 text-[11px] font-bold" style={{ color: '#D97706' }}
                    title={`${warningCount} warning${warningCount !== 1 ? 's' : ''}`}>
                <AlertTriangle size={12} />{warningCount}
              </span>
            ) : null}
          </div>
          <div style={{ height: TITLE_ROW_H }} className="pl-2.5 pr-2 flex items-center gap-2 select-none">
            {/* Input circle: lines arrive here */}
            <span className="shrink-0 rounded-full" aria-hidden
                  style={{ width: 9, height: 9, border: '1.5px solid rgb(var(--text-muted))', background: 'rgb(var(--node-surface))' }} />
            <span className="text-[13.5px] font-semibold truncate" style={{ color: NODE_TEXT.title }} title={cardTitle}>
              {cardTitle}
            </span>
          </div>
        </div>

        {/* Summary — only as tall as its text (no blank strip when empty) */}
        {summaryLines > 0 && (
          <div
            style={{ height: summaryHeight(summaryLines), lineHeight: '18px' }}
            className="pl-2.5 pr-3 cursor-pointer overflow-hidden"
            title={[primary, secondary, detail].filter(Boolean).join(' — ')}
          >
            {primary && <span className="truncate block text-[12px]" style={{ color: NODE_TEXT.summary }}>{primary}</span>}
            {secondary && <span className="truncate block text-[12px]" style={{ color: NODE_TEXT.muted }}>{secondary}</span>}
          </div>
        )}

        {/* Output ports — absolutely positioned to match FlowCanvas anchor math */}
        {ports.map((p, i) => (
          <div key={p.key}
               style={{ position: 'absolute', left: 0, right: 0, top: firstPortTop + i * PORT_ROW_H, height: PORT_ROW_H }}>
            <ConnectionDot
              portKey={p.key}
              label={p.label}
              color={accent}
              connected={connectedPorts.has(p.key)}
              active={activePort === p.key}
              onDragStart={(portKey) => onPortDragStart?.(node.id, portKey)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
