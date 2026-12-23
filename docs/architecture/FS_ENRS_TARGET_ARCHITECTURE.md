# FS-ENRS target architecture (proposal)

Status: **proposal, not approved.** Written 2026-12-23 after the FusionPBX study
([research](FUSIONPBX_ARCHITECTURE_RESEARCH.md), [gaps](FUSIONPBX_FS_ENRS_FEATURE_GAP_ANALYSIS.md)).
It extends, and does not replace, `ARCHITECTURE.md` (frozen spec), `GOVERNANCE.md` and
`docs/architecture/ModuleBoundaries.md`. Anything here that conflicts with `ARCHITECTURE.md` needs the owner's
explicit approval first (see the [decision register](FS_ENRS_ARCHITECTURAL_DECISION_REGISTER.md)).

## 1. Principles

1. **Extend what works.** IVR designer, Config Center pipeline, tenant scope, Socket.IO rooms, ENS/ERS engines and
   the FS-CC contact centre stay. Reuse → extend → create (`GOVERNANCE.md`).
2. **FreeSWITCH does media and call control; the app owns configuration, decisions and data.** FreeSWITCH never
   holds business rules that are not generated from the app's database.
3. **Declarative configuration, generated output.** Admins edit typed models; generators produce FreeSWITCH XML
   or answer lookups. No raw XML editing by tenants.
4. **One publish pipeline** for everything FS-ENRS writes to FreeSWITCH: validate → render → diff → backup →
   atomic write → reload/verify → record version → rollback on failure.
5. **Tenant isolation everywhere**, with the permanent role rule SUPER_ADMIN > ADMIN > SUPERVISOR > OPERATOR >
   VIEWER, SUPER_ADMIN global access in All Tenants and selected-tenant modes, tenant from the token only.
6. **Air-gapped first.** Every component installs and upgrades from an offline package; no runtime internet.
7. **Two products, one platform.** FS-CC stays the contact centre (single-tenant, admin/supervisor) and owns
   mod_callcenter; FS-ENRS becomes the communications platform around it. They integrate through APIs and events,
   never a shared database.

## 2. Platform diagram

```mermaid
flowchart TB
  subgraph Clients
    ADM[Admin / tenant portal<br/>React]
    SUP[Supervisor & monitoring]
    DESK[FS-CC Agent Desktop<br/>WebRTC softphone]
    PH[SIP phones / PBX trunks]
    DIG[Digital channels<br/>later]
  end
  subgraph Edge
    NG[nginx / TLS]
    WSS[SIP WSS edge<br/>FreeSWITCH 7443]
    TURN[coturn<br/>remote agents]
  end
  subgraph FSENRS[FS-ENRS services]
    API[API service<br/>REST /api/v1 + Socket.IO]
    INT[Internal call API<br/>/api/v1/internal]
    PUB[Publish pipeline<br/>Config Center]
    WRK[Worker<br/>jobs, CDR ingest, retention]
    EVT[Event normaliser<br/>ESL → platform events]
    RT[Routing + PBX model]
    IVR[IVR designer + executor]
    ENS[ENS / ERS engines]
    CONF[Conference service]
    REP[Reporting]
  end
  subgraph FSCC[FS-CC]
    CCB[CC backend<br/>queues, agents, live ops]
  end
  subgraph Data
    PG[(PostgreSQL<br/>fs_enrs)]
    CCDB[(PostgreSQL<br/>fs_cc)]
    RD[(Redis<br/>optional)]
    FILES[(Recordings / media<br/>local or S3-compatible)]
  end
  subgraph Voice
    FS[FreeSWITCH node(s)<br/>sofia, lua, conference, callcenter]
  end
  ADM & SUP --> NG --> API
  DESK --> NG
  DESK --> WSS --> FS
  DESK -.-> TURN
  PH --> FS
  API --> PG
  API --> PUB --> FS
  FS -- Lua curl --> INT --> PG
  FS -- ESL --> EVT --> PG
  EVT --> API
  WRK --> PG
  WRK --> FILES
  FS --> FILES
  RT & IVR & ENS & CONF & REP --- API
  API <-- service API + events --> CCB
  CCB --> CCDB
  CCB -- ESL / callcenter.conf --> FS
  API -.-> RD
```

