# FS-ENRS target architecture (proposal)

Status: **proposal, except the product direction in §0, which the owner approved on 2026-12-24 (decision D1).**
Written 2026-12-23 after the FusionPBX study ([research](FUSIONPBX_ARCHITECTURE_RESEARCH.md),
[gaps](FUSIONPBX_FS_ENRS_FEATURE_GAP_ANALYSIS.md)); revised 2026-12-24 after the read-only architecture and
multi-tenancy audit (2026-12-23). D1 is to be entered in `FS-ENGINEERING/ENGINEERING_DECISION_LOG.md` when the owner confirms
the wording; everything else here still needs its own approval.
It extends, and does not replace, `ARCHITECTURE.md` (frozen spec), `GOVERNANCE.md` and
`docs/architecture/ModuleBoundaries.md`. Anything here that conflicts with `ARCHITECTURE.md` needs the owner's
explicit approval first (see the [decision register](FS_ENRS_ARCHITECTURAL_DECISION_REGISTER.md)).

Evidence marks used in the 2026-12-24 additions: **[V]** verified in code at `9b8c512` · **[D]** existing documented
design · **[R]** engineering recommendation · **[O]** owner decision (approved or open, as stated) · **[?]** not verified.

## 0. Product direction (owner decision D1, approved 2026-12-24)

### 0.1 One product: a unified enterprise communications platform

[O] FS-ENRS evolves into a **Unified Enterprise Communications Platform powered by FreeSWITCH**. It stays **one
repository and one application** (this one). There is **no separate FS-PBX product, repository or application**.
The product name may change later. The platform has three parts:

| Part | What it contains | Status today |
|---|---|---|
| **A. PBX and Unified Communications** | General-purpose PBX features built into FS-ENRS (catalogue in §0.2) | Not built yet, apart from gateways (unsafe, see §0.7), read-only registrations, IVR and conference control [V] |
| **B. Emergency Communications and Response** | Emergency numbers, emergency IVR, routing, destinations, contacts, responders and groups, notifications (ENS), response and incidents (ERS), site-aware operations, monitoring, reporting, call control and history, audit | Built and in production use (single instance) [V] |
| **C. Common platform** | Tenants, organisations, sites, users, authentication, RBAC, module entitlements, future licensing, audit, notifications, reporting infrastructure, FreeSWITCH integration, configuration generation and validation, safe deployment with versions and rollback, monitoring and events, backup and restore | Partly built: tenancy, RBAC, Config Center, Socket.IO rooms, reports [V]; sites, entitlements, licensing, event log and tenant audit are not [V] |

Rules [R]:
- PBX and Emergency **share** part C. No second user store, tenant model, deploy pipeline, event bus, audit trail or
  report engine per part.
- Emergency Services stay a **first-class area** with their own navigation, workflows, monitoring, reporting and
  admin controls. They are not folded into general PBX screens.
- Emergency routing is a **specialised capability** on the common routing model. Emergency numbers keep priority
  and protection (for example an emergency-number guard on outbound routes).
- This supersedes the earlier audit recommendation (2026-12-23) that FS-ENRS should only integrate with customer
  PBXs. That was a scope recommendation, not a technical constraint. The **customer-file protection** that came
  with it stays in force (§0.5).

### 0.2 PBX capability catalogue (initial, not a list of built features)

[O] Owner's initial list, plus [R] additions from the FusionPBX research. None of these exists today unless the
last column says so.

