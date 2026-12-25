# FS Platform UI reference (pointer)

Owner decision 2026-12-25: the FS Platform UI prototype is the permanent visual design direction for FS-ENRS and
FS-CC screens. Full reference (tokens, shell, components, IVR designer, rules):
`FS-ENGINEERING/FS_PLATFORM_UI_DESIGN_REFERENCE.md` (shared engineering docs, outside this repo). Frozen prototype and
owner screenshot: `FS-ENGINEERING/references/fs-platform-ui-prototype/`.

Binding summary (so this repo keeps the essentials even without the shared folder):
- One FS Platform look: 52 px top bar (logo "FS Platform", global search, tenant selector, user/role menu, theme,
  notifications), 236 px collapsible left menu with module groups (Emergency, Contact Centre, Enterprise PBX,
  Telephony & routing, Monitoring, Reports, Administration, Integrations, System settings), cards on a grey page.
- Tokens: brand `#2563EB`; 1 px hairlines, 6 px radius; no glow, gradients or heavy shadows; light + dark through
  tokens only (`frontend/src/index.css`); 13 px tables/forms, 20 px page titles; lucide icons.
- Plain admin words, one primary action per page, disabled actions show their reason, real data only.
- IVR designer = the existing IVR Builder, extended to the three-pane look (step palette · canvas · properties) with
  Check / Try it / Publish; no second designer.
- Ownership unchanged: FS-ENRS owns PBX, gateways, trunks, extensions, routes, dialplan, IVR and Emergency. FS-CC owns
  queues, agents, supervisor, campaigns and the softphone. FS-ENRS may offer FS-CC queues as destinations, never
  edit them.
- Future: one entry URL, single sign-on, shared navigation and tenant context. Direction only, not approved to build.
- Major change to an accepted screen: mockup first, owner approval, then build. Do not copy prototype sample data.
