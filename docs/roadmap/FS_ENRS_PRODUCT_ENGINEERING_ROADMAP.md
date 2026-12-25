# FS-ENRS product and engineering roadmap (proposal)

Status: **proposal for the owner's decision, 2026-12-23; revised 2026-12-24.** The product direction (D1: one
FS-ENRS platform with PBX **and** Emergency Services, ADR-16) is approved; no phase or milestone is approved or
scheduled. Each phase and each
milestone needs its own brief, owner approval, branch, routed reviews and lab check (`cx-feature` workflow).
Based on: [research](../architecture/FUSIONPBX_ARCHITECTURE_RESEARCH.md),
[gap analysis](../architecture/FUSIONPBX_FS_ENRS_FEATURE_GAP_ANALYSIS.md),
[target architecture](../architecture/FS_ENRS_TARGET_ARCHITECTURE.md),
[decision register](../architecture/FS_ENRS_ARCHITECTURAL_DECISION_REGISTER.md). Existing plan this continues:
`docs/dialplan-management/IMPLEMENTATION-PLAN.md` (R1 done; R2–R8 here mapped to phases 1–2).

## How to read this

- **Complexity:** S (≤ 1 week), M (1–3 weeks), L (1–2 months), XL (> 2 months) of focused work.
- **Priority:** P0 (do first) … P3 (later / optional).
- **Tiers:** **MVP** = smallest useful slice · **Production** = safe for customers · **Advanced** = later.
- **Never break existing deployments:** every milestone is additive, behind a per-tenant switch when it changes
  calls, with backup and undo; existing ENS/ERS/IVR calls keep their behaviour until a tenant is migrated.
- Owner approval is always needed for: merges, lab deploys, live call behaviour, schema migrations, FreeSWITCH
  config changes, security policy (`~/.claude/CLAUDE.md`).
- **FS-CC is untouched by this roadmap.** Where FS-ENRS needs something from FS-CC (call correlation id, queue
  targets), it is a separate FS-CC brief under FS-CC's own rules.

## Six tracks (2026-12-24)

The broader product scope must not delay the safety work. Work is split into six tracks:

| Track | What | Phases / milestones | Gate |
|---|---|---|---|
| **S. Immediate safety and reliability** | Fix verified unsafe behaviour in today's code | **0-G gateway safety (first)**, 0a diagnostics access, 0c IVR files via pipeline, known ENRS issues | owner OK per brief; does not wait for D2–D5 |
| **F. Product architecture foundation** | Common platform pieces both PBX and Emergency need | rest of Phase 0 (secrets, sessions, tenant audit, event log, worker, docs); tenant-unification step 5; ownership grants design (D2) | owner OK per brief; schema items need schema approval |
| **P. PBX capability development** | General-purpose PBX features (target architecture §0.2) | Phase 1 (PBX foundation), 2, 4, 9 provisioning | design first; Model A only inside ownership grants; D2 details |
| **E. Emergency capability development** | Emergency Services as a first-class area | Phase E below; site-aware operations after D3 | per brief; D3 for site features |
| **U. Configuration usability and no-code administration** | Guided, plain-language administration for non-developers on top of the typed models (research: `docs/architecture/FS_ENRS_CONFIGURATION_USABILITY_RESEARCH.md`) | Track U below; runs alongside P, never instead of S | mockup gate per screen; frozen-spec decisions U-D1/U-D2 for call-flow map and visual routing |
| **M. Module entitlements and licensing (future)** | Per-tenant module enablement; licensing later | Phase M below (design brief only) | owner decisions on packages, licence type, enforcement — none made |

Phases 3 (FS-CC integration), 5 (WebRTC, ADR-12 deferred), 6 (multi-node / HA, D5 open), 7, 8 and the rest of 9
stay **deferred**.

## Overview

| Phase | Name | Priority | Complexity | Depends on |
|---|---|---|---|---|
| 0 | Foundations | P0 | L | — |
| 0-G | Gateway safety | **P0, first** | M | — |
| 1 | PBX foundation (numbers, routing, extensions) | P1 | XL | 0, 0-G |
| 2 | Dialplan + IVR designer | P1 | L | 0 (routing part of 1) |
| 3 | Contact centre integration | P1 | M | 1, 2 (FS-CC owns CC) |
| 4 | Conference | P2 | M | 0 |
| 5 | WebRTC / desk | P2 | M | 1 |
| 6 | Multi-tenant + distributed | P2 | XL | 0, 1 |
| 7 | Omnichannel | P3 | L | 0 (events), 6 |
| 8 | AI | P3 | XL | 0, 7 |
| 9 | Analytics + ecosystem | P3 | L | 0, 1 |

