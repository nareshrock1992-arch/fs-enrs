# FusionPBX ↔ FS-ENRS feature gap analysis

Research date 2026-12-23. FusionPBX `master` 39274834 (5.7.2-12); FS-ENRS main 9b8c512; FS-CC main bb9445b3
(read-only). Evidence and details: [FUSIONPBX_ARCHITECTURE_RESEARCH.md](FUSIONPBX_ARCHITECTURE_RESEARCH.md);
file list: [FUSIONPBX_SOURCE_REFERENCE_INDEX.md](FUSIONPBX_SOURCE_REFERENCE_INDEX.md). Recommendations are
proposals, not approved requirements.

**Revision 2026-12-24.** The owner approved the product direction (D1, ADR-16): FS-ENRS becomes one unified
communications platform with **general-purpose PBX features and Emergency Services**. Every PBX feature marked
"Missing" below is therefore a **planned future FS-ENRS capability**, not an exclusion. A planned capability is not
permission to change a customer-owned FreeSWITCH: in Model A, FS-ENRS writes only resources the customer assigns
(target architecture §0.5). Safety findings from the 2026-12-23 audit are in §2a. How these features should be presented to non-developers
(Track U) is in [FS_ENRS_CONFIGURATION_USABILITY_RESEARCH.md](FS_ENRS_CONFIGURATION_USABILITY_RESEARCH.md).

**Classes (FS-ENRS now):** Already implemented · Partially · Missing · Experimental · Not suitable ·
Needs redesign. **Priority:** P0 (foundation, blocks others) · P1 (next) · P2 (later) · P3 (advanced / optional).

**Ownership rule kept throughout:** FS-CC owns queues, agents, tiers, `callcenter.conf.xml`, the agent desktop
and its softphone (decision 2026-11-28, `docs/dialplan-management/02`). FS-ENRS routes calls *into* FS-CC queues
and never writes FS-CC files. FS-CC stays single-tenant with admin/supervisor roles (owner decision); nothing
here proposes SUPER_ADMIN, OPERATOR, VIEWER or tenants for FS-CC.

## 1. Platform (area A)

| Domain | FusionPBX | FS-ENRS now | Gap | Recommended adoption | Priority |
|---|---|---|---|---|---|
| App structure | PHP pages per app; `app_config.php` declares schema, permissions, defaults (`FP:core/upgrade`, `resources/classes/schema.php`) | **Already implemented** — Express + React + numbered SQL migrations (`EN:backend/src/db/migrate.js`, migrations to 053; a superseded `035_gateway_dialing_policy.sql.superseded` shares number 035) | Not a live clash; only a superseded file | Keep stack; optional CI guard against duplicate numbers | P3 |
| FreeSWITCH config delivery | Lua XML handler serves directory, dialplan, 7 config files from DB, cached (`FP:app/switch/resources/scripts/app/xml_handler/`) | **Partially** — files written to disk: Config Center (`EN:backend/platform/configuration/**`, backup + checksum + drift + rollback), IVR XML (`EN:backend/src/utils/xmlGenerator.js` via `deploymentEngine.js`, atomic, no backup), executor Lua and gateways (non-atomic, no backup) | Three deploy paths with different safety; IVR/gateway bypass Config Center `DeploymentManager` | **Needs redesign:** one publish pipeline for every generated file (ADR-4); keep file mode; add optional `mod_xml_curl` later (ADR-1) | P0 |
| ESL | PHP `event_socket` class per request; services hold long connections (`FP:resources/classes/event_socket.php`) | **Already implemented** — one modesl socket, reconnect, 14 subscriptions (`EN:backend/src/services/eslService.js`) | Single instance; no event replay; dead `CUSTOM enrs::*` handler | Event normaliser + durable event log (ADR-8, ADR-9); remove dead branch | P1 |
| Background jobs | systemd PHP services: xml_cdr, email_queue, fax_queue, event_guard, active_calls (`FP:app/*/resources/service/`) | **Partially** — campaign engine tick + advisory locks (`EN:campaignEngine.js`), startup jobs in `server.js`; PM2 forced to 1 fork | No job framework; jobs tied to the web process | Separate worker process with a DB job table (leader lock) | P1 |
| Caching | file or memcache; keys per lookup; manual invalidation + `fusion::memcache` broadcast (`FP:resources/classes/cache.php`) | **Experimental** — Redis wired for health only (`EN:infrastructure/redis/client.js`) | No cache needed yet (file mode) | Only needed with `mod_xml_curl`; then key by FreeSWITCH lookup, invalidate on publish | P3 |
| Settings hierarchy | default → domain → user settings (`FP:resources/classes/settings.php`) | **Partially** — `system_settings`, `feature_flags` (nothing reads flags: **simulated**) | No tenant override layer; flags inert | Typed settings registry: global → tenant → user, with schema; wire or remove flags | P1 |
| Logging / observability | `logging` class, log viewer page | **Partially** — structured logger in ~25 files, ~280 `console` calls, no correlation IDs; `metrics.js` never incremented (**experimental**); `/health/full`, `/metrics` unauthenticated | Governance O-1…O-12 not met | Finish logger adoption, correlation IDs, protect health/metrics | P1 |
| Live UI events | `core/websockets` service with per-subscriber permission filter | **Already implemented** — Socket.IO tenant rooms, fail-closed (`EN:socketService.js`) | `esl.status` global (acceptable) | Keep; add resume-from-sequence (ADR-9) | P2 |
| HA / scale | Not documented; memcache broadcast for multi-node cache | **Missing** — fork ×1, in-memory conference registry | No multi-instance story | Stateless API + worker leader + FreeSWITCH node registry (ADR-5, ADR-14) | P2 |

