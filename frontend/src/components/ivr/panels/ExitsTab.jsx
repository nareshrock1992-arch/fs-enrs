import { ArrowRight, Unplug } from 'lucide-react';
import { getPortsForNode } from '../canvas/nodePorts.js';
import { menuExitLabel } from './menu/menuModel.js';
import { nodeDisplayNames, nodeOptionLabel } from '../canvas/nodeIdentity.js';

// Every outcome of a step and where it goes. A port's target is resolved from
// the canvas edges, and a change goes through the same connect/disconnect
// actions as dragging a line, so the stored graph is identical either way.
export function exitRows(node, cfg, edges = []) {
  const isMenu = node?.type === 'gather';
  const ports = getPortsForNode(node, cfg?.ports, cfg?.branchKeys, cfg?.portLabels);
  return ports.map(p => ({
    key: p.key,
    label: isMenu ? menuExitLabel(node, p.key, { withTarget: false }) : p.label,
    target: edges.find(e => e.from === node.id && e.fromPort === p.key)?.to || '',
  }));
}

export default function ExitsTab({ node, cfg, nodes, edges, byType, onConnect, onDisconnect, onSelectNode }) {
  const rows = exitRows(node, cfg, edges);
  if (rows.length === 0) {
    return (
      <p className="text-xs text-text-muted py-4 text-center">
        This step has no exits — the call ends or is handed over here.
      </p>
    );
  }
  const names = nodeDisplayNames(nodes, byType);
  const resolvers = { displayName: id => names[id] };
  const others = Object.values(nodes).filter(n => n.id !== node.id);
  return (
    <div className="space-y-2">
      <p className="text-[11px] text-text-muted mb-1">
        Where the call goes for each outcome. You can also drag a line from the dot on the card.
      </p>
      {rows.map(r => (
        <div key={r.key} className="rounded-lg border border-surface-border bg-surface px-2.5 py-2">
          <div className="flex items-center gap-2 mb-1.5">
            <span className="text-xs font-medium text-text-primary truncate flex-1" title={r.label}>{r.label}</span>
            {!r.target && (
              <span className="flex items-center gap-1 text-[10px] text-amber-600 shrink-0">
                <Unplug size={11} /> Not connected
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <select
              aria-label={`Destination for ${r.label}`}
              value={r.target}
              onChange={e => (e.target.value ? onConnect(node.id, r.key, e.target.value) : onDisconnect(node.id, r.key))}
              className="flex-1 min-w-0 bg-surface-panel border border-surface-border rounded-md px-2 py-1.5
                         text-xs text-text-primary focus:outline-none focus:border-brand"
            >
              <option value="">Not connected</option>
              {others.map(n => (
                <option key={n.id} value={n.id}>{nodeOptionLabel(n, byType[n.type] || {}, resolvers)}</option>
              ))}
            </select>
            {r.target && onSelectNode && (
              <button
                type="button"
                title="Open that step"
                aria-label={`Open ${names[r.target] || 'destination'}`}
                onClick={() => onSelectNode(r.target)}
                className="shrink-0 w-7 h-7 flex items-center justify-center rounded-md border border-surface-border
                           text-text-secondary hover:text-brand hover:border-brand/50"
              >
                <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