```mermaid
flowchart LR
  PG[0-G Gateway safety] --> P0
  P0[0 Foundations] --> P1[1 PBX foundation] --> P3[3 CC integration]
  P0 --> P2[2 Dialplan + IVR] --> P3
  P0 --> P4[4 Conference]
  P1 --> P5[5 WebRTC]
  P0 --> P6[6 Multi-tenant + distributed]
  P1 --> P6
  P0 --> P9[9 Analytics]
  P6 --> P7[7 Omnichannel] --> P8[8 AI]
```

---

## Milestone 0-G — Gateway safety (P0) — 0-G1 DONE 2026-12-25 (PR #20–#22, main 02f7b89, lab PASS); 0-G2 open

**Why first.** Verified in code (2026-12-23 audit, findings G1–G8): gateway "Deploy" writes
`sip_profiles/external/<name>.xml` with a plain write, no existence or ownership check, no backup and no undo
(`backend/src/services/gatewayDeployment.js:18-44`); the name has no tenant prefix, so tenants and customer files
can collide; every deploy runs `reloadxml` + `sofia profile external rescan`; the password is plain text in the DB
and in a 0644 file; delete only soft-deletes the row and leaves the gateway live; SUPERVISOR can create, edit,
deploy and delete gateways (`routes/v1/gateways.js:9-13`, `rbac.js:25`); Config Center can also write the same
files with no ownership guard outside dialplan paths (`AtomicWriter.js:32-35`, `DeploymentManager.js:478-489`);
gateway files are never recognised as FS-ENRS-owned (`ownership.js:115`). On a customer-owned FreeSWITCH this can
replace a customer trunk file with no recovery.

| Item | Detail |
|---|---|
| Must address | ownership verification (marker + checksum, refuse unmarked files); customer-file protection (Model A: never write a customer file, Config Center read-only for customer gateway/profile files); safe atomic deployment through the pipeline; backup and rollback; tenant-unique, prefixed gateway file names; gateway lifecycle and deletion (remove the file and `killgw`, never delete a non-FS-ENRS file); secret encryption at rest and tighter file permissions; SUPERVISOR removed from gateway write/deploy; Config Center ownership enforcement for `sip_profiles/`; controlled reload/rescan (no rescan on ESL failure paths without status, per-gateway commands where possible); audit and recovery (who deployed what, restore from backup) |
| Owner direction (2026-12-24) | D6 option B (no xml_curl), D7 option A (`sip_gateways` authoritative, files generated FS-ENRS-managed), D2a–D2d (grant per server, recorded by SUPER_ADMIN, Model A confirmation, `enrs_gw_<id>.xml`, gateway names unchanged), D8–D11, D12 direction only (separate key-management review first), D13 automatic rollback disabled. Direction only: implementation, migration, lab deploy, commit and release each still need approval |
| Not in 0-G | outbound failover, gateway health/ping (ADR-13), new PBX features |
| Tests | refuse-to-overwrite unmarked file; tenant name collision; atomic write; rollback on failed verify; delete removes only marked file; SUPERVISOR 403; Config Center refuses customer file; GOVERNANCE §8 isolation set incl. SUPER_ADMIN All Tenants and selected tenant |
| Brief / plan | `FS-ENGINEERING/feature-briefs/enrs-0g-gateway-safety.md` (brief) · `FS-ENGINEERING/feature-briefs/enrs-0g1-implementation-plan.md` (0-G1 plan); 0-G1 implemented and merged 2026-12-25 |
| Split (D14) | **0-G1** file ownership, safe deployment, permissions, Config Center protection (`sip_profiles/` only, D15), RBAC, audit, ENS campaign guard (D16), ownership row (D17). **0-G2** database password encryption, key management, backfill, recovery: after its own migration and security review; 0-G1 does not wait for it |

**Scope and sequence of 0-G, 0a and 0c.**
- **0-G** builds the shared piece: a deploy path in `DeploymentManager` for **Generated XML** owned by a module
  (ownership check, backup, atomic write, controlled reload, verify, version, audit; automatic rollback off), used
  first by gateways.