| Group | Capabilities | FusionPBX reference (research) | FS-ENRS today |
|---|---|---|---|
| Users and endpoints | Extensions; SIP users and endpoints; devices and phones; SIP registration management; hot-desking [R]; presence / BLF [R] | Part 2 §4, area G | Registrations read-only [V] |
| Trunks and numbers | Gateways and SIP trunks; numbers and DIDs; caller ID management; number translation / normalisation [R] | Part 2 §2–3 | Gateways per tenant (unsafe deploy) [V]; `emergency_numbers` registry [V] |
| Routing | Dialplan management; inbound routing; outbound routing with ordered failover; internal extension routing; time conditions, business hours and holidays; call flows (day/night toggle); call block and toll / class-of-service restrictions [R]; least-cost routing later [R] | Part 2 §1–5, C2–C3 | Dialplan R1 only (ownership, inspector, guards) [V]; business hours via FS-CC calendar [V] |
| Call features | Ring groups / hunt groups; call forwarding; Follow Me; Do Not Disturb; call waiting; call pickup; call parking; speed dial; paging and intercom; feature codes; music on hold | Part 2 §5 | None [V] (ERS ring-all is for responders only) |
| Messaging | Voicemail; voicemail to email; fax later [R, owner to confirm] | Part 2 §4 (voicemail in the directory), A9 (`email_queue`, `fax_queue` services) | None [V] |
| IVR and conference | IVR management (shared designer with Emergency IVR); conference rooms with hashed PINs and history; phrases and prompts | C1–C7, E1–E5 | IVR designer, versions, executor [V]; ERS conference control [V] |
| Provisioning | Phone provisioning (vendor templates, per-device token, approval of new devices, never open by default) | area G | None [V] |
| Records and operations | CDR and call history; call recordings with retention and legal hold; call monitoring and control; operator / switchboard panel [R]; PBX reporting and operational monitoring; SIP brute-force monitor [R] | area H, A9 (`operator_panel`), J7 (`event_guard`) | ENS/ERS reports and recordings [V]; no CDR import [V] |

### 0.3 Proposed navigation (architecture only; no UI change now)

[R] Owner's structure, kept as given. Each item is shown only if the tenant is **entitled** to its module and the
user's **role** allows it (§0.4); the backend enforces both.

```
Dashboard
PBX
  Extensions · Devices · Gateways and trunks · Numbers · Dialplan · Inbound routing · Outbound routing
  Ring groups · Call features · Voicemail · IVR · Conferences · Provisioning
Emergency Services
  Emergency numbers · Emergency IVR · Emergency destinations · Responders · Emergency events
  Notifications · Emergency monitoring · Emergency reports
Call Management
Monitoring
Reports
Organisations and Sites
User Management
System Administration
Modules and Licensing
```

Notes [R]:
- **IVR** appears under PBX and Emergency Services but uses **one** designer, one executor and one version store.
  The menu entry filters by purpose; it is not a second IVR engine.
- **Numbers** and **Emergency numbers** are two views over one number inventory (today `emergency_numbers`; see
  roadmap milestone 1a). A number is bound to one service at a time.
- A mockup comes before any navigation change (TASTE rule). The current menu stays until then.
- The task-based configuration layout and guided workflows are proposed in Track U
  ([usability research](FS_ENRS_CONFIGURATION_USABILITY_RESEARCH.md)); today's Config Center becomes a SUPER_ADMIN
  "Advanced: FreeSWITCH files" view (decision U-D4 open).

### 0.4 Module entitlement and role permission (future; nothing implemented)

[O] The owner wants per-tenant module enablement in future (for example PBX only, Emergency Services only,
PBX + Emergency, or custom sets of individual capabilities). **Not decided:** commercial packages, pricing,
licence enforcement, the final module catalogue, per-module role permissions, and licence type (perpetual,
subscription or other). This document does not decide any of them.

Two separate checks [R]:

| Check | Question it answers | Scope | Who sets it |
|---|---|---|---|
| **Module entitlement** | Is this tenant allowed to use this module or capability at all? | per tenant (platform-level default possible) | SUPER_ADMIN (later possibly from a licence file) |
| **Role permission** | May this user do this operation inside an enabled module? | per user, through the role | existing role rules (`rbac.js`, `permissions.js`) [V] |

- A request must pass **both**. They are enforced in the **backend API** (and in internal Lua lookups where a call
  uses a module). Hiding a menu item in the frontend is only presentation.
- A disabled module keeps its data. Disabling must not delete configuration or break a live call path silently;
  the design must state what happens to numbers already bound to that module [R, open design point].