## 2. PBX routing (area B)

| Domain | FusionPBX | FS-ENRS now | Gap | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Dialplan model | `v_dialplans` + `v_dialplan_details` rendered by `dialplan::xml()` into stored `dialplan_xml`; served per context by `dialplan.lua` | **Partially** — R1 only: ownership classes, read-only inspector, write guards (`EN:backend/platform/configuration/.../DialplanInspector.js`, `ownership.js`); R2–R8 designed only (`docs/dialplan-management/IMPLEMENTATION-PLAN.md`) | No routing model or generator | Typed route model (not raw XML rows) → generator → FS-ENRS-owned files (ADR-2) | P0 |
| Inbound (DID) | `v_destinations` → dialplan rows in `public` | **Partially** — `emergency_numbers` service registry (ENS/ERS/IVR/REJOIN/OPEN_ACCESS); only IVR numbers get generated dialplan; ENS/ERS extensions hand-deployed | Manual dialplan for ENS/ERS; no general DID → destination | Number inventory + destinations generated for every service type | P0 |
| Outbound routes | Patterns + up to 3 gateways, `continue_on_fail` causes (`FP:app/dialplan_outbound`) | **Partially** — `dialResolver.js` picks one gateway or default; ENS originate only | No patterns, failover, LCR | Outbound route table with ordered gateways and cause-based failover (ADR-13) | P1 |
| Gateways / trunks | `v_gateways` → `sofia.conf` handler (+ legacy file writer); `rescan`/`killgw` via ESL | **Needs redesign (unsafe)** — CRUD + file deploy (`gatewayXmlGenerator.js`, `gatewayDeployment.js`), per tenant (mig 015); overwrites `sip_profiles/external/<name>.xml` with no ownership check or backup; plaintext password; SUPERVISOR can deploy; delete leaves the gateway live (findings G1–G8, §2a) | Safety + secrets | **0-G gateway safety first**: pipeline, ownership check, prefixed tenant-unique names, backup, rollback, encrypted secrets, lifecycle (ADR-4, ADR-13, ADR-17) | **P0, first** |
| SIP profiles | `v_sip_profiles` (global) | **Already implemented (file-level)** — Config Center sofia provider, SUPER_ADMIN | — | Keep global, SUPER_ADMIN only | — |
| Extensions / directory | `v_extensions` → directory XML via Lua (`FP:.../directory/`) | **Missing (planned PBX capability, D1)** — FS-ENRS reads registrations only (`registrationService.js`) | Needed for the approved PBX scope | New PBX module: users/extensions → FS-ENRS-owned directory files through the pipeline (ADR-1 files; xml_curl only after a frozen-spec change); Model A only inside an ownership grant (ADR-17) | P1 |
| Forward / DND / follow-me | Directory variables + Lua at call time (`FP:app/call_forward`, `follow_me`) | **Missing** | — | Per-extension call-handling rules evaluated by one runtime script | P1 |
| Ring groups | Thin dialplan stub → `ring_groups` Lua reads DB at call time | **Missing** (ERS ring-all exists for responders: `EN:ersRingService.js`) | — | Reuse ERS ring engine ideas; generic hunt groups | P2 |
| Pickup / park / intercept | Stock global dialplan feature codes | **Missing** (SEC-8 disabled stock spy codes on lab) | Feature codes must respect SEC-8 policy | Feature-code registry with permission and tenant checks (R3) | P2 |
| Time conditions / holidays | Dialplan conditions from presets | **Already implemented (via FS-CC)** — M4c business hours node uses FS-CC calendar (`EN:fsccClient.js`, `ensCallWindow.js`) | Hours depend on FS-CC being reachable (fail-soft) | Keep one calendar owner; expose as a routing condition too | P2 |
| Call block / restrictions | `call_block` Lua (hard-coded domain fallback), `toll_allow` | **Missing** | — | Policy rules in the route model (ADR-2) | P2 |
| Failover | ordered bridges + causes; no health | **Missing** | — | Gateway health from `sofia xmlstatus` + ordered failover (after 0-G) | P1 |
| Call waiting, speed dial, paging / intercom | Not studied in this research [?] | **Missing (planned PBX capability)** | — | Part of the call-features module; feature codes under SEC-8 policy | P2 |
| Caller ID management | Caller-ID settings per extension and route (research Part 2 §5) | **Missing** as a managed feature [?] (ENS caller ID not re-checked) | — | Caller-ID rules per extension and outbound route (ADR-2) | P1 |
| Music on hold | Music-on-hold app (research C4) | **Missing** as a managed resource [?] | — | MOH classes as a managed resource through the pipeline | P2 |
| Voicemail / voicemail to email | Voicemail tied to the extension directory (Part 2 §4); `email_queue` service (A9) | **Missing (planned PBX capability)** | — | Voicemail module with tenant storage and retention; email via the platform notification service | P2 |
| Operator / switchboard panel | `operator_panel` over websocket | **Missing** | — | Later, on the platform event log (ADR-8) with tenant checks on every action | P3 |