- **0a** (diagnostics and health access) touches no deploy code and can run **at the same time** as 0-G.
- **0c** (IVR files, G9–G10) **reuses** the 0-G deploy path for `enrs_ivr.xml` and `ivr_executor.lua`, so it starts
  after 0-G is merged. It must prove byte-identical output and pass a real emergency call.

## Phase 0 — Foundations (P0, L)

**Objective.** Make every later phase safe: one publish pipeline, closed isolation gaps, secrets, events, sessions.

| Item | Detail |
|---|---|
| Features | F0.1 isolation fixes (behaviour change for tenant admins, owner approval): `/deployment/diagnostics`, `/paths`, `/esl` → SUPER_ADMIN only; `GET /settings` stays readable by tenant ADMINs (deliberate today) but sensitive values masked; auth on `/health/full` and `/metrics` (or loopback/token like FS-CC CN-4). F0.2 one publish pipeline: IVR XML, executor Lua and gateway files go through the Config Center `DeploymentManager` (atomic, backup, version, drift, rollback). F0.3 encrypted secrets for gateway passwords (and future provisioning). F0.4 session table + access-token revocation + idle timeout. F0.5 tenant-scoped audit (`audit_logs.tenant_id`, written in the same transaction). F0.6 platform event envelope + `platform_events` log (normaliser beside the existing ESL handlers; remove dead `enrs::` branch). F0.7 worker process (jobs out of the web process, leader lock). F0.8 observability: correlation ids, finish logger adoption, wire or remove `feature_flags` and `metrics.js`. F0.9 docs refresh: `docs/index.md`, `03-freeswitch-integration.md`, `IVRArchitecture.md`, `CONNECTING_A_PBX.md`, dialplan plan header; optional CI guard against duplicate migration numbers (today only a superseded file shares 035). |
| Reuse | Config Center (`backend/platform/configuration/**`), `tenantScope.js`, `socketService.js` rooms, logger, CI gates |
| New | `platform_events`, `sessions`, secret store (key file), worker entry point |
| Architecture | ADR-4 (safe publish), ADR-6 (isolation), ADR-8 (events), ADR-9 (real time) |
| DB | additive: `sessions`, `platform_events` (partitioned by day), `audit_logs.tenant_id`, secret columns (encrypted) |
| FreeSWITCH | No call change. Same files, now written via the pipeline (byte-identical output proven by tests) |
| API | 403 for tenant users on diagnostics/settings; `/api/v1/events?since=seq`; session admin endpoints |
| Frontend | Session list (SUPER_ADMIN/ADMIN), "drift detected" banner reused for IVR/gateways |
| Risks | Pipeline move changes deploy timing; mitigated by output-equality tests and lab dry run |
| Tests | Byte-equality of generated files old vs new path; rollback test; isolation tests per GOVERNANCE §8 (SUPER_ADMIN All Tenants, selected tenant, tenant roles, foreign refs); revocation test |
| Acceptance | All FS-ENRS-written files show version + rollback in Config Center; tenant ADMIN gets 403 on diagnostics (approved change); revoked user is cut off within one request; events replay after reconnect |
| MVP / Prod / Adv | MVP F0.1–F0.3 · Production + F0.4–F0.7 · Advanced F0.8 full metrics |
| Not yet | Redis, xml_curl, multi-node, any UI redesign |

**Milestones (each its own PR):** **0-G gateway safety (M, first; replaces and widens the earlier 0b)** → 0a isolation fixes (S) →
0c IVR files via pipeline (M) → 0d sessions + revocation (M) → 0e tenant audit (S) → 0f event log + normaliser (M)
→ 0g worker (M) → 0h docs refresh (S).

## Phase 1 — PBX foundation (P1, XL; track P)

**Objective.** Real PBX basics so FS-ENRS can serve enterprise phones and trunks as well as emergency services
(approved direction D1). **Design first:** each milestone starts with a brief and, for screens, a mockup.

**Model A rule.** In a customer-owned FreeSWITCH every Phase 1 write (directory, dialplan, gateways) happens only
inside an ownership grant the customer gave (target architecture §0.5). Customer extensions, registrations,
phones, profiles and normal dialplan stay protected. Model B can use the whole server through the pipeline.
**Depends on:** 0-G and 0c done; D2 grant design; D3 for any site link.

