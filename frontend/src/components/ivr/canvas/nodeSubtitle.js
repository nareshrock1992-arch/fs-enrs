// Pure subtitle-composition logic for a flow node's canvas card.
//
// Cosmetic only — this never affects call execution or code generation. It is
// extracted from FlowNode.jsx (no React imports) so the display rules can be
// unit-tested directly.
//
// Approved display rules:
//   - Primary line   = the node type's summaryTemplate rendered from node
//                      config (e.g. Transfer "→ 7352", Condition "x == y").
//   - Secondary line = the optional node.description, shown BENEATH the summary
//                      so both stay visible together.
//   - Exception: Go To Node's summary is a raw target node id (meaningless to
//     read), so a non-empty description REPLACES it (no primary line).
//   - Menu (Gather DTMF): the primary line is what the caller hears
//     (menuModel.menuPromptPreview); `detail` (prompt · options · tries, from
//     menuModel.menuCanvasSummary) is shown on hover.

import { menuCanvasSummary, menuPromptPreview } from '../panels/menu/menuModel.js';

// Render a node type's summaryTemplate against the node's config values.
// Missing/empty referenced fields render as "?" (unchanged legacy behavior).
//
// `resolvers` optionally maps a field to a human-readable name. cfg.summaryResolve
// declares which resolver a field uses, e.g. { ens_configuration_id: 'ens_config',
// target_node_id: 'node', operator: 'operator' }. When a resolver returns a value
// it replaces the raw id/token; otherwise the raw value is shown (graceful
// fallback if names aren't loaded yet). This never affects the stored config.
// Canvas summary for node types whose registry entry declares none: Check
// opening hours shows the chosen schedule's name (resolver 'schedule').
export const FALLBACK_SUMMARY = {
  business_hours: { summaryTemplate: '${schedule_id}', summaryResolve: { schedule_id: 'schedule' } },
};

export function renderSummaryTemplate(node, cfg, resolvers = {}) {
  const fallback = FALLBACK_SUMMARY[node?.type];
  const tmpl = cfg?.summaryTemplate || fallback?.summaryTemplate;
  if (!tmpl) return null;
  const resolveMap = cfg?.summaryResolve || fallback?.summaryResolve || {};
  return tmpl.replace(/\$\{(\w+)\}/g, (_, key) => {
    const v = node?.[key];
    if (v === undefined || v === null || v === '') return '?';
    const resolverName = resolveMap[key];
    if (resolverName && typeof resolvers[resolverName] === 'function') {
      const resolved = resolvers[resolverName](v);
      if (resolved !== undefined && resolved !== null && resolved !== '') {
        return String(resolved).slice(0, 30);
      }
    }
    return String(v).slice(0, 24);
  });
}

// Compute the two canvas subtitle lines for a node.
// Returns { primary: string|null, secondary: string|null } (+ `detail` for Menu).
export function nodeSubtitleLines(node, cfg, resolvers = {}) {
  const desc = typeof node?.description === 'string' ? node.description.trim() : '';

  // Menu (Gather DTMF): the prompt the caller hears, with the exits listed as
  // rows below it; prompt · options · tries goes to the hover text. Cosmetic
  // only; destination pickers keep naming nodes from the template (nodeIdentity.js).
  if (node?.type === 'gather') {
    return { primary: menuPromptPreview(node), secondary: desc || null, detail: menuCanvasSummary(node) };
  }

  const summary = renderSummaryTemplate(node, cfg, resolvers);

  // Go To Node: the summary is a raw target node id; a description replaces it.
  if (node?.type === 'goto' && desc) {
    return { primary: desc, secondary: null };
  }

  return {
    primary:   summary || null,
    secondary: desc || null,
  };
}

// How many summary lines a card shows (0–2). FlowNode and FlowCanvas both use
// this so the port rows and the line anchors always agree.
export function summaryLineCount(node, cfg, resolvers = {}) {
  const { primary, secondary } = nodeSubtitleLines(node, cfg, resolvers);
  return (primary ? 1 : 0) + (secondary ? 1 : 0);
}