## 2a. Safety findings in today's code (2026-12-23 audit, verified)

**Status 2026-12-25:** the gateway findings below (0-G track) are addressed by 0-G1, merged as fs-enrs PR #20, #21 (migration 055) and #22 (D-2 removal), main 02f7b89, lab check PASS 2026-12-25. Password encryption at rest (G4, database part) stays with 0-G2. G9–G10 (IVR files) are milestone 0c.

| # | Finding | Evidence | Track |
|---|---|---|---|
| G1 | Gateway deploy writes `sip_profiles/external/<name>.xml` with plain `writeFile`: no existence/ownership check, no backup, no temp + rename | `EN:backend/src/services/gatewayDeployment.js:18-34` | 0-G |
| G2 | File name = gateway name only; uniqueness is per (tenant, name), so tenants and customer files can collide | `gatewayDeployment.js:19`; `migrations/046_gateway_soft_delete_fix.sql:16-18` | 0-G |
| G3 | Every deploy runs `reloadxml` + `sofia profile external rescan` on the live server | `gatewayDeployment.js:39,43` | 0-G |
| G4 | Gateway password plain text in DB and in a 0644 file | `gatewayController.js:15,50`; `gatewayXmlGenerator.js:27`; `gatewayDeployment.js:34` | 0-G |
| G5 | Delete soft-deletes the row only; the file stays and the gateway stays registered | `gatewayController.js:104-113` | 0-G |
| G6 | SUPERVISOR can create/edit/deploy/delete gateways; any signed-in role can list | `routes/v1/gateways.js:9-13`; `rbac.js:25` | 0-G |
| G7 | Config Center (SUPER_ADMIN only, `routes/v1/platformConfig.js:76`) can also write gateway/profile files, incl. discovered customer files and FS-ENRS-generated gateway files; no ownership guard outside dialplan paths; no lock shared with the gateway writer. Risk: a SUPER_ADMIN edits a customer file in Model A, or two writers on one gateway file | `platform/configuration/deploy/AtomicWriter.js:32-35`; `DeploymentManager.js:478-489`; `providers/index.js:41-121` | 0-G |
| G4b | Create and update return the whole row, **password included** (`RETURNING *`) | `controllers/gatewayController.js:52,91` | 0-G |
| G8 | Gateway files are never classed FS-ENRS-owned (no caller passes `gatewayNames`) | `platform/configuration/ownership/ownership.js:115` | 0-G |
| G9 | IVR deploy overwrites `enrs_ivr.xml` (atomic) and `ivr_executor.lua` (plain) with no ownership check, backup or rollback; files stay when verify fails; ESL failure only a warning | `services/deploymentEngine.js:165-188,239-240,332-375` | 0c |
| G10 | Internal API key embedded in the generated Lua (0640) | `utils/luaGenerator.js:51,64`; `deploymentEngine.js:168` | 0c |
| G11 | Docs contradict the gateway code (restart vs external rescan; internal vs external profile) | `docs/21-organization-guide.md:173`; `docs/03_API_REFERENCE.md:641`; `docs/06-xml-generation-pipeline.md:172` | 0h docs |
| G13 | Profile fixed to `external` in code, against the frozen "never hardcode paths" rule and the 2026-12-06 decision | `gatewayDeployment.js:19` | 0-G |
| G14 | No audit record for any gateway action | `gatewayController.js` (no audit call) | 0-G |
| G15 | Deploy "success" whenever the name appears in `sofia status gateway` output, whatever the state | `gatewayDeployment.js:50-60` | 0-G |
| G16 | Inactive gateway can still be deployed | `gatewayDeployment.js:23-27` (no `is_active` check) | 0-G |
| G17 | After a gateway edit, `rescan` alone may not apply changed settings (FreeSWITCH documents `killgw` + `rescan` for changes) [?] — to prove in the lab | `gatewayDeployment.js:43` | 0-G |
| G18 | Gateway file is 0644 and `applyFsGroup` is not used (IVR Lua uses 0640 + `FS_GID`) | `gatewayDeployment.js:34`; `deploymentEngine.js:140-160` | 0-G |
| G19 | API allows renaming a gateway on update (`name = COALESCE($3, name)`), though the screen disables it; a rename breaks ENS/ERS name references and the file mapping | `gatewayController.js:62-90`; `TelephonyGateways.jsx:130` | 0-G1 |
| G20 | Setting a default outbound gateway as SUPER_ADMIN in All Tenants clears `is_default_outbound` on **every tenant's** gateways (`$1::int IS NULL OR tenant_id = $1` with a null tenant) — changes other tenants' ENS default dialling | `gatewayController.js:68-73` | 0-G1 |
| G12 | Safe today: dialplan writes via Config Center (marker + checksum, refuse customer files); legacy-extension disable checks ownership; audio/recording paths guarded | `ownership.js:96-106`; `diagnosticsService.js:325-330`; `mediaDependencyService.js:782-788` | — |