## 3. Module boundaries and data ownership

| Module | Owns (tables) | Writes to FreeSWITCH | Exposes |
|---|---|---|---|
| Identity & tenancy (existing) | tenants, users, sessions (new), roles/capabilities, audit_logs (+tenant_id) | — | auth, tenant scope, audit API |
| Settings registry (extend) | system_settings → global/tenant/user settings with schema | — | typed settings API |
| Config Center / publish pipeline (existing, extend) | config_versions, deployments, file ownership markers | **all** FS-ENRS-generated files | publish, diff, rollback, drift |
| Number inventory + routing (new, R2) | numbers (extends `emergency_numbers`), destinations, inbound/outbound routes, route versions | dialplan files (FS-ENRS-owned, per tenant context) | route CRUD, simulate, publish |
| Trunks (extend gateways) | gateways, gateway secrets (encrypted), health | sofia gateway files | trunk CRUD, health |
| PBX core (new) | extensions, call-handling rules (forward/DND/follow-me), hunt groups, feature codes | directory files (or xml_curl answers) | extension API |
| IVR (existing) | ivr_flows, ivr_flow_versions, live pointer (new) | `enrs_ivr.xml`, `ivr_executor.lua` (via pipeline) | builder API, simulate |
| ENS / ERS (existing) | ens_*, ers_*, contacts | Lua scripts (manual today → pipeline) | campaign / incident APIs |
| Conference (extend) | conference rooms, PINs (hashed), sessions, members | conference profiles (Config Center) | room API, live control |
| Recording & CDR (new on FS-CC design) | cdr, recordings (storage, sha256, legal_hold, keep_until) | `mod_xml_cdr` config | search, playback ticket, export |
| Events & real time (extend) | platform_events (durable log), sequence numbers | — | Socket.IO rooms, event API |
| Reporting (extend) | report views / rollups | — | reports, export |
| Contact centre (**FS-CC**) | queues, agents, tiers, calls, QM… in fs_cc | `callcenter.conf.xml`, cc_* Lua | queue list, hours, service API |

Rule: one writer per FreeSWITCH file (decision 2026-11-28 four-class ownership: customer, FreeSWITCH sample,
FS-ENRS-managed, FS-CC-managed). Customer and sample files are never rewritten.

## 4. What stays in FreeSWITCH and what stays in the app

| FreeSWITCH (runtime, per call) | App (configuration, decisions, data) |
|---|---|
| SIP signalling, registration, NAT, WSS, DTLS-SRTP | Which users, extensions, trunks, profiles exist |
| Media: bridge, play, record, conference mixing, TTS playback | Prompts, TTS text, recording policy, retention |
| mod_callcenter queue distribution (FS-CC owned) | Queue/agent config (FS-CC), routing into queues (FS-ENRS) |
| Dialplan matching of generated, ordered entries | Route model, ordering, conditions, validation, versions |
| IVR execution by one generic Lua executor | IVR graph, versions, live pointer, node logic contracts |
| Emitting events (ESL), CDRs (mod_xml_cdr) | Normalising, storing, reporting, alerting |

Decision rule [I]: if it changes per call, it runs in FreeSWITCH (generated or a generic script). If it changes
per admin action, it lives in the app's database and is rendered or looked up.

## 5. FreeSWITCH integration

```mermaid
flowchart LR
  subgraph App[FS-ENRS]
    M[Typed models<br/>routes, extensions, IVR, trunks]
    V[Validate + render]
    D[Diff vs live]
    B[Backup + atomic write]
    R[reloadxml / rescan / verify xml_locate]
    VER[(versions + live pointer)]
    LK[Internal lookup API]
    EN[Event normaliser]
  end
  subgraph FS[FreeSWITCH node]
    X[conf files<br/>FS-ENRS-owned]
    L[ivr_executor.lua<br/>ENS / ERS Lua]
    E[ESL :8021<br/>127.0.0.1 + ACL]
    C[mod_xml_cdr spool]
  end
  M --> V --> D --> B --> X
  B --> R --> FS
  R -->|fail| B
  B --> VER
  L -- curl + X-Internal-Key --> LK
  E --> EN
  C --> W[Worker CDR ingest]
```