| Item | Detail |
|---|---|
| Approval | **NEEDS OWNER APPROVAL** per milestone: new dialplan/directory files, outbound failover and gateway `ping` options change live call behaviour (before/after stated in each brief) |
| Features | Number inventory (extend `emergency_numbers` to all DIDs, assigned per tenant by SUPER_ADMIN); inbound destinations for every service type (ends hand-written ENS/ERS dialplan); extensions + SIP directory (users, passwords hashed for UI, SIP secret encrypted); call-handling rules (forward always/busy/no answer, DND, follow-me); outbound routes (patterns, ordered gateways, cause-based failover, caller ID rules, emergency number guard); trunk health from `sofia xmlstatus`; CDR spool ingest (`mod_xml_cdr` files → worker); recording lifecycle (retention, purge, legal hold, sha256) on FS-CC's CN-8 design; hunt groups (P2 slice); feature codes registry under SEC-8 policy (R3) |
| Reuse | Gateways (mig 015), `dialResolver.js`, registrations, Config Center, ERS ring engine ideas, FS-CC recording design (ideas, not code copy) |
| New | `numbers`, `destinations`, `extensions`, `call_rules`, `outbound_routes`, `route_versions`, `cdr`, `recordings` (extended) |
| Architecture | ADR-1 (file generation now), ADR-2 (typed route model), ADR-13 (multiple SIP providers) |
| DB | New tables, additive; `emergency_numbers` stays and is linked (no rename) |
| FreeSWITCH | New FS-ENRS-owned dialplan + directory files per tenant context; `public` context entries for assigned DIDs only; one generic `call_rules.lua` |
| API | `/api/v1/numbers`, `/destinations`, `/extensions`, `/routes/outbound`, `/routes/simulate`, `/cdr`, `/recordings` |
| Frontend | Numbers, Extensions, Outbound routes, Trunks health, Call history; admin's words ("When nobody answers…") |
| Risks | Breaking existing customer dialplans → generate only FS-ENRS-owned files, order verified (R1 inspector), per-tenant switch; SIP secret exposure → encrypted + masked |
| Tests | Route simulator unit tests; generated XML golden files; real FreeSWITCH tests in isolated lab copy (`REAL_FREESWITCH_TEST_PLAN.md` style); CDR ingest with API down (spool keeps files) |
| Acceptance | A test tenant: DID → IVR/extension; extension ↔ extension; outbound via trunk A fails over to trunk B on 503; forward on no answer; CDR row for every call; existing ENS/ERS numbers unchanged |
| MVP / Prod / Adv | MVP numbers + destinations + extensions + one outbound route · Production + failover, rules, CDR, recordings lifecycle · Advanced hunt groups, feature codes, voicemail |
| Not yet | Provisioning, BLF, voicemail-to-email, LCR, fax (all remain planned PBX capabilities for later phases) |

**Milestones:** 1a number inventory + destinations (R2, M) → **1h feature codes + SEC-8 policy (R3, M), directly
after R2** (owner decision 8, 2026-11-28: strict R1 → R2 → R3) → 1b extensions + directory files (L) → 1c call rules
(M) → 1d outbound routes + failover (M) → 1e CDR spool ingest (M) → 1f recording lifecycle (M) → 1g hunt groups (M).
Each PBX milestone also meets the Track U usability criteria (below).

```mermaid
flowchart LR
  subgraph Inbound
    C[Carrier / PBX] --> PUB[public context]
    PUB -->|DID assigned to tenant| TC[tenant context]
    TC --> D{destination}
    D --> E[extension + call rules]
    D --> I[IVR executor]
    D --> Q[FS-CC queue]
    D --> S[ENS / ERS]
  end
  subgraph Outbound
    X[extension] --> TC2[tenant context]
    TC2 --> OR{outbound route<br/>pattern + caller ID}
    OR --> G1[trunk 1] -->|fail cause| G2[trunk 2]
  end
```

### PBX capability backlog after Phase 1 (track P, unscheduled)

Ring groups beyond hunt groups, call pickup, call parking, call waiting, speed dial, paging and intercom, music on
hold management, voicemail and voicemail to email, time conditions and call flows (day/night) as routing objects,
caller-ID management, call block and toll restrictions, phone provisioning (Phase 9 item), presence/BLF,
hot-desking, operator panel, PBX reporting and operational monitoring, SIP brute-force monitor. Each needs its own
brief; none is scheduled. Full catalogue: target architecture §0.2.