## 3. IVR / call flow (area C)

| Domain | FusionPBX | FS-ENRS now | Gap | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Model | `v_ivr_menus` / `v_ivr_menu_options` rows; `ivr.conf.lua` builds menus recursively | **Already implemented (better)** — JSON graph, 21 node types (`EN:backend/src/nodeTypes/registry.js`), validator (`ivrGraphValidator.js`) | — | Keep | — |
| Drafts / versions | None | **Already implemented** — draft hash + 409 conflict, immutable `ivr_flow_versions`, version drawer (`EN:frontend/src/components/ivr/panels/VersionDrawer.jsx`) | No live-version pointer → rollback = re-publish; no server-side diff | Live pointer + one-click rollback + diff (ADR-3) | P1 |
| Execution | `ivr` dptools app | **Already implemented** — one generic `ivr_executor.lua` fetches graph at call time via internal API | Executor written non-atomically; key embedded in file | Atomic write via pipeline; key from env/secret file | P1 |
| Reusable components | Sub-menus only | **Missing** | Sub-flows | Sub-flow node + flow library, versioned references | P2 |
| Simulation / test | None | **Partially** — Lua harness (`docs/ivr/lua-harness.md`), "Test an entry" in Menu panel | Not productised | Flow simulator in the builder (no call) | P2 |
| Prompts / TTS | recordings (base64 or files), phrases, streams | **Already implemented** — media library + Piper TTS (`EN:mediaLibraryController`, `piperClient.js`) | 3 overlapping upload APIs; cold TTS 12–16 s | Consolidate uploads; pre-render TTS at publish | P2 |
| Docs | — | **Needs redesign** — `docs/architecture/IVRArchitecture.md` describes per-version Lua files and old node names | Stale docs | Refresh from `registry.js` | P2 |