- **Mode 1 (now, default): files.** The pipeline writes FS-ENRS-owned files and reloads. Works on a customer's
  FreeSWITCH with no extra software and is what the lab runs.
- **Mode 2 (optional, later): `mod_xml_curl`** for directory (and possibly dialplan) when extensions grow to
  thousands or several FreeSWITCH nodes share one config. Needs HTTPS with certificate checks on (`enable-cacert-check`, `enable-ssl-verifyhost` are off by default) and a check on a lab copy that a "not found" answer falls back to static files while a fetch error does not [?], a cache, and a "not found" answer for everything FS-ENRS does not own (decision 2026-11-28 §5.1a).
- **ESL:** one connection per FreeSWITCH node from the event normaliser; commands only through an allow-listed
  command service (originate, conference, `sofia xmlstatus`, `sofia profile <p> rescan`, `sofia profile <p> startgw/killgw <gw>`, reloadxml, xml_locate). reloadxml and rescan are cheap but live: any new use is **NEEDS OWNER APPROVAL**. No user-supplied command text.
- **Lua:** generic scripts only; all decisions come from one internal lookup per call (existing contract).

## 6. APIs and events

- **Public REST** `/api/v1/*` (JWT, tenant scope) — unchanged conventions (Zod, asyncHandler, soft delete).
- **Internal call API** `/api/v1/internal/*` (X-Internal-Key) — per-node keys later; never mixed with public auth.
- **Service API to FS-CC** — existing `fsccClient.js` pattern (hours, queue list). Any FS-CC change is its own FS-CC brief, backward compatible with published IVR flows and existing `fsccClient.js` calls. Add: call correlation id
  (`x_corr_id` channel variable set at first entry, passed to FS-CC), queue routing targets, health.
- **Platform events** (new, ADR-8): one envelope for every event —
  `{ id, seq, type, tenant_id, occurred_at, node_id, correlation_id, subject, data }`. Types:
  `call.started|answered|bridged|ended`, `ivr.node_entered|exited`, `conference.member_joined|left|muted`,
  `ens.attempt.*`, `ers.incident.*`, `config.published|rolled_back|drift_detected`, `registration.*`.
  Stored in `platform_events` (partitioned by day), delivered to Socket.IO tenant rooms with `seq` so a client can
  resume after a reconnect, and available to AI/automation consumers (`GOVERNANCE.md` AI-2).

```mermaid
sequenceDiagram
  participant FS as FreeSWITCH
  participant N as Event normaliser
  participant DB as platform_events
  participant S as Socket.IO (tenant room)
  participant W as Worker / consumers
  FS->>N: ESL CHANNEL_*, conference::maintenance, CUSTOM
  N->>N: map to envelope, resolve tenant from number / context
  N->>DB: insert (seq)
  N->>S: emit to tenant:<id>
  S-->>S: client reconnects with last seq → replay from DB
  DB->>W: poll by seq (reports, AI, automation)
```

## 7. The 18 capabilities