- The permanent role hierarchy stays: `SUPER_ADMIN > ADMIN > SUPERVISOR > OPERATOR > VIEWER` [V `CLAUDE.md`,
  `GOVERNANCE.md`]. SUPER_ADMIN keeps global administrative access in "All Tenants" and selected-tenant modes.
  Entitlements limit what a **tenant** can use; they do not reduce SUPER_ADMIN's administrative access.
- `feature_flags` exists but nothing reads it [V `routes/v1/settings.js`]. It is not an entitlement system and must
  not be presented as one. Whether to reuse its table or design a new one is an engineering choice for a later brief.
- No entitlement tables, permission changes or role changes are part of this revision.

### 0.5 Deployment models and configuration ownership

| | **Model A — customer-owned FreeSWITCH** | **Model B — dedicated FreeSWITCH** | **Model C — shared SaaS FreeSWITCH (future only)** |
|---|---|---|---|
| Who owns the server | the customer | the platform operator, one customer | the platform operator, many tenants |
| Customer extensions, registrations, phones, profiles, normal dialplan | **protected**: read-only to FS-ENRS unless the customer explicitly assigns that resource | none exist, or managed by FS-ENRS PBX modules | managed by FS-ENRS, separated per tenant |
| FS-ENRS may write | only FS-ENRS-owned files (ownership marker, prefixed name) in directories the customer assigns | every FS-ENRS-generated file, through the pipeline | same as B plus tenant-unique naming everywhere |
| reloadxml / sofia rescan | only after an explicit confirmation that explains the server-wide effect (D2c); no windows or queue now | through the pipeline | must not disturb other tenants: per-gateway `startgw` / `killgw` instead of a profile rescan [R] |
| ESL | a restricted account the customer grants, with ACL | full | full, command allow-list, tenant check on every live action |
| Initial target | **yes** [O, D2] | **yes** [O, D2] | **no; not a Phase 1 dependency** [O] |

**A PBX feature is not permission to write.** Having an Extensions module does not let FS-ENRS overwrite a customer's
directory. In Model A, each PBX capability is **opt-in per resource class** [R]:

1. **Observe** (default): FS-ENRS reads registrations, gateways and dialplan; it changes nothing.
2. **Assign**: the customer assigns a resource class to FS-ENRS (for example "DID range 4000–4099", "extensions
   7000–7099", "gateway files with prefix `enrs_`", "one dialplan include"). This is recorded as an
   **ownership grant** (who granted it, when, scope).
3. **Manage**: FS-ENRS generates and deploys only inside the grant, with marker, backup and rollback.
4. **Release**: a grant can be withdrawn; FS-ENRS stops writing and the files become customer-owned again. They are
   left in place, never deleted automatically.

Owner direction (D2a, D2b, 2026-12-24): grants are **per FreeSWITCH server** (one server supported now, no multi-node)
and are **recorded by SUPER_ADMIN** with the customer's approver and date, in the audit log. Model B uses the same
grant record, created for the whole server at install. How grants are stored is designed in the 0-G brief
(gateways) and extended per resource class later.

**Deployment model vs connection mode.** The model (A/B/C) says **who owns** the server and its files. The
connection mode from `docs/dialplan-management/05` §5.1 says **how** FS-ENRS reaches it: **L** local files
(exists), **X** `mod_xml_curl` (approved 2026-11-28, implementation deferred, D6), **R** read-only (proposed). Any
model can use any mode; Model B is normally mode L. Writing files (0-G, 0c) applies to mode L only.

**Four ownership classes stay** (decision 2026-11-28): customer, FreeSWITCH sample, FS-ENRS-managed, FS-CC-managed.
Generated files (gateways from `sip_gateways` per D7, `enrs_ivr.xml`, future PBX files) are FS-ENRS-managed; Config
Center deploys them but is never their editor (`ARCHITECTURE.md` "Managed XML vs Generated XML").

### 0.6 Common telephony integration chain

[R] Every module (PBX or Emergency) follows one chain. Modules never write FreeSWITCH files themselves.

```mermaid
flowchart LR
  M[PBX and Emergency modules] --> DS[Domain services]
  DS --> TM[Telephony configuration model]
  TM --> VA[Validation]
  VA --> OV[Ownership verification<br/>marker, grant, model A/B]
  OV --> PIPE[Safe deployment pipeline<br/>Config Center DeploymentManager]
  PIPE --> VB[Versioning + backup]
  VB --> RL[Controlled reload / rescan<br/>allow-listed ESL]
  RL --> FS[FreeSWITCH runtime]
  RL -->|verify fails| RB[Automatic rollback]
```

- This is the frozen Core Pipeline in `ARCHITECTURE.md` (XML file on disk → Parser → Catalog → Provider → Provider
  Registry → Configuration Manager → Driver → Deployment Strategy) [D], with ownership verification made explicit
  for every resource, not only dialplan files.
- **File-based configuration stays.** Mode X (`mod_xml_curl` for separate servers) was **approved by the owner on
  2026-11-28** (`docs/dialplan-management/05` §5.1a) but conflicts with the frozen Core Pipeline. Under owner
  direction D6 (2026-12-24) that decision stays on record and **implementation is deferred** until the two are
  formally reconciled (see §5 and ADR-1).
- Every generated resource has **one owner**: customer, FreeSWITCH sample, FS-ENRS, or FS-CC (decision
  2026-11-28) [D].

### 0.7 Verified constraints carried from the 2026-12-23 audit

| Fact | Evidence | Class |
|---|---|---|
| `tenant_id` is an integer (`tenants.id SERIAL`), not a UUID | `backend/src/db/schema.sql:24-32` | [V] |
| Each organisation belongs to exactly one tenant (`organizations.tenant_id`, single column) | `schema.sql:56`; `organizationController.js:73-86`; `tenantScope.js:114` | [V] |
| `tenant_mappings` (M:N) is dropped by migration 041 and never used by code | `migrations/041_remove_obsolete_ens_v1_objects.sql:19,121-123` | [V] |
| The tenant is the only security boundary; organisation is a data-ownership key, not an access boundary | JWT carries `tenantId` only; no organisation check in `auth.js` / `rbac.js` | [V] |
| No "site" exists in schema or code; locations are building / floor / room / address under an organisation | `schema.sql:77-88`, migration 002 | [V] |
| Locations, departments, contacts and responder groups have no `tenant_id`; isolation depends on joining `organizations` | `schema.sql:79,94,108,128` | [V] |
| Tenant-unification Part 1 steps 1–4 merged in `8ad0b7d`; step 5 (constraints) not started; Part 2 (collapse) not needed | `git show 8ad0b7d`; `docs/tenant-unification/PLAN.md` | [V] |
| Migration 051 makes contact mobile and extension unique **platform-wide**, not per tenant | `migrations/051_contact_identifier_uniqueness.sql:1-5` | [V]; decision D4 open |
| Gateway deploy overwrites `sip_profiles/external/<name>.xml` with no ownership check, backup or atomic write (G1–G8) | `services/gatewayDeployment.js:18-44` | [V]; first fix, roadmap 0-G |
| IVR deploy overwrites `enrs_ivr.xml` / `ivr_executor.lua` with no ownership check, backup or rollback; internal key in the Lua file (G9–G10) | `services/deploymentEngine.js:165-188,239-240`; `utils/luaGenerator.js:51,64` | [V]; roadmap 0c |

### 0.8 Organisation, site and location model

```mermaid
flowchart TB
  P[Platform<br/>SUPER_ADMIN] --> T[Tenant<br/>security boundary, tenant_id INT]
  T --> O[Organisations<br/>exactly one tenant: exists]
  O --> S[Sites<br/>PROPOSED, D3 open]
  S --> L[Locations<br/>building / floor / room: exists]
  T --> TR[Telephony resources<br/>tenant required, site optional]
  T --> U[Users and roles]
  T --> CP[Configurations and policies]
```

- [R, D3 open] A **site** would carry its own `tenant_id` (NOT NULL) and an optional `organization_id`, with a check
  that both are in the same tenant. Locations could get an optional `site_id`. **No automatic conversion** of
  locations into sites.
- An organisation must not become a security boundary.
- Single-site customers see no extra screens (site optional everywhere) — decision 2026-11-28 "single-tenant stays
  simple" [D].
- No schema change is part of this revision; the Site table needs explicit approval.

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
7. **One FS-ENRS platform, FS-CC separate.** FS-ENRS is the unified communications platform (PBX + Emergency
   Services + common platform, §0). FS-CC stays an **independent** contact-centre product and repository
   (single-tenant, admin/supervisor roles): it owns ACD, queues, agents, contact-centre routing, the agent desktop,
   `callcenter.conf.xml` and its `cc_*` Lua files. FS-ENRS never modifies FS-CC-owned configuration, shares no
   database with it, and does not bring its multi-tenant roles or governance into FS-CC. They integrate through
   documented APIs and events; FS-ENRS treats FS-CC as a contact-centre service.
8. **Capability is not permission to write.** A PBX feature in the product never implies the right to change a
   customer-owned FreeSWITCH resource (§0.5).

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
| Organisations & sites (existing + proposed) | organizations, locations, departments (existing); sites (proposed, D3 open) | — | organisation / site API |
| Module entitlements (future, not designed) | per-tenant module enablement; licence data later (undecided) | — | entitlement check used by every module API |
| Settings registry (extend) | system_settings → global/tenant/user settings with schema | — | typed settings API |
| Config Center / publish pipeline (existing, extend) | config_versions, deployments, file ownership markers | **all** FS-ENRS-generated files | publish, diff, rollback, drift |
| Number inventory + routing (new, R2) | numbers (extends `emergency_numbers`), destinations, inbound/outbound routes, route versions | dialplan files (FS-ENRS-owned, per tenant context) | route CRUD, simulate, publish |
| Trunks (extend gateways) | gateways, gateway secrets (encrypted), health | sofia gateway files (FS-ENRS-owned, prefixed; via pipeline after 0-G) | trunk CRUD, health |
| PBX modules (new, part A) | extensions, devices, call-handling rules (forward/DND/follow-me), ring groups, voicemail, feature codes, provisioning | directory and dialplan files (FS-ENRS-owned, only inside an ownership grant in Model A) | extension / device / feature APIs |
| Emergency Services — ENS / ERS (existing, part B) | emergency_numbers bindings, ens_*, ers_*, emergency contacts, responder groups | ENS/ERS Lua scripts (deployed by hand today → pipeline) | campaign / incident APIs, internal lookups |
| IVR (existing) | ivr_flows, ivr_flow_versions, live pointer (new) | `enrs_ivr.xml`, `ivr_executor.lua` (via pipeline) | builder API, simulate |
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
- **Mode 2 — approved in principle, implementation deferred (D6).** Mode X (`mod_xml_curl` for separate servers) was approved on 2026-11-28 (`docs/dialplan-management/05` §5.1a), but it conflicts with the frozen Core Pipeline in `ARCHITECTURE.md`, which starts every configuration at "XML file on disk". Nothing is built until the two are reconciled. Research kept for that step: `mod_xml_curl` for directory (and possibly dialplan) when extensions grow to
  thousands or several FreeSWITCH nodes share one config. Needs HTTPS with certificate checks on (`enable-cacert-check`, `enable-ssl-verifyhost` are off by default) and a check on a lab copy that a "not found" answer falls back to static files while a fetch error does not [?], a cache, and a "not found" answer for everything FS-ENRS does not own (decision 2026-11-28 §5.1a).
- **Model A:** reloadxml and profile rescans affect the customer's whole server, so they run only in an agreed change window and only through the pipeline (§0.5).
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

## 7. Capabilities (18 from the study, plus 19–20 from the 2026-12-24 direction)

| # | Capability | Target design (short) | Builds on | FreeSWITCH part |
|---|---|---|---|---|
| 1 | Enterprise PBX (part A, approved direction D1) | Full PBX catalogue in §0.2: extensions, devices, registrations, ring groups, forwarding, voicemail, feature codes under SEC-8 policy, provisioning; in Model A only inside ownership grants | registrations, Config Center | sofia, directory, dptools |
| 2 | Unified communications | Presence (from registrations + calls), click-to-call, directory search, later chat | Socket.IO, PBX core | presence events, originate |
| 3 | Contact centre | **FS-CC**, a separate product and repository (unchanged ownership); FS-ENRS routes to queues and shares numbers, hours, CDR ids | fsccClient, IVR queue node | mod_callcenter (FS-CC) |
| 4 | IVR / call flow | Existing designer + live pointer, rollback, diff, sub-flows, simulator | registry.js, executor | generic Lua executor |
| 5 | Queue / routing engine | Number inventory → destinations; inbound/outbound routes; skills routing stays FS-CC (RT-1) | `emergency_numbers` | generated dialplan |
| 6 | Conference | Room resource (PINs hashed), profiles, live control, session history | ERS conference control | mod_conference |
| 7 | WebRTC | FS-CC softphone pattern (SIP.js, ticket relay) + TURN; shared package later | FS-CC agent desktop | sofia WSS, DTLS-SRTP |
| 8 | Trunks | First: gateway safety (roadmap 0-G: ownership check, prefixed tenant-unique names, atomic write, backup, rollback, encrypted secrets). Then health, ordered failover, per-tenant ownership | gateways (mig 015) | sofia gateways |
| 9 | Provisioning | Vendor plug-ins, logic-less templates, per-device tokens, approval of new devices | — | NOTIFY check-sync |
| 10 | Recording / CDR | CDR spool ingest; recordings with storage provider, hash, retention, legal hold | FS-CC CN-8 design | mod_xml_cdr, record_session |
| 11 | Real-time analytics | Event log → rollups → live dashboards; SLA formula reused from FS-CC | Socket.IO | ESL events |
| 12 | Omnichannel | "Interaction" model (voice first), channel adapters later; no fake channels | — | — |
| 13 | AI voice agents | Media fork (audio stream) → STT/LLM/TTS service behind an AI provider interface; on-prem models for air-gap | Piper TTS | mod_audio_stream-type fork [?] module choice open |
| 14 | Chatbots | Same AI layer, text channel adapter | — | — |
| 15 | Agentic workflows | Workflow definitions triggered by platform events, human approval steps, audit | event log | — |
| 16 | Automation | Scheduled jobs + event rules in the worker (e.g. retention, reports, alerts) | worker | — |
| 17 | Multi-tenant SaaS + on-prem | Same code; Model A and B first, Model C (shared SaaS FreeSWITCH) later (§0.5); on-prem = one or few tenants; offline packages | tenantScope | per-tenant context |
| 18 | HA / distributed FreeSWITCH | Node registry, per-node publish, ESL per node, active/standby first, later N+1; target level is open decision D5 (ADR-14) | Config Center | sofia recover; mod_callcenter state stays inside FS-CC (FS-ENRS never connects to it) |
| 19 | Emergency Services (part B) | ENS, ERS, emergency numbers, IVR, destinations, responders, site-aware operations, own navigation, monitoring and reports | existing ENS/ERS engines, `emergency_numbers` | ENS/ERS Lua, conference |
| 20 | Module entitlements (future) | Per-tenant module enablement checked in the backend beside role permission (§0.4); licensing undecided | tenantScope, rbac | — |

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

- Tenant key = `tenant_id` from the token: an **integer** (`tenants.id SERIAL`, `schema.sql:24`) [V], never a domain
  name. Its type stays as it is. FreeSWITCH context name is derived from it (`t_<id>`), so renaming a tenant never
  breaks routing.
- Below the tenant: organisations (exactly one tenant each) [V], proposed sites (D3 open) and existing locations
  (§0.8). Only the tenant is a security boundary.
- Model C (several tenants on one FreeSWITCH) is the case this diagram shows; it is future only. In Model A and B
  one tenant (or a few) uses a server, and the same naming keeps them apart.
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