## 4. Contact centre (area D)

| Domain | FusionPBX | FS-ENRS now | FS-CC (reference) | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Queue/agent/tier config | DB rows → `callcenter.conf.lua`; live patch via `callcenter_config`; replies unchecked; queue edits need manual reload (`FP:app/call_centers/cmd.php`) | **Not suitable to build** — FS-CC owns it; FS-ENRS reads eligibility (`eslService.getQueueEligibility`) | Safe merge + backup + atomic + reload when queue empty (`CC:backend/utils/queueXml.js`), drift check | Keep FS-CC; FS-ENRS only routes in (ADR-7) | — |
| Live view | AJAX poll 1.5 s, 3 ESL list commands per viewer | — | ESL `callcenter::info` events, Live Ops workspace | FS-CC ahead; nothing to adopt | — |
| Agent login/states | Feature codes *22/*23/*24, plaintext PIN, no break codes | — | Desk states + break codes + PIN hash | FS-CC ahead | — |
| Listen / whisper / barge | Eavesdrop in Active Call Center; whisper/barge in operator panel | — | M3 with audit, stock spy codes disabled | Adopt FusionPBX's "supervisor already on a call" guard as a check in FS-CC backlog | P3 |
| Reporting, SLA, wrap-up, callbacks, QM | None beyond `v_xml_cdr` cc_* columns | — | M1, M2, M5, M8, QM-1, one SLA formula | FS-CC ahead | — |
| Missing in both | — | — | — | Skills routing, caller priority, estimated wait time, keep-place callback (FS-CC roadmap RT-1, M8 S6) | P2 |
| Announcement stop on answer | `announce_break.lua` | — | `positionAnnouncer.js` [?] break-on-bridge not verified | Verify in FS-CC; small fix if missing | P3 |

## 5. Conference (area E)

| Domain | FusionPBX | FS-ENRS now | Gap | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Rooms / PINs | `v_conference_centers`, `v_conference_rooms` (moderator + participant PIN, clear text) | **Partially** — ERS conference bridges per incident (`Lua-scripts/ers_conference_bridge.lua`, ERS controllers) | No general PIN rooms | Generic room resource with hashed PINs (ADR-11) | P2 |
| Profiles / caller controls | DB tables served as `conference.conf` | **Partially** — Config Center conference provider (file level) | No per-room profile choice in UI | Profile catalogue in Config Center | P2 |
| Live control | Event-driven service, per-action permissions | **Already implemented (richer)** — kick/mute/lock/record/transfer/promote/say/floor via ESL, tenant-owned via incident | — | Keep; generalise to non-ERS rooms | P2 |
| Session history | `v_conference_sessions`, member details | **Missing** | No history tables | Add session + member history from `conference::maintenance` events | P2 |
| ERS settings enforcement | — | **Partially** — migration 027 fields + `MODERATOR_JOIN` stored, not enforced (ISSUE-006/007) | Open bug | Enforce or hide (ENRS track) | P1 |

## 6. WebRTC / softphone (area F)

| Domain | FusionPBX | FS-ENRS now | FS-CC | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Browser phone | None in core; `ws/wss-binding` disabled samples; docs mention an optional SIP.js phone app | **Missing** | Production: SIP.js 0.21.2, ticket relay, single-use ticket per reconnect (`CC:agent-desktop/src/features/softphone/`, `backend/services/sipRelayService.js`) | Reuse FS-CC softphone pattern as a shared package later; never build a second engine (ADR-12) | P2 |
| STUN/TURN | None | — | `iceServers: []` (no TURN) | coturn with time-limited credentials from the ticket endpoint | P1 (for remote agents) |

## 7. Provisioning (area G)

| Domain | FusionPBX | FS-ENRS now | Gap | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Device config | MAC lookup, 1,044 vendor templates, `v_devices`, lines, keys, profiles; **open by default**, plaintext SIP passwords, auto-insert unknown MACs | **Missing** | Whole module | Vendor manifest plug-ins, logic-less templates, per-device token, pending-device approval (never open by default) | P3 |
| Registrations / BLF | `sofia xmlstatus`; `blf_subscribe.lua` | **Already implemented (read-only)** registrations | BLF not needed until PBX module | Later with PBX | P3 |

## 8. CDR, recordings, reporting (area H)

| Domain | FusionPBX | FS-ENRS now | FS-CC | Recommended adoption | Priority |
|---|---|---|---|---|---|
| CDR import | `mod_xml_cdr` spool files + inotify service with failed dirs; optional HTTP | **Missing** (ENS/ERS own tables only) | Own call tables from ESL | Spool-file CDR ingest (no lost CDR when API down) for PBX calls | P1 |
| Recordings | View over `v_xml_cdr` paths; no hash, no legal hold | **Partially** — file-based, retention advisory only, never deleted (`EN:recordingController.js`) | Storage provider, sha256, legal hold, nightly purge, ticketed playback (CN-8) | Port FS-CC recording design (same ideas, FS-ENRS code) | P1 |
| Reports | Hourly ASR/ALOC stats | **Already implemented** for ENS/ERS + XLSX/CSV (`EN:routes/v1/reports.js`) | Rich CC reports | Shared reporting model later (ADR-8) | P2 |
| Retention | `database_retention_days` per domain | **Missing** | Recording keep period | Retention policy per tenant per data type | P1 |

## 9. Multi-tenancy (area I)

| Domain | FusionPBX | FS-ENRS now | Gap | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Tenant identity | `domain_name` = SIP realm + dialplan context; shared `global`/`public` contexts; global profiles and ACLs | **Already implemented (stronger)** — integer `tenant_id` (`schema.sql:24`) from JWT, `tenantScope.js` (`effectiveTenantId`, `requireTenantForWrite`, `resolveCreateTenant`), SUPER_ADMIN All Tenants | `tenant_id` nullable on parents, absent on children (locations, departments, contacts, groups rely on joining `organizations`); `audit_logs` global | Make tenant_id NOT NULL where possible; isolation test for every by-id lookup; tenant audit (ADR-6) | P0 |
| Organisations | Sub-domains (`domain_parent_uuid`) | **Already implemented** — each organisation belongs to exactly one tenant (`schema.sql:56`, `tenantScope.js:114`); `tenant_mappings` M:N dropped by migration 041; not a security boundary | Org create skips `validateTargetTenant` (`organizationController.js:77`) | Keep organisations; no collapse into tenants (tenant-unification Part 2 not needed) | P2 |
| Sites | — | **Missing** — no site concept; locations are building/floor/room/address under an organisation | Needed for site-aware emergency and PBX routing | Optional Site level (D3 open, ADR-19); locations keep their meaning | P1 after D3 |
| Contact identity across tenants | — | **Needs decision** — migration 051 makes contact mobile/extension unique platform-wide | Cross-tenant hint; same person cannot be a contact in two tenants | Owner decision D4 (keep or per tenant) | P2 |
| Module entitlements | Not in core | **Missing** (`feature_flags` inert) | Needed for PBX-only / Emergency-only / both | Future design brief (ADR-18); entitlement + role check in the backend | P3 (future) |
| Tenant on FreeSWITCH | Context per domain | **Missing** — generated dialplan has no tenant context model | Needed for PBX | Context per tenant + numbers assigned by SUPER_ADMIN (decision 2026-11-28) | P1 |
| Limits | Row counts checked in page code only (`FP:app/extensions/extension_edit.php`); `domain_limits` = widget | **Missing** | — | Limits enforced in the API/DB layer, not pages | P2 |
| Admin leaks | — | **Partially** — `/deployment/diagnostics`, `/paths`, `/esl` (GET) open to tenant ADMIN/OPERATOR (`routes/v1/deployment.js`, `adminOrOp`), showing FreeSWITCH paths and ESL host; tenant ADMINs read global `system_settings` **by design** (`routes/v1/settings.js` comment) | Platform details visible to tenants | Proposal: diagnostics → SUPER_ADMIN only (changes what tenant admins see today: owner approval); keep settings read, but mask anything sensitive | P0 |

## 10. Security / admin (area J)

| Domain | FusionPBX | FS-ENRS now | Gap | Recommended adoption | Priority |
|---|---|---|---|---|---|
| Roles / permissions | Groups + hundreds of `noun_verb[_domain|_all]` permissions; group levels cap assignment | **Already implemented** — 5 roles (`EN:rbac.js`, `permissions.js`); exact-role lists, VIEWER nearly empty | Coarse | Keep the 5-role hierarchy; add named capabilities under roles (never weakening SUPER_ADMIN rules) | P2 |
| Sessions / tokens | PHP sessions, remember-me, TOTP/WebAuthn plugins | **Partially** — 15 min JWT + 7 d refresh; access tokens not revocable (no DB read) | Revocation, MFA | Session table + revocation (pattern from FS-CC F-1a/F-1d), MFA later | P1 |
| API keys | Plaintext `api_key`, accepted as `?key=` | **Partially** — single shared `INTERNAL_API_KEY` for Lua | Tenant-blind key | Keep header-only; per-node keys; never in URL | P1 |
| Command execution | Raw XML dialplan editor = arbitrary apps; websocket hangup/eavesdrop without domain check | **Already implemented (safe)** — no raw command UI; allow-listed ESL calls | — | **Avoid** raw XML editing and unchecked live-control | — |
| ESL security | Default `ClueCon` fallback | **Partially** — warn only on `ClueCon` (KF-34) | Lab still default | Refuse default in production (CN-5, owner) | P0 |
| Secrets | Plaintext SIP, gateway, provisioning, API secrets | **Partially** — gateway passwords plaintext | — | Encrypted secret store (ADR-6) | P0 |
| Audit | Optional `v_database_transactions` after commit | **Partially** — `audit_logs` global, partial | — | Tenant-scoped audit in the same transaction | P1 |
| Brute force | `event_guard` (registration failures → firewall) | **Missing** | — | SIP auth-failure monitor → alert (block only with owner OK) | P2 |

## 11. Patterns we will not adopt

| FusionPBX pattern | Why not |
|---|---|
| Form rows **and** raw XML for the same dialplan | Two sources of truth; edits silently overwrite each other |
| Domain name as tenant key; shared global contexts | Renaming a domain breaks routing; cross-tenant leaks through shared contexts |
| Provisioning open by default with plaintext SIP passwords | Anyone guessing a MAC gets credentials |
| Live control without tenant ownership check | One tenant could hang up or listen to another's call |
| Limits enforced in page code | Bypassed by any other write path |
| Polling ESL per viewer every 1.5 s | Load grows with viewers; events are cheaper |
| PHP + jQuery server pages | Not our stack; no reason to change |

## 12. Top gaps in order (feeds the roadmap)

0. **P0, first — gateway safety 0-G (G1–G8), then IVR files through the pipeline 0c (G9–G10).**
1. P0 — One safe publish pipeline for every generated file; secrets encrypted; tenant isolation gaps closed.
2. P0 — Routing model R2 (numbers → destinations, generated per tenant context).
3. P1 — PBX core: extensions/directory, forwarding/DND, outbound routes with failover, CDR spool ingest.
4. P1 — IVR live-version pointer, rollback and diff; executor atomic write.
5. P1 — Recording lifecycle (retention, purge, legal hold, hash) on FS-CC's design; session revocation.
6. P2 — Conference rooms and history; ring groups; feature codes under SEC-8 policy; event log; worker process.
7. P3 — Provisioning, BLF, multi-node, omnichannel, AI.

## Appendix — FS-ENRS current state (verified in code 2026-12-23)

Full inventories: platform (`EN-1`) and telephony (`EN-2`) notes, merged into the research document, Part 1 and
the classification below.

| Component | Status | Evidence |
|---|---|---|
| Auth, RBAC, REST tenant isolation, Socket.IO tenant rooms | Production-ready | `middleware/auth.js`, `rbac.js`, `tenantScope.js`, `socketService.js`, isolation tests |
| ENS campaign engine, ERS ring-all/conference/overflow | Production-ready (single instance) | `campaignEngine.js`, `ersRingService.js`, `ersInternalController.js` |
| IVR builder, validator, versions, Lua/XML generation | Production-ready | `nodeTypes/registry.js`, `luaGenerator.js`, `xmlGenerator.js`, `deploymentEngine.js`, CI Lua/XML gates |
| Config Center (vars, switch, event_socket, acl, sofia, conference, gateway, dialplan files) | Production-ready (SUPER_ADMIN, file-level) | `backend/platform/configuration/**` |
| Dialplan R1 (ownership, inspector, guards) | Incomplete (R2–R8 designed only) | `ownership.js`, `DialplanInspector.js` |
| Gateways per tenant | Incomplete (non-atomic, plaintext secret) | `gatewayDeployment.js`, `gatewayXmlGenerator.js` |
| Registrations, queue eligibility | Production-ready (read-only) | `registrationService.js`, `eslService.getQueueEligibility` |
| Reports ENS/ERS + export; recordings; media library; Piper TTS | Production-ready (recordings: no retention/purge) | `routes/v1/reports.js`, `recordingController.js`, `mediaLibraryController`, `piperClient.js` |
| ERS conference settings (027, `MODERATOR_JOIN`) | Incomplete (stored, not enforced) | ISSUE-006/007 |
| Structured logging, audit | Incomplete | `infrastructure/logger.js`, `routes/v1/audit.js` |
| Metrics, Redis, event bus | Experimental (unused) | `infrastructure/metrics.js`, `redis/client.js`, `InProcessEventBus.js` |
| Feature flags | Simulated (nothing reads them) | `routes/v1/settings.js` |
| Extensions/directory, WebRTC, provisioning, CDR import, AI beyond TTS, HA | Absent (PBX items are planned capabilities, D1) | — |
| Queues/agents | Absent by design (FS-CC owns them) | — |
| Open issues | ISSUE-002 live (now authenticated), ISSUE-006/007 open, ISSUE-008/009 partly mitigated (`recoverStaleDialing`), ISSUE-010 fixed | `routes/v1/contacts.js`, `campaignEngine.js`, `socketService.js` |
| Stale docs | `docs/03-freeswitch-integration.md` (7 vs 14 subscriptions, `ENS_ORIGINATE_MODE`), `CONNECTING_A_PBX.md` fallback, `IVRArchitecture.md`, `docs/index.md` (33 tables / 17 nodes), dialplan plan header | — |
