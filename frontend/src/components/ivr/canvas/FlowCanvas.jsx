import { useRef, useState, useCallback, useEffect, useMemo } from 'react';
import { ZoomIn, ZoomOut, Maximize2, Grid, Copy, Star, Trash2, LayoutGrid, Undo2, Redo2, Keyboard } from 'lucide-react';
import { useZoomPan } from '../../../hooks/useZoomPan.js';
import { useNodeTypes } from '../../../hooks/useNodeTypes.js';
import { useConfigOptions } from '../../../hooks/useConfigOptions.js';
import { useScheduleOptions, scheduleName } from '../../../hooks/useScheduleOptions.js';
import { getPortKeysForNode, labelFor } from './nodePorts.js';
import { menuExitLabel } from '../panels/menu/menuModel.js';
import { nodeDisplayNames } from './nodeIdentity.js';
import FlowNode, { NODE_WIDTH, NODE_HEIGHT } from './FlowNode.jsx';
import { PORT_INSET, INPUT_Y, portCenterY, nodeHeight } from './nodeGeometry.js';
import FlowEdge, { DraftEdge, EdgeLabel } from './FlowEdge.jsx';
import { routeEdges, placeLabels, roundedPath, elbow } from './edgeRouting.js';
import { nodeStyle, CATEGORY_VISUALS } from './nodeStyle.js';
import { summaryLineCount } from './nodeSubtitle.js';
import { autoLayout } from './autoLayout.js';
import { shouldReportViewport } from './viewportSync.js';

// Human-readable Condition operators for the canvas summary (display only —
// the stored operator token is unchanged).
const OPERATOR_LABELS = {
  '==': '=', '!=': '≠', gt: '>', gte: '≥', lt: '<', lte: '≤',
  contains: 'contains', starts_with: 'starts with', ends_with: 'ends with',
  exists: 'is set', not_exists: 'is empty',
  ens_pin_valid: 'PIN valid', ens_callback_valid: 'callback valid',
  time_of_day: 'time in range', day_of_week: 'day is',
};

// ── Port position relative to node top-left (canvas coords) ──────────────────

function portPosition(node, portKey, allPorts, summaryLines) {
  // Anchor to the exact rendered dot centre (see nodeGeometry + ConnectionDot).
  const x = node.x + NODE_WIDTH - PORT_INSET;
  const y = node.y + portCenterY(allPorts.indexOf(portKey), summaryLines);
  return { x, y };
}

// Lines arrive at the node's title row (left edge), so the target is obvious.
function inputPosition(node) {
  return { x: node.x, y: node.y + INPUT_Y };
}

// ── Line colours / arrowheads ──────────────────────────────────────────────────
// Lines are neutral at rest; a traced line takes its source node's accent.
const ACCENTS = [...new Set(Object.values(CATEGORY_VISUALS).map(v => v.accent))];
const markerIdFor = (accent) => (accent ? `arrow-${accent.replace('#', '')}` : 'arrow-neutral');

// Text width for label pills (12px, weight 500); falls back to an estimate in tests.
let measureCtx;
function measureLabel(text) {
  try {
    measureCtx = measureCtx || document.createElement('canvas').getContext('2d');
    if (measureCtx) {
      measureCtx.font = '500 12px Inter, ui-sans-serif, system-ui, sans-serif';
      return measureCtx.measureText(String(text)).width;
    }
  } catch { /* no canvas (tests) */ }
  return String(text).length * 6.6;
}

// ── Alignment guide helpers ───────────────────────────────────────────────────

const SNAP_GRID   = 20;
const GUIDE_SNAP  = 8; // canvas units — within this distance, snap + show guide

// Returns the 6 anchor points of a node bounding box
function nodeAnchors(node) {
  const cx = node.x + NODE_WIDTH / 2;
  const cy = node.y + NODE_HEIGHT / 2;
  const r  = node.x + NODE_WIDTH;
  const b  = node.y + NODE_HEIGHT;
  return {
    left: node.x, right: r, centerX: cx,
    top: node.y, bottom: b, centerY: cy,
  };
}

// Given candidate canvas position, compute snapped position + guide lines
function computeAlignment(dragX, dragY, nodeList, dragId, snapGrid) {
  const guides = [];
  let snapX = dragX;
  let snapY = dragY;

  const dragAnchors = nodeAnchors({ x: dragX, y: dragY });

  // Check alignment against each static node
  for (const node of nodeList) {
    if (node.id === dragId) continue;
    const sa = nodeAnchors(node);

    // Horizontal alignment (X axes)
    const xPairs = [
      [dragAnchors.left,    sa.left],
      [dragAnchors.left,    sa.right],
      [dragAnchors.left,    sa.centerX],
      [dragAnchors.right,   sa.left],
      [dragAnchors.right,   sa.right],
      [dragAnchors.right,   sa.centerX],
      [dragAnchors.centerX, sa.left],
      [dragAnchors.centerX, sa.right],
      [dragAnchors.centerX, sa.centerX],
    ];
    for (const [da, ta] of xPairs) {
      if (Math.abs(da - ta) < GUIDE_SNAP) {
        const offset = ta - da;
        snapX = dragX + offset;
        guides.push({ type: 'v', pos: ta });
        break;
      }
    }

    // Vertical alignment (Y axes)
    const yPairs = [
      [dragAnchors.top,     sa.top],
      [dragAnchors.top,     sa.bottom],
      [dragAnchors.top,     sa.centerY],
      [dragAnchors.bottom,  sa.top],
      [dragAnchors.bottom,  sa.bottom],
      [dragAnchors.bottom,  sa.centerY],
      [dragAnchors.centerY, sa.top],
      [dragAnchors.centerY, sa.bottom],
      [dragAnchors.centerY, sa.centerY],
    ];
    for (const [da, ta] of yPairs) {
      if (Math.abs(da - ta) < GUIDE_SNAP) {
        const offset = ta - da;
        snapY = dragY + offset;
        guides.push({ type: 'h', pos: ta });
        break;
      }
    }
  }

  // Grid snap (only if no alignment guide won)
  if (snapGrid && guides.length === 0) {
    snapX = Math.round(dragX / SNAP_GRID) * SNAP_GRID;
    snapY = Math.round(dragY / SNAP_GRID) * SNAP_GRID;
  }

  return { snapX, snapY, guides };
}