| # | Capability | Target design (short) | Builds on | FreeSWITCH part |
|---|---|---|---|---|
| 1 | Enterprise PBX | Extensions, directory, call-handling rules, hunt groups, feature codes under SEC-8 policy, voicemail later | registrations, Config Center | sofia, directory, dptools |
| 2 | Unified communications | Presence (from registrations + calls), click-to-call, directory search, later chat | Socket.IO, PBX core | presence events, originate |
| 3 | Contact centre | **FS-CC** (unchanged ownership); FS-ENRS routes to queues and shares numbers, hours, CDR ids | fsccClient, IVR queue node | mod_callcenter (FS-CC) |
| 4 | IVR / call flow | Existing designer + live pointer, rollback, diff, sub-flows, simulator | registry.js, executor | generic Lua executor |
| 5 | Queue / routing engine | Number inventory → destinations; inbound/outbound routes; skills routing stays FS-CC (RT-1) | `emergency_numbers` | generated dialplan |
| 6 | Conference | Room resource (PINs hashed), profiles, live control, session history | ERS conference control | mod_conference |
| 7 | WebRTC | FS-CC softphone pattern (SIP.js, ticket relay) + TURN; shared package later | FS-CC agent desktop | sofia WSS, DTLS-SRTP |
| 8 | Trunks | Gateways in pipeline, encrypted secrets, health, ordered failover, per-tenant ownership | gateways (mig 015) | sofia gateways |
| 9 | Provisioning | Vendor plug-ins, logic-less templates, per-device tokens, approval of new devices | — | NOTIFY check-sync |
| 10 | Recording / CDR | CDR spool ingest; recordings with storage provider, hash, retention, legal hold | FS-CC CN-8 design | mod_xml_cdr, record_session |
| 11 | Real-time analytics | Event log → rollups → live dashboards; SLA formula reused from FS-CC | Socket.IO | ESL events |
| 12 | Omnichannel | "Interaction" model (voice first), channel adapters later; no fake channels | — | — |
| 13 | AI voice agents | Media fork (audio stream) → STT/LLM/TTS service behind an AI provider interface; on-prem models for air-gap | Piper TTS | mod_audio_stream-type fork [?] module choice open |
| 14 | Chatbots | Same AI layer, text channel adapter | — | — |
| 15 | Agentic workflows | Workflow definitions triggered by platform events, human approval steps, audit | event log | — |
| 16 | Automation | Scheduled jobs + event rules in the worker (e.g. retention, reports, alerts) | worker | — |
| 17 | Multi-tenant SaaS + on-prem | Same code; tenant per customer org; on-prem = one or few tenants; offline packages | tenantScope | per-tenant context |
| 18 | HA / distributed FreeSWITCH | Node registry, per-node publish, ESL per node, active/standby first, later N+1 | Config Center | sofia recover; mod_callcenter state stays inside FS-CC (FS-ENRS never connects to it) |

## 8. Multi-tenant model

```mermaid
flowchart TB
  SA[SUPER_ADMIN<br/>All Tenants or selected tenant] --> P[Platform resources<br/>SIP profiles, nodes, global trunks, number pool]
  SA --> T1 & T2
  subgraph T1[Tenant A]
    A1[ADMIN] --> A2[numbers assigned by SUPER_ADMIN]
    A2 --> A3[routes, IVR, extensions, conferences]
    A3 --> A4[context ctx_<tenantA>]
  end
  subgraph T2[Tenant B]
    B1[ADMIN] --> B2[numbers assigned] --> B3[routes, IVR, extensions] --> B4[context ctx_<tenantB>]
  end
  PUB[public context<br/>DID → tenant context] --> A4 & B4
```

- Tenant key = `tenant_id` (UUID) from the token, never a domain name. FreeSWITCH context name is derived
  (`t_<short id>`), so renaming a tenant never breaks routing.
- Platform-wide resources (SIP profiles, nodes, number pool, shared trunks) are SUPER_ADMIN only; tenants use
  only resources assigned to them (decision 2026-11-28 routing permissions).
- Limits (extensions, numbers, concurrent calls, storage) enforced in the API/DB layer and, for concurrent calls,
  by FreeSWITCH `limit` with a per-tenant realm.
- Every event, report, recording, audit row carries `tenant_id`; live control actions check the channel's tenant
  before acting.

## 9. Security model

- Keep the five roles and SUPER_ADMIN rule. Add named **capabilities** (e.g. `routing.publish`,
  `recording.download`) mapped to roles, for finer rights without weakening any role.
- Sessions table with revocation and idle timeout (same approach FS-CC F-1a/F-1d took).
- Secrets (gateway passwords, provisioning credentials, API keys) encrypted at rest with a key from an
  operator-managed file; never in URLs, logs, reports or generated docs; masked in the UI.
- ESL bound to 127.0.0.1 (or a private interface) with ACL and a non-default password; production refuses
  `ClueCon` (KF-34, CN-5).
- No feature runs arbitrary FreeSWITCH, shell or SQL text. Dialplan applications allowed in generated output come
  from an allow-list per node type.
- Audit in the same DB transaction as the change, tenant-scoped, with before/after.

## 10. Scaling model (100 → 100,000 calls/day)

Daily volume is not capacity. Capacity is set by **peak concurrent calls** (and calls per second at peak).
Rule of thumb [I] (Erlang-style): peak concurrent ≈ busy-hour calls × average handle time (hours). With 15 % of
daily calls in the busy hour and 4 min average duration:

| Calls / day | Busy-hour calls | Peak concurrent (≈) | Peak CPS (≈, busy-hour average × 2.5) | Deployment |
|---|---|---|---|---|
| 100 | 15 | 1–2 | < 0.1 | One server: app + PostgreSQL + FreeSWITCH (today's shape) |
| 1,000 | 150 | 10 | 0.1 | One server; recordings on separate disk |
| 10,000 | 1,500 | 100 | 1 (avg 0.4) | App and DB on one host, FreeSWITCH on its own host; worker process split out |
| 50,000 | 7,500 | 500 | 5 (avg 2) | 2 FreeSWITCH nodes (active/standby, or active/active behind a SIP load balancer / SBC for registrations), DB with streaming replica, 2 API instances behind nginx |
| 100,000 | 15,000 | 1,000 | 10 (avg 4) | 3–4 FreeSWITCH nodes (≈ 300–500 concurrent each with recording/transcoding [I], to be load-tested), SBC/edge, DB primary + replica, Redis for shared state, object storage for recordings |

Notes [I]:
- FreeSWITCH handles thousands of concurrent bridged calls on good hardware without transcoding; recording,
  conferencing, transcoding and AI media forks reduce that sharply, so size nodes on the media-heavy share.
- ENS campaigns are bursty: 1,000 contacts in 5 minutes is ≈ 3 CPS and can reach hundreds of concurrent calls
  briefly. Campaign pacing must be a setting per tenant and per trunk (channel limits of the carrier).
- Database load comes from events and CDRs, not calls: 100,000 calls/day ≈ 1–3 million events/day; partition
  `platform_events` and CDR tables by day and keep raw events short (e.g. 30 days) with rollups for reports.
- Storage: 8 kHz 16-bit mono WAV ≈ 0.96 MB/min (stereo or 16 kHz 1.9–3.8 MB/min; compressed much less): 100,000 calls × 4 min ≈ 200–400 GB/day if everything is recorded — retention policy is the main cost lever.

## 10a. Distributed deployment

```mermaid
flowchart TB
  subgraph Site[Data centre / customer site — no internet]
    LB[nginx / keepalived VIP]
    API1[FS-ENRS API #1] & API2[FS-ENRS API #2]
    WK[Worker (leader lock)]
    PGP[(PostgreSQL primary)] --> PGR[(replica)]
    OBJ[(Object storage / NFS)]
    subgraph Voice
      FS1[FreeSWITCH node 1]
      FS2[FreeSWITCH node 2]
    end
    SBC[SBC / edge proxy]
  end
  Carriers --> SBC --> FS1 & FS2
  LB --> API1 & API2 --> PGP
  WK --> PGP
  API1 -. publish per node .-> FS1 & FS2
  FS1 & FS2 -. ESL .-> API1
  FS1 & FS2 --> OBJ
```

## 11. HA, DR and air-gapped deployment

- **Phase A (now):** single server; nightly backup (DB + config versions + recordings) to a second disk; tested
  restore. FS-CP already holds the backup/release tools (`release-tools/make-release.sh`, `upgrade-test.sh`).
- **Phase B:** PostgreSQL streaming replica + documented manual failover; FreeSWITCH active/standby with
  `sofia` call recovery [?] (`track-calls`/`recover` not verified in docs read); recovery only works for the same profile and DB on a restarted node, it does not move live calls to a standby on another host, so calls in progress may drop; config re-published from versions.
- **Phase C:** N FreeSWITCH nodes behind an SBC; per-node publish and drift check; ESL per node; app stateless.
- **Air-gapped (all phases):** images and dependencies shipped as offline archives with checksums and manifest
  (fs-cp release workflow); no CDN fonts or scripts in the UI; AI models and TTS voices shipped in the package;
  time sync from a local NTP; licences/certificates installed from files.

## 12. Backward compatibility

- No change to how existing ENS/ERS/IVR calls are routed until a phase explicitly migrates them, behind a
  per-tenant switch, with a rollback.
- Existing generated file names (`enrs_ivr.xml`, `ivr_executor.lua`) and the internal API contract stay; new
  files are additive and FS-ENRS-owned.
- FS-CC contract (`fsccClient.js`, `cc_hours.lua` files) unchanged; additions are versioned.
