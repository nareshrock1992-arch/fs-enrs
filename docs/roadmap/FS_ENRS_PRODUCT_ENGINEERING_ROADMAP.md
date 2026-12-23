# FS-ENRS product and engineering roadmap (proposal)

Status: **proposal for the owner's decision, 2026-12-23.** Nothing here is approved or scheduled. Each phase and each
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

## Overview

| Phase | Name | Priority | Complexity | Depends on |
|---|---|---|---|---|
| 0 | Foundations | P0 | L | — |
| 1 | Core PBX | P1 | XL | 0 |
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
  P0[0 Foundations] --> P1[1 Core PBX] --> P3[3 CC integration]
  P0 --> P2[2 Dialplan + IVR] --> P3
  P0 --> P4[4 Conference]
  P1 --> P5[5 WebRTC]
  P0 --> P6[6 Multi-tenant + distributed]
  P1 --> P6
  P0 --> P9[9 Analytics]
  P6 --> P7[7 Omnichannel] --> P8[8 AI]
```

---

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

**Milestones (each its own PR):** 0a isolation fixes (S) → 0b gateway write via pipeline + encrypted secret (M) →
0c IVR files via pipeline (M) → 0d sessions + revocation (M) → 0e tenant audit (S) → 0f event log + normaliser (M)
→ 0g worker (M) → 0h docs refresh (S).

## Phase 1 — Core PBX (P1, XL)

**Objective.** Real PBX basics so FS-ENRS can serve enterprise phones and trunks, not only emergency services.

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
| Not yet | Provisioning, BLF, voicemail-to-email, LCR, fax |

**Milestones:** 1a number inventory + destinations (R2, M) → 1b extensions + directory files (L) → 1c call rules (M)
→ 1d outbound routes + failover (M) → 1e CDR spool ingest (M) → 1f recording lifecycle (M) → 1g hunt groups (M) →
1h feature codes + SEC-8 policy (R3, M).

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
| Features | Tenant context per tenant (derived name), per-tenant limits enforced in API/DB and `limit` for concurrent calls; `tenant_id` NOT NULL hardening; FreeSWITCH node registry; per-node publish + drift; ESL per node; API multi-instance (stateless, Redis for shared state); optional `mod_xml_curl` directory for large tenants; DB replica; backup/restore drill; tenant export/delete |
| Reuse | tenantScope, Config Center, fs-cp release tools |
| Architecture | ADR-5, ADR-6, ADR-14, ADR-15, ADR-1 (xml_curl option) |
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

1. **0a Isolation fixes** (S, P0): diagnostics SUPER_ADMIN-only (owner OK: tenant admins lose that view); auth on `/health/full` and `/metrics`.
   Smallest, highest safety value, no call change.
2. **0b Gateway write through the Config Center pipeline + encrypted gateway secrets** (M, P0).
3. **0c IVR XML and executor through the same pipeline** (M, P0): byte-identical output, adds backup + rollback.
4. **ENRS track fixes already known:** ERS conference settings ISSUE-006/007 (enforce or hide), retire
   `/contacts/by-pin` (ISSUE-002, sunset passed).
5. **0d Sessions + revocation** (M) and **0e tenant audit** (S).
6. Then the first PBX slice **1a number inventory + destinations** (R2), with a mockup first.

Before 1a: owner decisions D-1 (FS-ENRS becomes a PBX, not only emergency services: confirms scope),
ADR-1/2 (files + typed route model), ADR-6 (tenant context naming).

## Risks across the roadmap

| Risk | Mitigation |
|---|---|
| Breaking customer FreeSWITCH config | Only FS-ENRS-owned files, ownership markers, inspector order check, backup, rollback, per-tenant switch |
| Scope too big for one lab (3.8 GB RAM) | Serial testing; isolated copies in Development-Lab; real-call checks by the owner |
| Two products drifting (FS-CC vs FS-ENRS) | API contract + correlation id; no shared DB; shared packages only by decision |
| Security debt (public repos, `.env` history) | Phase 0 secrets work; security hardening phase stays with the owner |
| Air-gapped upgrades | Every phase ships through fs-cp release workflow only when the owner asks for a release |
