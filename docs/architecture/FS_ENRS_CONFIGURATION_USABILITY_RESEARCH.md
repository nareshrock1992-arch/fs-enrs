# FS-ENRS configuration usability and no-code administration (Track U) — research and proposal

Status: **research and proposal for the owner's review, 2026-12-24. Nothing here is approved for implementation.**
The owner approved researching Track U, not building it. Every screen change needs a mockup first (TASTE rule), its
own brief, routed reviews and owner approval. Gateway safety (0-G) stays the immediate priority; Track U is planned
alongside the PBX foundation work and never replaces safety work.
Related: [target architecture](FS_ENRS_TARGET_ARCHITECTURE.md) §0.3 navigation,
[roadmap](../roadmap/FS_ENRS_PRODUCT_ENGINEERING_ROADMAP.md) Track U,
[FusionPBX research](FUSIONPBX_ARCHITECTURE_RESEARCH.md) Part 2–3.
Evidence marks: **[V]** verified in code at `9b8c512` · **[D]** documented · **[R]** recommendation ·
**[O]** owner decision needed · **[?]** not verified.

## 0. Goal in one sentence

A telecom administrator who knows phones and carriers, but not FreeSWITCH, XML or Lua, can set up and change
common PBX and emergency workflows safely, see what a change will do before it goes live, and undo it.

## 1. Constraints (kept from approved decisions)

- Database and typed configuration models are authoritative; generated FreeSWITCH files go through the approved
  deployment pipeline (D7, 0-G, 0c).
- No raw XML or Lua editing for ordinary administrators. The existing Config Center file view stays a
  SUPER_ADMIN tool.
- SUPER_ADMIN global access rule unchanged (`GOVERNANCE.md` §369); tenant isolation preserved; four ownership
  classes preserved.
- FS-CC stays separate (it owns queues, agents and the contact-centre business-hours calendar today).
- Offline-first: no CDN fonts, scripts or online help; help text ships with the product.
- No `mod_xml_curl` or other frozen-spec change without separate approval.
- No redesign that breaks working screens (TASTE: big restructures of accepted screens were rejected 2026-11-21).

**Frozen-spec conflict to decide [O].** `ARCHITECTURE.md` → "Out of Scope (Never Implement)" lists *visual dialplan
designer / drag-and-drop flow builder*, *call flow diagrams* and *workflow approvals* (lines 234–245). The IVR
designer already exists as its own module (IVR Builder, not Config Center), so it is not affected. Two Track U
proposals touch the list:
1. A **read-only call-flow map** (number → route → IVR → destination) — conflicts with "call flow diagrams".
2. A **visual routing builder** — conflicts with "visual dialplan designer".
Recommendation: approve (1) as a read-only view generated from the typed models, outside Config Center; keep (2)
out — routing stays form-based and guided, visual building stays in the IVR designer. Either needs a frozen-spec
amendment approved by the owner.

## 2. Current configuration UX — what exists (audit, read-only)