## Phase 2 — Dialplan + IVR designer (P1, L)

**Objective.** Make routing and IVR changes safe to publish and easy to undo.

| Item | Detail |
|---|---|
| Features | IVR live-version pointer + one-click rollback; server-side diff between versions; route versions with the same publish/rollback; flow simulator (walk a flow with fake caller input, no call); sub-flow node + flow library; validation of every destination (exists, same tenant); staged publish (publish to a test number first) |
| Reuse | `ivr_flow_versions`, VersionDrawer, `ivrGraphValidator.js`, `registry.js`, Lua harness |
| New | `ivr_flows.live_version_id`, `route_versions`, sub-flow node type |
| Architecture | ADR-3 (versions + rollback), ADR-4 |
| DB | Additive columns; no rewrite of existing versions |
| FreeSWITCH | Executor reads the live pointer (contract change behind a version flag) |
| API | `POST /ivr/flows/:id/rollback`, `GET /ivr/flows/:id/diff?from&to`, `/simulate` |
| Frontend | Version drawer gains "Make live" and diff; simulator panel (follows TASTE: show what the caller hears) |
| Risks | Executor contract change → keep old behaviour when pointer is null |
| Tests | Rollback restores exact graph; simulator parity with Lua harness on all 21 node types |
| Acceptance | Admin rolls back a live IVR in one click and the next call follows the old version; diff shows node-level changes |
| MVP / Prod / Adv | MVP rollback + diff · Production simulator + staged publish · Advanced sub-flows, flow library |
| Not yet | AI-generated flows, A/B routing |

## Phase 3 — Contact-centre integration (P1, M)

**Objective.** One platform experience with FS-CC without moving contact-centre ownership.