// ── FlowCanvas ────────────────────────────────────────────────────────────────

export default function FlowCanvas({
  nodes, edges, entryNodeId, errors, warnings,
  selected, onSelect,
  onMoveNode, onDeleteNode,
  onConnect, onDisconnect,
  onAddNode,
  onDuplicateNode,
  onSetEntry,
  onUndo,
  onRedo,
  onArrange,
  savedViewport,
  onViewportChange,
}) {
  const canvasRef  = useRef(null);
  const { transform, setTransform, transformRef, cssTransform, onWheel, pan, zoomTo, reset, toCanvas } = useZoomPan();
  const { byType, nodeTypes } = useNodeTypes();
  const portKeysFor = useCallback(
    (node) => getPortKeysForNode(node, byType[node.type]?.ports, byType[node.type]?.branchKeys),
    [byType]
  );

  // Name resolvers for the canvas summary: config ids → config names, target
  // node id → its name (an unnamed node gets its stand-in, e.g. "Hangup 2"),
  // operator token → readable text. Data already in memory; falls back to the
  // raw value if a name isn't loaded.
  const { options: ensOptions } = useConfigOptions('ens');
  const { options: ersOptions } = useConfigOptions('ers');
  // Opening-hours schedules are only fetched when a Check opening hours step is on the canvas.
  const hasHoursStep = useMemo(() => Object.values(nodes || {}).some(n => n?.type === 'business_hours'), [nodes]);
  const { options: scheduleOptions } = useScheduleOptions(hasHoursStep);
  const displayNames = useMemo(() => nodeDisplayNames(nodes, byType), [nodes, byType]);
  const summaryResolvers = useMemo(() => {
    const nameOf = (opts, id) => {
      const o = (opts || []).find(x => String(x.id) === String(id));
      return o?.name;
    };
    return {
      ens_config: id => nameOf(ensOptions, id),
      ers_config: id => nameOf(ersOptions, id),
      node: id => displayNames[id],
      displayName: id => displayNames[id],
      operator: op => OPERATOR_LABELS[op],
      schedule: id => scheduleName(scheduleOptions, id),
    };
  }, [ensOptions, ersOptions, displayNames, scheduleOptions]);

  // Summary lines per card (0–2): the card is only as tall as its text, so the
  // line anchors must use the same count FlowNode renders with.
  const summaryLinesFor = useCallback(
    (node) => summaryLineCount(node, byType[node.type], summaryResolvers),
    [byType, summaryResolvers]
  );
  const heightOf = useCallback(
    (node) => nodeHeight(portKeysFor(node).length, summaryLinesFor(node)),
    [portKeysFor, summaryLinesFor]
  );

  // Friendly wire label for an edge, mirroring the port-dot labels. Menu wires
  // use the Menu exit names without the destination (the wire already shows it).
  const edgeLabelFor = useCallback((edge) => {
    if (edge.fromPort === 'next' || edge.fromPort === 'goto') return undefined;
    const from = nodes[edge.from];
    if (from?.type === 'gather') return menuExitLabel(from, edge.fromPort, { withTarget: false });
    return labelFor(edge.fromPort, byType[from?.type]?.portLabels);
  }, [byType, nodes]);

  const [draft,          setDraft]          = useState(null);
  const [guides,         setGuides]         = useState([]);
  const [snapGrid,       setSnapGrid]       = useState(false);
  const [spaceDown,      setSpaceDown]      = useState(false);
  const [contextMenu,    setContextMenu]    = useState(null); // { nodeId, x, y } in container coords
  const [dblClickMenu,   setDblClickMenu]   = useState(null); // { x, y, canvasX, canvasY }

  // ── Viewport persistence ──────────────────────────────────────────────────
  // Restore the saved pan+zoom once when the flow first loads (savedViewport
  // transitions from null to an object).  After that, notify the parent only
  // when the user really pans or zooms.
  //
  // KF-26: the old one-shot "skip next notify" flag was consumed in the same
  // commit as the restore, so the restored viewport was reported as a user pan
  // and the draft was autosaved on every open/reload. Now we remember the
  // viewport the parent already knows (initial, restored or last reported) and
  // compare at the moment the debounce fires.

  const viewportRestoredRef = useRef(false);
  const knownViewportRef    = useRef({ ...transform }); // initial transform = baseline

  // One-time restore: apply savedViewport the first time it becomes available.
  useEffect(() => {
    if (savedViewport && !viewportRestoredRef.current) {
      viewportRestoredRef.current = true;
      const vp = { x: savedViewport.x, y: savedViewport.y, scale: savedViewport.scale };
      knownViewportRef.current = vp; // the parent already has this one
      setTransform(vp);
    }
  }, [savedViewport, setTransform]);

  // Debounced notification: tell the parent whenever the user pans or zooms.
  const vpNotifyTimerRef = useRef(null);
  useEffect(() => {
    if (!onViewportChange) return;
    if (!shouldReportViewport(knownViewportRef.current, transform)) return;
    clearTimeout(vpNotifyTimerRef.current);
    vpNotifyTimerRef.current = setTimeout(() => {
      const cur = transformRef.current;
      if (!shouldReportViewport(knownViewportRef.current, cur)) return;
      const vp = { x: cur.x, y: cur.y, scale: cur.scale };
      knownViewportRef.current = vp;
      onViewportChange(vp);
    }, 400);
    return () => clearTimeout(vpNotifyTimerRef.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transform, onViewportChange]);

  // Clipboard for copy/paste
  const clipboardRef = useRef(null);

  // Hovered node → highlight its connected edges, dim the rest (trace the path).
  const [hoveredNodeId, setHoveredNodeId] = useState(null);
  // Hovered line → highlight it, show its label, highlight its outcome row.
  const [hoveredEdgeId, setHoveredEdgeId] = useState(null);
  // Bumped when a node drag ends, so big flows get a full re-route on drop.
  const [dragEpoch, setDragEpoch] = useState(0);

  // Node context menu (right-click)
  const handleContextMenu = useCallback((nodeId, e) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = Math.min(e.clientX - rect.left, rect.width  - 168);
    const y = Math.min(e.clientY - rect.top,  rect.height - 120);
    setContextMenu({ nodeId, x, y });
  }, []);

  // Palette drag-and-drop onto canvas
  const handleDrop = useCallback((e) => {
    e.preventDefault();
    const nodeType = e.dataTransfer.getData('application/ivr-node-type');
    if (!nodeType) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const { x, y } = toCanvas(e.clientX, e.clientY, rect);
    onAddNode(nodeType, x - NODE_WIDTH / 2, y - NODE_HEIGHT / 2);
  }, [toCanvas, onAddNode]);

  // Current dragging node id (for alignment guides)
  const draggingIdRef  = useRef(null);
  const draggingInitRef = useRef(null); // { baseX, baseY } at drag start

  // RAF batching for pointermove → onMoveNode
  const pendingMoveRef = useRef(null);
  const rafRef         = useRef(null);

  function flushMove() {
    if (pendingMoveRef.current) {
      const { id, x, y } = pendingMoveRef.current;
      pendingMoveRef.current = null;
      onMoveNode(id, x, y);
    }
    rafRef.current = null;
  }

  const scheduledMove = useCallback((id, x, y) => {
    pendingMoveRef.current = { id, x, y };
    if (!rafRef.current) rafRef.current = requestAnimationFrame(flushMove);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onMoveNode]);

  // Wrap onMoveNode with alignment + grid snap
  const handleMoveNode = useCallback((id, rawX, rawY) => {
    const nodeList = Object.values(nodes);
    const { snapX, snapY, guides: newGuides } = computeAlignment(rawX, rawY, nodeList, id, snapGrid);
    setGuides(newGuides);
    scheduledMove(id, snapX, snapY);
  }, [nodes, snapGrid, scheduledMove]);

  // Pan via left-drag on canvas background
  const panOrigin  = useRef(null);
  const didPanRef  = useRef(false);

  const handleCanvasPointerDown = useCallback((e) => {
    if (e.button !== 0) return;
    const el = e.target;
    if (el !== canvasRef.current && !el.classList.contains('canvas-bg')) return;
    if (e.shiftKey || spaceDown) {
      // Space+drag or shift+drag = pan
      e.preventDefault();
      let lastX = e.clientX, lastY = e.clientY;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const move = (me) => { pan(me.clientX - lastX, me.clientY - lastY); lastX = me.clientX; lastY = me.clientY; };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      return;
    }
    didPanRef.current = false;
    panOrigin.current = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const handleMove = (me) => {
      if (!panOrigin.current) return;
      const dx = me.clientX - panOrigin.current.lastX;
      const dy = me.clientY - panOrigin.current.lastY;
      const totalDist = Math.hypot(me.clientX - panOrigin.current.x, me.clientY - panOrigin.current.y);
      if (totalDist > 4) didPanRef.current = true;
      if (didPanRef.current) {
        pan(dx, dy);
        panOrigin.current.lastX = me.clientX;
        panOrigin.current.lastY = me.clientY;
      }
    };
    const handleUp = () => {
      panOrigin.current = null;
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup',   handleUp);
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup',   handleUp);
  }, [pan, spaceDown]);

  const handleMiddleDown = useCallback((e) => {
    if (e.button !== 1) return;
    e.preventDefault();
    let lastX = e.clientX, lastY = e.clientY;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const move = (me) => { pan(me.clientX - lastX, me.clientY - lastY); lastX = me.clientX; lastY = me.clientY; };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }, [pan]);

  const handleCanvasClick = useCallback((e) => {
    if (didPanRef.current) { didPanRef.current = false; return; }
    if (e.target === canvasRef.current || e.target.classList.contains('canvas-bg')) {
      onSelect(null);
    }
  }, [onSelect]);

  const handleCanvasDblClick = useCallback((e) => {
    if (e.target === canvasRef.current || e.target.classList.contains('canvas-bg')) {
      const rect = canvasRef.current.getBoundingClientRect();
      const { x, y } = toCanvas(e.clientX, e.clientY, rect);
      const menuX = Math.min(e.clientX - rect.left, rect.width  - 224);
      const menuY = Math.min(e.clientY - rect.top,  rect.height - 280);
      setDblClickMenu({
        canvasX: x - NODE_WIDTH  / 2,
        canvasY: y - NODE_HEIGHT / 2,
        x: menuX,
        y: menuY,
      });
    }
  }, [toCanvas]);

  // Drag start/end callbacks for FlowNode
  const handleNodeDragStart = useCallback((id) => {
    draggingIdRef.current = id;
    const node = nodes[id];
    if (node) draggingInitRef.current = { baseX: node.x, baseY: node.y };
  }, [nodes]);

  const handleNodeDragEnd = useCallback(() => {
    draggingIdRef.current = null;
    draggingInitRef.current = null;
    setGuides([]);
    setDragEpoch(n => n + 1);
  }, []);

  // ── Attach wheel natively with { passive: false } ─────────────────────────
  // React 17+ attaches synthetic onWheel passively → e.preventDefault() is a no-op.
  // We must use a native listener to prevent the browser's own scroll/zoom.
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onWheel]);

  // ── Port drag to create connection ────────────────────────────────────────

  const handlePortDragStart = useCallback((nodeId, portKey) => {
    const node = nodes[nodeId];
    if (!node) return;
    const allPorts = portKeysFor(node);
    const { x, y } = portPosition(node, portKey, allPorts, summaryLinesFor(node));
    setDraft({ fromNode: nodeId, fromPort: portKey, x, y });

    const onMove = (e) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const pos  = toCanvas(e.clientX, e.clientY, rect);
      setDraft(d => d ? { ...d, toX: pos.x, toY: pos.y } : d);
    };

    const onUp = (e) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup',   onUp);
      const els      = document.elementsFromPoint(e.clientX, e.clientY);
      const targetEl = els.find(el => el.dataset?.nodeId && el.dataset.nodeId !== nodeId);
      if (targetEl?.dataset?.nodeId) {
        onConnect(nodeId, portKey, targetEl.dataset.nodeId);
      }
      setDraft(null);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup',   onUp);
  }, [nodes, toCanvas, onConnect, portKeysFor, summaryLinesFor]);

  function getPortPos(nodeId, portKey) {
    const node = nodes[nodeId];
    if (!node) return { x: 0, y: 0 };
    return portPosition(node, portKey, portKeysFor(node), summaryLinesFor(node));
  }

  // ── Fit view ──────────────────────────────────────────────────────────────

  const nodeList = Object.values(nodes);
  const hoveredEdge = hoveredEdgeId ? edges.find(e => e.id === hoveredEdgeId) : null;

  // ── Line routing (presentation only — nothing here is saved) ─────────────
  const accentOf = useCallback((node) => nodeStyle(byType[node?.type] || {}).accent, [byType]);
  const routeInput = useMemo(() => {
    const boxes = Object.values(nodes).map(n => ({
      id: n.id, x: n.x, y: n.y, w: NODE_WIDTH, h: heightOf(n),
    }));
    const specs = [];
    for (const edge of edges) {
      const from = nodes[edge.from], to = nodes[edge.to];
      if (!from || !to) continue;
      const keys = portKeysFor(from);
      specs.push({ id: edge.id, from: portPosition(from, edge.fromPort, keys, summaryLinesFor(from)), to: inputPosition(to), target: edge.to, source: edge.from });
    }
    return { boxes, specs };
  }, [nodes, edges, portKeysFor, summaryLinesFor, heightOf]);

  // Small flows re-route on every drag frame (a few ms). On a big flow, while a
  // node is being dragged only its own lines take a quick right-angled path and
  // the rest keep their routes; everything is re-routed cleanly on drop.
  const routeCacheRef = useRef({ routes: new Map(), ms: 0 });
  const routes = useMemo(() => {
    const dragging = draggingIdRef.current;
    const cache = routeCacheRef.current;
    if (dragging && cache.ms > 16) {
      const quick = new Map();
      for (const e of routeInput.specs) {
        const old = cache.routes.get(e.id);
        const touches = e.source === dragging || e.target === dragging;
        quick.set(e.id, !touches && old ? old : elbow(e.from, e.to));
      }
      return quick;
    }
    const t0 = performance.now();
    const fresh = routeEdges(routeInput.boxes, routeInput.specs);
    routeCacheRef.current = { routes: fresh, ms: performance.now() - t0 };
    return fresh;
  // dragEpoch: force a full re-route when a drag ends
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeInput, dragEpoch]);

  const edgeLabels = useMemo(() => {
    const items = edges.map(e => ({ id: e.id, label: edgeLabelFor(e) })).filter(x => x.label);
    return placeLabels(routes, items, routeInput.boxes, { height: 22, measure: measureLabel });
  }, [routes, edges, edgeLabelFor, routeInput]);

  const handleFitView = useCallback(() => {
    if (nodeList.length === 0) { reset(); return; }
    const xs   = nodeList.map(n => n.x);
    const ys   = nodeList.map(n => n.y);
    const minX = Math.min(...xs) - 40;
    const minY = Math.min(...ys) - 40;
    const maxX = Math.max(...xs) + NODE_WIDTH  + 60;
    const maxY = Math.max(...nodeList.map(n => n.y + heightOf(n))) + 40;
    const el   = canvasRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const scale = Math.min(1.25, Math.max(0.15, Math.min(width / (maxX - minX), height / (maxY - minY))));
    const x = (width  - (maxX - minX) * scale) / 2 - minX * scale;
    const y = (height - (maxY - minY) * scale) / 2 - minY * scale;
    setTransform({ x, y, scale });
  }, [nodeList, setTransform, reset, heightOf]);

  // ── Keep the selected step in view ─────────────────────────────────────
  // Opening the settings panel narrows the canvas, which used to hide the very
  // step that was just clicked. When the selection changes or the canvas is
  // resized, pan just enough to bring the selected card back on screen.
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setCanvasSize(prev => (prev.w === width && prev.h === height) ? prev : { w: width, h: height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const node = selected && nodes[selected];
    if (!node || !canvasSize.w) return;
    if (draggingIdRef.current) return;           // never fight a drag
    const { x: tx, y: ty, scale } = transformRef.current;
    const M = 24;
    const left = node.x * scale + tx, top = node.y * scale + ty;
    const right = left + NODE_WIDTH * scale, bottom = top + Math.min(heightOf(node), 260) * scale;
    let dx = 0, dy = 0;
    if (right > canvasSize.w - M) dx = canvasSize.w - M - right;
    if (left + dx < M) dx = M - left;
    if (bottom > canvasSize.h - M) dy = canvasSize.h - M - bottom;
    if (top + dy < M) dy = M - top;
    if (dx || dy) pan(dx, dy);
  // Only on a new selection or a canvas resize, not on every node edit.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, canvasSize.w, canvasSize.h]);

  // ── Tidy up: compact left-to-right layout (positions only, undoable) ─────
  const pendingFitRef = useRef(false);
  const handleArrange = useCallback(() => {
    if (!onArrange || nodeList.length === 0) return;
    const positions = autoLayout({
      nodes, edges, entryNodeId,
      portOrder: (n) => portKeysFor(n),
      portOffset: (n, key) => portCenterY(portKeysFor(n).indexOf(key), summaryLinesFor(n)),
      inputOffset: INPUT_Y,
      heightOf,
      width: NODE_WIDTH,
    });
    pendingFitRef.current = true;
    onArrange(positions);
  }, [onArrange, nodeList.length, nodes, edges, entryNodeId, portKeysFor, summaryLinesFor, heightOf]);

  // After Tidy up, show the flow at a readable zoom (80–100%), starting from
  // the top-left under the toolbar, instead of shrinking it to fit.
  useEffect(() => {
    if (!pendingFitRef.current) return;
    pendingFitRef.current = false;
    const el = canvasRef.current;
    const list = Object.values(nodes);
    if (!el || list.length === 0) return;
    const { width, height } = el.getBoundingClientRect();
    const minX = Math.min(...list.map(n => n.x)), minY = Math.min(...list.map(n => n.y));
    const maxX = Math.max(...list.map(n => n.x + NODE_WIDTH));
    const maxY = Math.max(...list.map(n => n.y + heightOf(n)));
    const fit = Math.min((width - 64) / (maxX - minX), (height - 120) / (maxY - minY));
    const scale = Math.min(1, Math.max(0.8, fit));
    const x = fit >= 0.8 ? (width - (maxX - minX) * scale) / 2 - minX * scale : 32 - minX * scale;
    setTransform({ x, y: 76 - minY * scale, scale });
  }, [nodes, heightOf, setTransform]);

  // ── Zoom buttons ──────────────────────────────────────────────────────────

  const handleZoomIn = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    zoomTo(transformRef.current.scale * 1.25, width / 2, height / 2);
  }, [zoomTo, transformRef]);

  const handleZoomOut = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    zoomTo(transformRef.current.scale / 1.25, width / 2, height / 2);
  }, [zoomTo, transformRef]);

  // ── Keyboard shortcuts ────────────────────────────────────────────────────

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === ' ') setSpaceDown(true);

      // Close floating menus on Escape
      if (e.key === 'Escape') {
        setContextMenu(null);
        setDblClickMenu(null);
        return;
      }

      const tag = document.activeElement?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      // Delete / Backspace — remove selected node
      if ((e.key === 'Delete' || e.key === 'Backspace') && selected && !inInput) {
        e.preventDefault();
        onDeleteNode(selected);
        return;
      }

      // Ctrl/Cmd shortcuts
      if (e.ctrlKey || e.metaKey) {
        switch (e.key) {
          case 'z':
            e.preventDefault();
            if (e.shiftKey) onRedo?.(); else onUndo?.();
            break;
          case 'y':
            e.preventDefault();
            onRedo?.();
            break;
          case 'c':
            if (!inInput && selected && nodes[selected]) {
              e.preventDefault();
              clipboardRef.current = { ...nodes[selected] };
            }
            break;
          case 'v':
            if (!inInput && clipboardRef.current) {
              e.preventDefault();
              const src = clipboardRef.current;
              onDuplicateNode?.(src, src.x + 24, src.y + 24);
            }
            break;
          case 'd':
            if (!inInput && selected && nodes[selected]) {
              e.preventDefault();
              const src = nodes[selected];
              onDuplicateNode?.(src, src.x + 24, src.y + 24);
            }
            break;
          case 'a':
            if (!inInput) e.preventDefault(); // no multi-select yet; just block browser select-all
            break;
          default: break;
        }
        return;
      }

      // Arrow key nudge
      if (!inInput && selected && ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)) {
        e.preventDefault();
        const node = nodes[selected];
        if (!node) return;
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp'   ? -step : e.key === 'ArrowDown'  ? step : 0;
        onMoveNode(selected, node.x + dx, node.y + dy);
        return;
      }

      // G — toggle snap-to-grid
      if (!inInput && e.key === 'g') {
        e.preventDefault();
        setSnapGrid(prev => !prev);
        return;
      }

      // F — fit view
      if (!inInput && e.key === 'f') {
        e.preventDefault();
        handleFitView();
        return;
      }
    };

    const onKeyUp = (e) => {
      if (e.key === ' ') setSpaceDown(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [selected, nodes, onDeleteNode, onUndo, onRedo, onDuplicateNode, onMoveNode, handleFitView]);

  // Cursor: grabbing when space is held (pan mode)
  const canvasCursor = spaceDown ? 'grab' : 'default';

  // Guide line extent (large canvas-space value for full-viewport lines)
  const GUIDE_EXTENT = 20000;

  return (
    <div
      ref={canvasRef}
      className="canvas-bg relative overflow-hidden"
      style={{ width: '100%', height: '100%', background: 'rgb(var(--canvas-bg))', cursor: canvasCursor }}
      onPointerDown={(e) => { handleCanvasPointerDown(e); handleMiddleDown(e); }}
      onClick={handleCanvasClick}
      onDoubleClick={handleCanvasDblClick}
      onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
      onDrop={handleDrop}
    >
      {/* Dual dot-grid background */}
      <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}>
        <defs>
          {/* Minor grid — 20px dots */}
          <pattern id="grid-minor"
            x={transform.x % (20 * transform.scale)}
            y={transform.y % (20 * transform.scale)}
            width={20 * transform.scale}
            height={20 * transform.scale}
            patternUnits="userSpaceOnUse">
            <circle cx={1} cy={1} r={0.7} fill="rgb(var(--canvas-grid-minor))" />
          </pattern>
          {/* Major grid — 100px dots (every 5 minor) */}
          <pattern id="grid-major"
            x={transform.x % (100 * transform.scale)}
            y={transform.y % (100 * transform.scale)}
            width={100 * transform.scale}
            height={100 * transform.scale}
            patternUnits="userSpaceOnUse">
            <circle cx={1} cy={1} r={1.3} fill="rgb(var(--canvas-grid-major))" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#grid-minor)" />
        <rect width="100%" height="100%" fill="url(#grid-major)" />
      </svg>

      {/* Snap-to-grid indicator */}
      {snapGrid && (
        <div className="absolute top-14 left-1/2 -translate-x-1/2 z-10 pointer-events-none">
          <span className="text-[9px] bg-indigo-900/80 border border-indigo-700 text-indigo-300
                           rounded-full px-2.5 py-1 font-mono">
            Snap G
          </span>
        </div>
      )}

      {/* Transform container */}
      <div style={{ transform: cssTransform, transformOrigin: '0 0', position: 'absolute', inset: 0 }}>

        {/* SVG layer — edges + alignment guides */}
        <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', overflow: 'visible', pointerEvents: 'none' }}>
          <defs>
            {[null, ...ACCENTS].map(c => (
              <marker key={c || 'neutral'} id={markerIdFor(c)} viewBox="0 0 10 10"
                markerWidth="7" markerHeight="7" refX="9" refY="5" orient="auto" markerUnits="userSpaceOnUse">
                <path d="M1,1 L9,5 L1,9" fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                      style={{ stroke: c || 'rgb(var(--canvas-edge))' }} />
              </marker>
            ))}
          </defs>

          {/* Edges — right-angled routes; traced ones drawn last (on top) */}
          {(() => {
            const byId = new Map(edges.map(e => [e.id, e]));
            const isActive = (e) => hoveredEdgeId === e.id ||
              (!!hoveredNodeId && (e.from === hoveredNodeId || e.to === hoveredNodeId));
            const tracing = !!hoveredNodeId || !!hoveredEdgeId;
            const drawn = [...routes.keys()].map(id => byId.get(id)).filter(Boolean)
              .sort((a, b) => Number(isActive(a)) - Number(isActive(b)));
            return (
              <>
                {drawn.map(edge => {
                  const on = isActive(edge);
                  const accent = accentOf(nodes[edge.from]);
                  return (
                    <FlowEdge
                      key={edge.id}
                      d={roundedPath(routes.get(edge.id), 8)}
                      color={accent}
                      active={on}
                      dimmed={tracing && !on}
                      markerId={on ? markerIdFor(accent) : markerIdFor(null)}
                      onHoverChange={(over) => setHoveredEdgeId(over ? edge.id : null)}
                      onDoubleClick={() => onDisconnect(edge.from, edge.fromPort)}
                    />
                  );
                })}
                {drawn.map(edge => {
                  const box = edgeLabels.get(edge.id);
                  if (!box) return null;
                  const on = isActive(edge);
                  // The outcome row on the card already names the line, so a
                  // label only shows while you point at the line (Zoom-like:
                  // no pills cluttering the canvas).
                  if (hoveredEdgeId !== edge.id) return null;
                  return (
                    <EdgeLabel
                      key={`label-${edge.id}`}
                      text={edgeLabelFor(edge)}
                      box={box}
                      color={accentOf(nodes[edge.from])}
                      active={on}
                      dimmed={tracing && !on}
                    />
                  );
                })}
              </>
            );
          })()}

          {/* Draft edge while dragging a port */}
          {draft?.toX !== undefined && (
            <DraftEdge
              fromX={draft.x} fromY={draft.y}
              toX={draft.toX} toY={draft.toY}
            />
          )}

          {/* Alignment guide lines */}
          {guides.map((g, i) => (
            g.type === 'v'
              ? <line key={i} x1={g.pos} y1={-GUIDE_EXTENT} x2={g.pos} y2={GUIDE_EXTENT}
                  stroke="#6366f1" strokeWidth={1 / transform.scale} strokeDasharray={`${4 / transform.scale},${4 / transform.scale}`} />
              : <line key={i} x1={-GUIDE_EXTENT} y1={g.pos} x2={GUIDE_EXTENT} y2={g.pos}
                  stroke="#6366f1" strokeWidth={1 / transform.scale} strokeDasharray={`${4 / transform.scale},${4 / transform.scale}`} />
          ))}
        </svg>

        {/* Node divs */}
        {nodeList.map(node => (
          <FlowNode
            key={node.id}
            node={node}
            isSelected={selected === node.id}
            isEntry={entryNodeId === node.id}
            hasErrors={!!(errors[node.id]?.length)}
            hasWarnings={!!(warnings?.[node.id]?.length)}
            errorCount={errors[node.id]?.length || 0}
            warningCount={warnings?.[node.id]?.length || 0}
            edges={edges}
            scale={transform.scale}
            onSelect={onSelect}
            onMove={handleMoveNode}
            onDelete={onDeleteNode}
            onDuplicate={onDuplicateNode ? (id) => { const src = nodes[id]; if (src) onDuplicateNode(src, src.x + 24, src.y + 24); } : undefined}
            onPortDragStart={handlePortDragStart}
            onDragStart={handleNodeDragStart}
            onDragEnd={handleNodeDragEnd}
            onContextMenu={handleContextMenu}
            onHover={setHoveredNodeId}
            summaryResolvers={summaryResolvers}
            activePort={hoveredEdge && hoveredEdge.from === node.id ? hoveredEdge.fromPort : null}
            onPortClick={(targetId) => {
              if (draft) {
                onConnect(draft.fromNode, draft.fromPort, targetId);
                setDraft(null);
              }
            }}
          />
        ))}

        {/* Empty state */}
        {nodeList.length === 0 && (
          <div style={{
            position: 'absolute', top: '45%', left: '50%',
            transform: 'translate(-50%,-50%)', textAlign: 'center', pointerEvents: 'none',
          }}>
            <p className="text-text-muted text-sm">Drag to pan · Ctrl+Scroll to zoom</p>
            <p className="text-text-muted text-xs mt-1">Double-click canvas or click a node type in the palette →</p>
          </div>
        )}
      </div>

      {/* Canvas toolbar — top centre: undo/redo · zoom · fit · tidy up · snap · keys */}
      <div className="absolute top-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-0.5 px-1 py-1
                      bg-surface-panel border border-surface-border rounded-lg shadow-sm"
           style={{ pointerEvents: 'all' }}
           onPointerDown={e => e.stopPropagation()}
           onDoubleClick={e => e.stopPropagation()}>
        <ToolButton title="Undo (Ctrl+Z)" onClick={() => onUndo?.()}><Undo2 size={14} /></ToolButton>
        <ToolButton title="Redo (Ctrl+Y)" onClick={() => onRedo?.()}><Redo2 size={14} /></ToolButton>
        <span className="w-px h-4 bg-surface-border mx-1" />
        <ToolButton title="Zoom out" onClick={handleZoomOut}><ZoomOut size={14} /></ToolButton>
        <button className="text-[11px] tabular-nums w-11 text-center text-text-secondary hover:text-text-primary"
                title="Back to 100%"
                onClick={() => { const el = canvasRef.current; if (!el) return; const { width, height } = el.getBoundingClientRect(); zoomTo(1, width / 2, height / 2); }}>
          {Math.round(transform.scale * 100)}%
        </button>
        <ToolButton title="Zoom in" onClick={handleZoomIn}><ZoomIn size={14} /></ToolButton>
        <span className="w-px h-4 bg-surface-border mx-1" />
        <ToolButton title="Fit the whole flow on screen (F)" onClick={handleFitView}><Maximize2 size={14} /></ToolButton>
        {onArrange && (
          <ToolButton title="Tidy up: line the steps up left to right, close together (Ctrl+Z undoes)"
                      label="Tidy up layout" onClick={handleArrange} disabled={nodeList.length === 0}>
            <LayoutGrid size={14} />
          </ToolButton>
        )}
        <ToolButton title="Snap to grid (G)" active={snapGrid} onClick={() => setSnapGrid(prev => !prev)}><Grid size={14} /></ToolButton>
        <ToolButton title={'Shortcuts: Del delete · Ctrl+Z/Y undo/redo · Ctrl+C/V/D copy/paste/duplicate · Arrows nudge · G snap · F fit · Right-click a step: menu · Double-click a line: disconnect · Drag empty canvas: pan · Ctrl+scroll: zoom'}
                    onClick={() => {}}><Keyboard size={14} /></ToolButton>
      </div>

      {/* Status badge */}
      <div className="absolute bottom-4 right-4 text-[10px] text-text-muted
                      bg-surface-panel border border-surface-border rounded-lg px-2.5 py-1.5 z-10">
        {nodeList.length} node{nodeList.length !== 1 ? 's' : ''} · {edges.length} edge{edges.length !== 1 ? 's' : ''} · {Math.round(transform.scale * 100)}%
      </div>

      {/* ── Right-click context menu ────────────────────────────────────────── */}
      {contextMenu && (
        <>
          {/* Invisible backdrop — closes menu on any click outside */}
          <div
            className="fixed inset-0 z-[199]"
            onPointerDown={() => setContextMenu(null)}
          />
          <div
            style={{ position: 'absolute', left: contextMenu.x, top: contextMenu.y, zIndex: 200 }}
            className="bg-surface-panel border border-surface-border rounded-lg shadow-xl py-1 min-w-[156px]"
            onPointerDown={e => e.stopPropagation()}
          >
            {contextMenu.nodeId !== entryNodeId && (
              <button
                className="w-full text-left px-3 py-1.5 text-[11px] text-brand
                           hover:bg-surface-hover flex items-center gap-2 transition-colors"
                onClick={() => { onSetEntry?.(contextMenu.nodeId); setContextMenu(null); }}
              >
                <Star size={10} /> Set as Start Node
              </button>
            )}
            <button
              className="w-full text-left px-3 py-1.5 text-[11px] text-text-primary
                         hover:bg-surface-hover flex items-center gap-2 transition-colors"
              onClick={() => {
                const src = nodes[contextMenu.nodeId];
                if (src) onDuplicateNode(src, src.x + 24, src.y + 24);
                setContextMenu(null);
              }}
            >
              <Copy size={10} /> Duplicate
            </button>
            <div className="border-t border-surface-border my-1" />
            <button
              className="w-full text-left px-3 py-1.5 text-[11px] text-red-400
                         hover:bg-red-500/10 flex items-center gap-2 transition-colors"
              onClick={() => { onDeleteNode(contextMenu.nodeId); setContextMenu(null); }}
            >
              <Trash2 size={10} /> Delete
            </button>
          </div>
        </>
      )}

      {/* ── Double-click node-type picker ───────────────────────────────────── */}
      {dblClickMenu && (
        <>
          <div
            className="fixed inset-0 z-[199]"
            onPointerDown={() => setDblClickMenu(null)}
          />
          <div
            style={{ position: 'absolute', left: dblClickMenu.x, top: dblClickMenu.y, zIndex: 200 }}
            className="bg-surface-panel border border-surface-border rounded-lg shadow-xl
                       p-1.5 w-[210px] max-h-[272px] overflow-y-auto"
            onPointerDown={e => e.stopPropagation()}
          >
            <p className="text-[9px] text-text-muted uppercase tracking-widest px-2 pt-0.5 pb-1.5">
              Add node at this position
            </p>
            {nodeTypes.map(n => (
              <button
                key={n.type}
                className="w-full text-left px-2 py-1.5 rounded-md flex items-center gap-2
                           hover:bg-surface-hover transition-colors"
                onClick={() => {
                  onAddNode(n.type, dblClickMenu.canvasX, dblClickMenu.canvasY);
                  setDblClickMenu(null);
                }}
              >
                <span className="text-sm leading-none shrink-0">{n.icon}</span>
                <div className="min-w-0">
                  <p className="text-[10px] font-medium text-text-primary truncate">{n.label}</p>
                </div>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function ToolButton({ title, label, onClick, disabled, active, children }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={label || title}
      onClick={onClick}
      disabled={disabled}
      className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors disabled:opacity-40
                  ${active ? 'bg-primary/15 text-primary' : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'}`}
    >
      {children}
    </button>
  );
}