| Area | Today | Evidence |
|---|---|---|
| Main navigation | Dashboard · Operations · Emergency Services · IVR · Directory · Reports · Administration | `frontend/src/components/layout/navigation.js` [V] |
| Config Center | SUPER_ADMIN only; organised **by FreeSWITCH file**: System Variables, Switch Core, Event Socket, ACL, SIP Profiles, Gateways, Conference, Dialplan; Directory, Modules, Logging, History, Audit shown "Soon" | `platform/config/ConfigCenter.jsx:20-60`; `App.jsx:133` [V] |
| Config Center strengths | catalog metadata (display names, help, validation) per file; change summary; diff; deployment impact; history; rollback modal; dialplan inspection | `platform/config/*`; `backend/platform/configuration/catalogs/*` [V] |
| Gateways | **two screens**: Administration › Telephony Gateways (database rows, ADMIN) and Config Center › Gateways (files, SUPER_ADMIN) | `pages/settings/TelephonyGateways.jsx`; `GatewayCollectionPage.jsx` [V] |
| Numbers | Emergency Services › Service Registry (number → ENS/ERS/IVR/REJOIN/OPEN_ACCESS) | `pages/services/ServiceRegistry.jsx` [V] |
| IVR | visual designer: palette, canvas, property panel in plain words, exits, validation panel, versions, bind numbers, templates; "Test an entry" on the menu node | `components/ivr/**`; `routes/v1/ivr.js:22-23` [V] |
| IVR going live | three places: **Publish** in the builder (ADMIN/SUPERVISOR), **Deploy** on IVR › Deployment (ADMIN), **Bind numbers** in a modal | `BuilderToolbar.jsx`; `routes/v1/deployment.js:57`; `BindNumbersModal.jsx` [V] |
| Business hours | IVR node "route by opening hours and holidays" reading the **FS-CC** schedule; plain-language exits (Open, Closed, Holiday, Can't check) | `backend/src/nodeTypes/registry.js:721-734` [V] |
| ENS / ERS | long configuration forms (EnsList 932 lines, ErsConfigList 779 lines) | `pages/ens/EnsList.jsx`; `pages/ers/ErsConfigList.jsx` [V] |
| Errors | validator messages are developer text, e.g. `node "<id>" references non-existent node "<ref>"`, `node <id>.<path>: <zod message>` | `backend/src/utils/ivrGraphValidator.js` [V] |
| Where used | exists for media only (`mediaDependencyService.js`); not for numbers, gateways, flows, groups | [V] |
| Preview | IVR deploy preview (`GET /deployment/flows/:uuid/preview`), Config Center preview and impact | `routes/v1/deployment.js:56`; `DeploymentImpact.jsx` [V] |
| PBX features | none (extensions, routing, ring groups, voicemail are planned, D1) | [V] |
| Accessibility | ~190 `aria-*` attributes; keyboard handlers in the IVR canvas and inspector; no accessibility test suite found | `grep aria-`; `FlowCanvas.jsx` [V]; WCAG level not measured [?] |

## 3. Gap analysis

| # | Gap | Effect on a non-developer | FusionPBX comparison | Proposal |
|---|---|---|---|---|
| U-G1 | Config Center is organised by FreeSWITCH file name | admin must know which file holds a setting | FusionPBX also exposes per-module and per-file pages plus a raw XML editor (research A7, Part 2 §1) | task-based areas; files stay a SUPER_ADMIN "Advanced" view |
| U-G2 | Two gateway screens | which one is real? | one Gateways page | one Trunks page (database); Config Center shows generated gateway files read-only, "managed by Trunks" (D7) |
| U-G3 | Going live with an IVR takes three places and two roles | easy to publish and forget to deploy or bind | — | one "Go live" checklist page: published ✓ deployed ✓ numbers bound ✓ test call ✓; roles unchanged |
| U-G4 | Validation and deploy errors are developer text | admin cannot fix the problem | FusionPBX: often no validation at all | error catalogue: what is wrong, why it matters, how to fix, with a link to the field (TASTE plain-language rule) |
| U-G5 | No "where is this used?" outside media | deleting or changing a number, gateway or group is guesswork | none | one dependency service (also needed by 0-G D11) |
| U-G6 | No routing model or wizard yet | — | Destinations form with prefix, area code, trunk prefix, context, detail rows, order numbers (research Part 2 §2) | guided "Add a phone number" wizard on the typed route model (1a) |
| U-G7 | No call-flow overview | admin cannot see a number's whole path | "destination map" features only partial (research C5) | read-only call-flow map (frozen-spec decision, §1) |
| U-G8 | Simulation limited to the menu node | changes are tested by real calls | none | flow and route simulator (Phase 2 + R2) |
| U-G9 | ENS/ERS setup is long forms | first emergency number takes many screens | not applicable | "Set up an emergency service" guided flow reusing the existing forms |
| U-G10 | Business hours depend on FS-CC | PBX customers without FS-CC have no calendar | time conditions with presets (research C3) | decision needed: hours owner (§7, U-D3) |
| U-G11 | Screens are not role-shaped | supervisors and operators see admin-style lists | permission groups hide menus | role home pages; controls shown unavailable with a reason (TASTE) |
| U-G12 | No usability or accessibility test practice | regressions in ease of use go unnoticed | — | usability acceptance criteria (§6) and an accessibility check in CI |

What **not** to copy from FusionPBX: dialplan detail rows with order numbers, raw XML editing next to forms (two
sources of truth), one page per FreeSWITCH concept, settings scattered across default/domain/user tables without
showing which one wins.

## 4. Personas and primary workflows

| Persona | Role | Knows | Does not know | Primary workflows |
|---|---|---|---|---|
| **P1 Platform operator** | SUPER_ADMIN | FreeSWITCH, SIP, servers | each customer's business rules | install, ownership grants (0-G), tenants, trunks shared by tenants, diagnostics, advanced files |
| **P2 Customer telecom admin** | ADMIN | carriers, numbers, phones, SIP basics | FreeSWITCH, XML, Lua | add a number and route it; add a trunk; set business hours; build an IVR; add extensions and phones; ring groups; check "why didn't this call work?" |
| **P3 Emergency coordinator** | ADMIN or SUPERVISOR | the organisation, sites, responders | telephony | set up an emergency number; responder groups; contacts import; ENS message templates; test an emergency flow |
| **P4 Operations supervisor** | SUPERVISOR | daily operations | configuration | edit and publish IVR prompts and hours (within rights); monitor; reports |
| **P5 Operator** | OPERATOR | procedures | configuration | start ENS campaigns, watch ERS live, read diagnostics |
| **P6 Auditor** | VIEWER | compliance | — | read history, audit, reports |

## 5. Proposed information architecture (Configuration area)

Fits the approved navigation proposal (target architecture §0.3). Grouped by **task**, not by file.

```
PBX
  Numbers ─ Extensions ─ Devices ─ Trunks (gateways) ─ Routing (inbound, outbound) ─ Hours and holidays
  Ring groups ─ Call features ─ Voicemail ─ IVR ─ Conferences ─ Provisioning
Emergency Services
  Emergency numbers ─ Emergency IVR ─ Destinations ─ Responders ─ Notifications ─ Monitoring ─ Reports
Go live (one place)            ← publish / deploy / bind status, test call, restore
Health and diagnostics         ← "why didn't this call work?", registrations, trunk state, plain-language findings
System Administration
  Users ─ Tenants ─ Organisations and sites ─ Ownership grants (0-G) ─ Audit
  Advanced: FreeSWITCH files   ← today's Config Center, SUPER_ADMIN only, unchanged behaviour
```

Rules [R]:
- Each page shows **one task**, in the admin's words, with defaults filled in; advanced options behind "More
  options" (progressive disclosure).
- Every object page has three standard parts: **Status** (live / draft / not deployed), **Where used**, **History**
  (versions, who, when, restore).
- SUPER_ADMIN in All Tenants sees a Tenant column and must pick a target tenant before creating (GOVERNANCE §2).
- The current menu stays until the mockups are approved; moves happen page by page, old links redirect.

## 6. Usability acceptance criteria for every new PBX feature

A feature is not done until (in addition to the functional, security and isolation criteria):

1. **No code:** the common task is completed without XML, Lua, dialplan syntax or file names.
2. **Admin's words:** labels and messages pass the TASTE plain-language rule; no internal field names.
3. **Defaults:** a new object works with defaults for the common case; required choices are few and explained.
4. **Help in place:** a one-line explanation per field, shipped with the product (works offline).
5. **Validation before save:** errors say what is wrong, why, and how to fix it, next to the field.
6. **Preview and impact before publish:** what will change, which numbers and calls are affected, and whether a
   server-wide reload is needed (Model A confirmation text, D2c).
7. **Try it:** where calls are affected, a simulator or test call path exists before going live.
8. **Undo:** versions, history and restore; no silent overwrite.
9. **Where used:** shown on the object; delete refused or warned when in use.
10. **Role-shaped:** each role sees what it can do; anything not allowed is hidden or shown unavailable with a
    reason, never a silent 403.
11. **Tenant-safe:** SUPER_ADMIN modes behave per GOVERNANCE §2–§3; tenant users never see other tenants.
12. **Accessible:** keyboard-only path for every task (including a non-drag way to connect IVR nodes), labelled
    controls, visible focus, contrast in light and dark themes (target WCAG 2.1 AA [R]).
13. **Measured:** a scripted task test with a P2-type person; a proposed target is "first-time user completes the
    task unaided" with time recorded (targets set per feature by the owner [O]).

## 7. Guided workflows (proposals)

| Wizard | Steps (plain words) | Depends on |
|---|---|---|
| **Add a phone number** | 1 Which number? (from the inventory) → 2 What should happen? (IVR, extension, ring group, emergency service, contact centre queue) → 3 When? (always / by hours) → 4 Check (preview, impact) → 5 Test → 6 Go live | 1a (R2), U-dependency service |
| **Connect a carrier (trunk)** | carrier type preset → address and login → registration yes/no → test (shows state REGED / failed with reason) → use for outbound | 0-G, U-errors |
| **Business hours and holidays** | weekly hours → holidays (import list) → what happens when closed → preview of next 7 days | decision U-D3 |
| **Build an IVR** | start from a template → edit prompts in place → simulate → go live checklist | existing designer, Phase 2 simulator |
| **Add extensions and phones** | single or bulk (CSV) → phone model → provisioning (later) → registration check | 1b, Phase 9 |
| **Ring group / call handling** | members → ring style (all / in order) → no answer goes to … → test | 1c, 1g |
| **Set up an emergency service** | number → ENS or ERS → responders / groups → message or conference settings → test call → go live | existing ENS/ERS, 1a |
| **Why didn't this call work?** | enter a number and time → path the call would take now → findings in plain words (trunk down, outside hours, not bound, not deployed) | simulator, health |

## 8. Visual builder and call-flow simulator

- **IVR designer stays the one visual builder** (no second engine). Improvements: templates library, sub-flows
  (Phase 2), a keyboard way to connect nodes, plain-language validation (U-G4), "Go live" checklist.
- **Drag and drop only where it helps:** IVR canvas (exists); ordering lists (ring group members, outbound trunk
  order) as drag **with** up/down buttons for keyboard users. Routing itself is form-based.
- **Simulator (one engine, two views):** a server-side simulator that walks the same typed models the generators
  use: number → route → hours → IVR graph → destination. The IVR part reuses the Lua harness semantics (Phase 2
  acceptance: parity on all node types). Input: number, caller ID, time, key presses. Output: the path, what the
  caller hears, and where it ends. No call is placed.
- **Call-flow map (needs frozen-spec decision, §1):** read-only picture of the simulator's model for one number,
  generated, never edited.

## 9. Backend and API changes to support simpler screens

| Need | API (proposal) | Notes |
|---|---|---|
| Structured validation | errors as `{ code, field, message, fix, ref }` with an error catalogue | IVR validator, gateways (0-G refusals), routes |
| Where used | `GET /api/v1/dependencies?type=&id=` | one service; reuse `mediaDependencyService` pattern; used by 0-G D11 |
| Preview and impact | `POST /…/preview` per object type → generated diff, affected numbers, reload needed | extends the existing IVR and Config Center preview |
| Simulation | `POST /api/v1/simulate` (number, caller, time, digits) | Phase 2 + R2; tenant-scoped |
| Go live status | `GET /api/v1/golive?object=` → published / deployed / bound / tested | aggregates existing data |
| Templates | `GET/POST /templates?kind=` | extends `routes/v1/ivr.js:22` templates to routes, hours, ring groups |
| Role capabilities | `GET /api/v1/me/capabilities` | mirrors `permissions.js`; later also entitlements (ADR-18) |
| Bulk import | CSV import with dry-run and per-row errors | pattern exists for contacts (`routes/v1/contacts.js:32`) |

All endpoints use `tenantScope.js`, named RBAC middleware, Zod and the GOVERNANCE §8 test set.

## 10. Accessibility, permissions and tenant isolation

- Accessibility: keyboard-only completion of every wizard; non-drag alternatives; labelled inputs; error text linked
  to fields (`aria-describedby`); focus management in wizards; colour never the only signal (status badges with text);
  an automated accessibility check in CI (tool choice offline-capable, no new UI framework).
- Permissions: wizards call the same APIs and middleware as the forms; a wizard never widens a role. Steps a user
  cannot do are shown unavailable with a reason (e.g. SUPERVISOR can publish an IVR, deploy shows "an admin deploys
  this").
- SUPER_ADMIN: wizards ask for a target tenant in All Tenants mode; selected-tenant mode limits to that tenant.
- Tenant isolation: simulator, dependency and preview APIs are tenant-scoped; the call-flow map never shows another
  tenant's objects; shared platform trunks shown by name only.
- Model A: previews state which customer resources are read-only and when a server-wide reload is needed (D2c).

## 11. Decisions needed before Track U builds

| # | Question | Options | Recommendation |
|---|---|---|---|
| U-D1 | Read-only call-flow map vs frozen "call flow diagrams" exclusion | (a) amend frozen spec for a read-only generated map (b) no map | (a) |
| U-D2 | Visual routing builder vs frozen "visual dialplan designer" exclusion | (a) keep routing form-based; visual only in IVR designer (b) amend frozen spec | (a) |
| U-D3 | Who owns business hours for PBX customers without FS-CC? | (a) FS-CC calendar stays the only owner; FS-ENRS reads it (b) FS-ENRS gets its own calendar and FS-CC reads it (c) two calendars | decide before 1a wizards; recommend (a) while FS-CC is installed, and an owner decision on (b) for PBX-only customers |
| U-D4 | Where does today's Config Center go? | (a) "System Administration › Advanced: FreeSWITCH files", unchanged (b) merged into task pages | (a) |
| U-D5 | Usability targets | per feature, set by owner | owner sets them per brief |

## 12. Phased plan (Track U)

| Step | What | Effort | Depends on | When |
|---|---|---|---|---|
| U0 | Mockups: IA (§5), "Go live" page, gateway page after 0-G, one wizard (Add a phone number) | S | this research | now (design only) |
| U1 | Error catalogue + structured validation for IVR and gateways | M | U0 | with or right after 0-G |
| U2 | Dependency ("where used") service + panels | M | U1 | before or with 0-G D11 delete checks (shared) |
| U3 | One Trunks page (merge the two gateway screens per D7) | S–M | 0-G | after 0-G |
| U4 | "Go live" checklist for IVR (publish, deploy, bind, test) | M | 0c | after 0c |
| U5 | "Add a phone number" wizard | L | 1a (R2), U2 | with 1a |
| U6 | Simulator (routes + IVR) and "Why didn't this call work?" | L | 1a, Phase 2 | with Phase 2 |
| U7 | Emergency service setup guide | M | U5 | after U5 |
| U8 | Hours and holidays as a routing object | M | U-D3 | with 1a/1c |
| U9 | Extensions, devices, ring groups wizards | L | 1b, 1c, 1g | with those milestones |
| U10 | Read-only call-flow map | M | U6, U-D1 | after U6 |
| U11 | Role home pages, accessibility CI check | M | U0 | any time after U0 |

Effort: S ≤ 1 week, M 1–3 weeks, L 1–2 months (same scale as the roadmap). Each step: mockup → brief → owner OK →
build → tests (incl. §6 criteria) → lab check.

## 13. What this proposal does not do

No code, schema, runtime, FreeSWITCH or FS-CC change; no UI change before mockups are approved; no raw XML/Lua for
admins; no xml_curl; no frozen-spec change without the owner's approval (U-D1, U-D2); no change to working screens
other than through approved, page-by-page briefs.