| Item | Detail |
|---|---|
| Features | Call correlation id across IVR → queue → agent → CDR (`x_corr_id`); queue destinations validated live against FS-CC; IVR context passed to the agent (IVR choices, wait, tags — supports FS-CC M8 S1); shared business-hours calendar stays in FS-CC; combined call journey report |
| Reuse | `fsccClient.js`, IVR queue node, `cx_tag_*` variables (fs-enrs PR #14), FS-CC hours files |
| New | Correlation id in FS-ENRS CDR + events |
| Architecture | ADR-7 (separate PBX and contact centre), ADR-10 (queue strategies stay in mod_callcenter via FS-CC) |
| FreeSWITCH | One channel variable set at first entry; no mod_callcenter change |
| Risks | Two-repo change → FS-CC part is its own brief and approval; must stay backward compatible with published IVR flows and existing `fsccClient.js` calls |
| Acceptance | One id links the IVR path, queue wait, agent and recording for a test call |
| Not yet | Moving queues into FS-ENRS (not recommended), skills routing (FS-CC RT-1) |

## Phase E — Emergency Services (track E, ongoing)

**Objective.** Keep Emergency Services first-class inside the unified platform, on the common foundation.

| Item | Detail |
|---|---|
| Known fixes | ERS conference settings ISSUE-006/007 (enforce or hide); retire `/contacts/by-pin` (ISSUE-002); ENS/ERS numbers get generated dialplan through the pipeline (today deployed by hand) |
| Product | Own navigation area (target architecture §0.3); emergency destinations on the common number inventory (1a); emergency-number guard on outbound routes (1d); site-aware operations after D3 |
| Open decision | D4 contact-number uniqueness (051 platform-wide) before hosted multi-tenant use |
| Rule | Emergency routing keeps priority; no change to live emergency call behaviour without a per-tenant switch, rollback and owner approval |

## Track U — Configuration usability and no-code administration (proposal)

**Objective.** A telecom administrator without FreeSWITCH, XML or Lua knowledge configures common PBX and
emergency workflows through guided, plain-language screens, sees the effect before going live, and can undo it.
**Status:** research and proposal only (owner approved the research, not the build). Details, personas, IA,
wizards, API needs and acceptance criteria: `docs/architecture/FS_ENRS_CONFIGURATION_USABILITY_RESEARCH.md`.

| Step | What | Effort | Depends on |
|---|---|---|---|
| U0 | Mockups: information architecture, "Go live" page, gateway page after 0-G, "Add a phone number" wizard | S | — (design only) |
| U1 | Error catalogue + structured validation (IVR, gateways) | M | U0; alongside 0-G |
| U2 | "Where used" dependency service (shared with 0-G delete checks) | M | U1 |
| U3 | One Trunks page (merge the two gateway screens, D7) | S–M | 0-G |
| U4 | IVR "Go live" checklist (publish, deploy, bind, test) | M | 0c |
| U5 | "Add a phone number" wizard | L | 1a (R2), U2 |
| U6 | Route + IVR simulator, "Why didn't this call work?" | L | 1a, Phase 2 |
| U7 | Emergency service setup guide | M | U5 |
| U8 | Hours and holidays as a routing object | M | decision U-D3 (calendar owner, FS-CC boundary) |
| U9 | Extensions, devices, ring-group wizards | L | 1b, 1c, 1g |
| U10 | Read-only call-flow map | M | U6; frozen-spec decision U-D1 |
| U11 | Role home pages; accessibility check in CI | M | U0 |

**Rules.** Every PBX milestone in Phase 1 meets the usability acceptance criteria (research §6). Visual building
stays in the IVR designer; routing is form-based and guided (U-D2). Today's Config Center stays as a SUPER_ADMIN
"Advanced: FreeSWITCH files" view (U-D4). No working screen is restructured without an approved mockup.

## Phase M — Module entitlements and licensing (track M, future)

**Objective.** Let a tenant be entitled to PBX only, Emergency Services only, both, or custom capability sets.
**Status:** architecture direction only (ADR-18). **Not decided:** packages, pricing, licence enforcement, final
module catalogue, per-module role permissions, licence type. **First step when the owner asks:** a design brief
(entitlement model, backend enforcement on every module API and internal lookup, what happens to bound numbers when
a module is disabled, SUPER_ADMIN unchanged). No entitlement tables, permission or role changes before that.

## Phase 4 — Conference (P2, M)

**Objective.** General conference rooms for enterprises, reusing the ERS control layer.

| Item | Detail |
|---|---|
| Features | Rooms with moderator/participant PINs (hashed), wait-for-moderator, max members, recording policy, profile choice; live control (mute, deaf, kick, lock, record, floor) generalised from ERS; session + member history from `conference::maintenance`; enforce or hide ERS 027 settings (ISSUE-006/007 first) |
| Reuse | ERS conference control in `eslService.js`, Config Center conference provider |
| New | `conference_rooms`, `conference_sessions`, `conference_members` |
| Architecture | ADR-11 |
| FreeSWITCH | mod_conference profiles via Config Center; one generic `conference_room.lua` (PIN check via internal API) |
| Acceptance | PIN room works; moderator ends conference; history shows who joined when |
| MVP / Prod / Adv | MVP PIN rooms + history · Production recording + live control · Advanced video layouts, scheduled rooms, dial-out |
| Not yet | Video MCU, webinar mode |

## Phase 5 — WebRTC / desk (P2, M)

**Objective.** Browser calling for FS-ENRS users (operators, responders) without a second softphone engine.

| Item | Detail |
|---|---|
| Features | TURN (coturn) with short-lived credentials issued by the ticket endpoint; WSS edge certificate handling; reuse FS-CC softphone engine as a shared package (decision needed: ADR-12); operator console for ENS/ERS (answer, conference join, transfer) |
| Reuse | FS-CC `agent-desktop/src/features/softphone/**`, `sipRelayService.js` ticket model (ideas and, if approved, a shared package) |
| Risks | Two copies of the engine diverging → only a shared package, never a fork |
| Acceptance | Remote user behind NAT registers via TURN and completes a call with DTLS-SRTP |
| Not yet | Video calling, mobile apps |

## Phase 6 — Multi-tenant + distributed (P2, XL)

**Objective.** SaaS and large on-prem: many tenants and several FreeSWITCH nodes.

| Item | Detail |
|---|---|
| Features | Tenant context per tenant (derived name), per-tenant limits enforced in API/DB and `limit` for concurrent calls; `tenant_id` NOT NULL hardening; FreeSWITCH node registry; per-node publish + drift; ESL per node; API multi-instance (stateless, Redis for shared state); `mod_xml_curl` directory for large tenants **only if** the owner approves a change to the frozen Core Pipeline; DB replica; backup/restore drill; tenant export/delete |
| Reuse | tenantScope, Config Center, fs-cp release tools |
| Architecture | ADR-5 (multi-node is on the frozen "never implement" list: needs a frozen-spec change first), ADR-6, ADR-14, ADR-15, ADR-1 (files; mode X approved 2026-11-28 but deferred, D6) |
| Risks | Distributed state bugs → active/standby first, N+1 later |
| Acceptance | Node 2 takes calls after node 1 stops; config is identical on both (drift check green); tenant A cannot see or affect tenant B (test suite) |
| Not yet | Geo-redundancy across regions, Kubernetes |

## Phase 7 — Omnichannel (P3, L)

**Objective.** Reserve and build the "interaction" model; first digital channel only when the owner chooses it.

| Item | Detail |
|---|---|
| Features | Interaction entity (voice first: from correlation id), channel adapter interface, first channel (owner decision: WhatsApp, web chat or email), routing to FS-CC agents through an FS-CC API |
| Rules | No fake channels; every control real or shown unavailable (TASTE) |
| Not yet | Social channels, co-browsing |

## Phase 8 — AI (P3, XL)

**Objective.** AI as a platform citizen (`GOVERNANCE.md` AI-0…AI-14), safe for air-gapped sites.

| Item | Detail |
|---|---|
| Features | AI provider interface (on-prem models first for air-gap, cloud optional); transcription of recordings (batch), summaries; real-time media fork for voice agents (STT → LLM → TTS with Piper); IVR "AI agent" node with human hand-off to FS-CC; agentic workflows with approval steps and audit |
| Risks | Latency, privacy, cost; module choice for audio fork [?] to be evaluated in a POC (Development-Lab) |
| Acceptance | Per tenant opt-in; transcripts tenant-scoped; no audio leaves the site unless the tenant allows it |
| Not yet | Autonomous actions without human approval |

## Phase 9 — Analytics + ecosystem (P3, L)

**Objective.** Real-time and historical analytics on one event model; integrations.

| Item | Detail |
|---|---|
| Features | Rollups from `platform_events` and CDR; live dashboards; scheduled reports; webhooks and a public API with per-tenant API keys (header only, hashed at rest); provisioning module (vendor plug-ins, logic-less templates, per-device token, approval of new devices) |
| Not yet | Marketplace, third-party plug-in runtime |

---

## Immediate next priorities (recommended order, each needs owner OK)

1. **0-G1 Gateway safety** — **done** (merged 2026-12-25, PR #20–#22, lab PASS). **0-G2** (password encryption)
   follows after its own key-management review.
2. **0a Isolation fixes** (S, P0): diagnostics SUPER_ADMIN-only (owner OK after its impact is explained: tenant
   ADMIN and OPERATOR lose a page showing FreeSWITCH paths and the ESL host); auth on `/health/full` and `/metrics`.
3. **0c IVR XML and executor through the same pipeline** (M, P0): G9–G10; byte-identical output, adds ownership
   check, backup + rollback, internal key out of the generated Lua.
4. **ENRS track fixes already known:** ERS conference settings ISSUE-006/007 (enforce or hide), retire
   `/contacts/by-pin` (ISSUE-002, sunset passed).
5. **0d Sessions + revocation** (M) and **0e tenant audit** (S).
6. Then the first PBX slice **1a number inventory + destinations** (R2), with a mockup first, followed directly by
   R3 (security dial codes, decision 8). Track U steps U0–U2 run alongside 0-G and 1a (design and shared services),
   never ahead of the safety work.

Before 1a: D1 is **approved** (2026-12-24). Still needed: D2 details (ownership grants for Model A), D3 if 1a
links numbers to sites, ADR-2 (typed route model), ADR-6 (tenant context naming). ADR-1 stays file-based.

## Risks across the roadmap

| Risk | Mitigation |
|---|---|
| Breaking customer FreeSWITCH config | 0-G first; only FS-ENRS-owned files inside ownership grants (Model A), ownership markers, inspector order check, backup, rollback, per-tenant switch |
| Broad PBX scope delays safety work | Track S runs first and does not wait for PBX design or D2–D5 |
| Scope too big for one lab (3.8 GB RAM) | Serial testing; isolated copies in Development-Lab; real-call checks by the owner |
| Two products drifting (FS-CC vs FS-ENRS) | API contract + correlation id; no shared DB; shared packages only by decision |
| Security debt (public repos, `.env` history) | Phase 0 secrets work; security hardening phase stays with the owner |
| Air-gapped upgrades | Every phase ships through fs-cp release workflow only when the owner asks for a release |
