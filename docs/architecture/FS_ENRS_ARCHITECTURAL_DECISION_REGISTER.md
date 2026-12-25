# FS-ENRS architectural decision register (proposals)

Written 2026-12-23 from the FusionPBX study; revised 2026-12-24 after the read-only architecture and
multi-tenancy audit (2026-12-23) and the owner's product-direction decision. **D1 (product scope, ADR-16) is approved by the
owner (2026-12-24); D2a–D13 are owner directions on architecture only (not implementation approval); none of
the ADRs below is approved as an implementation.** Each status means:
**Recommended** (team recommends; owner OK still needed) · **Requires user decision** (a real business choice) ·
**Deferred** (decide later) · **Not recommended**. Approved decisions are recorded only in
`FS-ENGINEERING/ENGINEERING_DECISION_LOG.md` after the owner says so.
Evidence: [research](FUSIONPBX_ARCHITECTURE_RESEARCH.md), [gaps](FUSIONPBX_FS_ENRS_FEATURE_GAP_ANALYSIS.md),
[target](FS_ENRS_TARGET_ARCHITECTURE.md), [roadmap](../roadmap/FS_ENRS_PRODUCT_ENGINEERING_ROADMAP.md).

## Owner decision register (status 2026-12-24)

| # | Decision | Status | What it blocks |
|---|---|---|---|
| D1 | Product scope | **Approved by the owner 2026-12-24:** one FS-ENRS application with full PBX/UC capabilities **and** Emergency Communications and Response, on a common platform. No separate PBX product or repository (ADR-16). To be entered in `ENGINEERING_DECISION_LOG.md` when the owner confirms the wording | — (unblocks PBX design work) |
| D2 | Deployment models | **Direction given 2026-12-24.** Model A (customer-owned FreeSWITCH) and Model B (dedicated) are the initial targets; Model C (shared SaaS) future only (ADR-17). Owner direction on the details: **D2a** ownership grants are per FreeSWITCH server, one server supported now, no multi-node; **D2b** SUPER_ADMIN records the customer's grant with approver and date, audited; **D2c** in Model A every reloadxml/rescan needs an explicit confirmation that explains its server-wide effect, no deploy windows or queue now; **D2d** gateway files are named `enrs_gw_<gatewayId>.xml`, the FreeSWITCH gateway name is never renamed | — |
| D3 | Site architecture | **Open.** Recommended: optional Site level (tenant required, organisation optional), locations keep their meaning (ADR-19) | any telephony-to-site link; site-aware emergency operations |
| D4 | Contact-number uniqueness (migration 051 is platform-wide) | **Open.** Options: keep platform-wide, or unique per tenant (needs a migration plan; reverses part of an approved rule) | hosted multi-tenant use; not Phase 0 |
| D5 | HA target (ADR-14) | **Deferred.** No uptime target, RPO/RTO or budget decided | Phase 6 only |
| D6 | `mod_xml_curl` (mode X) | **Owner direction 2026-12-24: option B.** The 2026-11-28 approval of mode X for separate servers (decision 4, `docs/dialplan-management/05` §5.1a) **stays on record as an existing decision**. Implementation is deferred until that decision and the frozen Core Pipeline in `ARCHITECTURE.md` are formally reconciled. Nothing xml_curl-related is built now | mode X / separate-server work |
| D7 | Gateway file ownership | **Owner direction 2026-12-24: option A.** The `sip_gateways` module (database) is authoritative; gateway XML files are generated FS-ENRS-owned artefacts (ownership class "FS-ENRS-managed", Generated XML). Config Center may deploy them but must not own or edit them. Needs the frozen ownership-table row added in the 0-G pull request | 0-G |
| D8 | Config Center on customer files | **Owner direction 2026-12-24.** Model A: read-only for customer-owned files. Model B: still respects the four frozen ownership classes and never overwrites customer or sample files | 0-G |
| D9 | SUPERVISOR gateway rights | **Owner direction 2026-12-24.** Remove SUPERVISOR create, update, deploy and delete; keep the list, tenant-isolated | 0-G |
| D10 | Duplicate gateway names | **Owner direction 2026-12-24.** Reject new duplicates on the same FreeSWITCH server; report existing ones; never auto-rename | 0-G |
| D11 | Deleting a referenced gateway | **Owner direction 2026-12-24.** Refuse while ENS/ERS or other configuration references it; keep the file in backup when deletion is allowed | 0-G |
| D12 | Gateway secret encryption | **Direction approved 2026-12-24; implementation not approved.** A separate review of key management, installation/upgrade, backfill, recovery and rollback comes first. No release, no fs-cp change now | 0-G secret part |
| D13 | Automatic rollback | **Owner direction 2026-12-24.** Stays **disabled** until the failure scenarios pass in controlled tests and the owner separately approves enabling it | 0-G, 0c |
| D14 | Split 0-G | **Owner direction 2026-12-24.** 0-G1 = gateway file ownership, safe deployment, permissions, Config Center protection, RBAC, audit. 0-G2 = database password encryption, key management, backfill, recovery; stays separate until its migration and security review is complete. 0-G1 is not delayed for 0-G2 | 0-G2 only |
| D15 | D8 scope in 0-G1 | **Owner direction 2026-12-24.** Model A read-only restriction applies to customer-owned files under `sip_profiles/` only. No global restriction of Config Center access to `vars.xml` or other directories. Four ownership classes preserved | — |
| D16 | ENS campaign protection | **Owner direction 2026-12-24.** Saving a gateway change (draft) is allowed; **deployment** is refused while an active ENS campaign (queued, running or paused) references the gateway, with a message naming the campaign; retry allowed after it finishes; an active emergency campaign is never modified or interrupted | — |
| D17 | Frozen ownership row | **Owner direction 2026-12-24.** Add one explicit row to the `ARCHITECTURE.md` ownership table for FS-ENRS-generated gateway files; `sip_gateways` stays authoritative; Config Center deploys but never owns or edits them; customer and sample files stay protected. The row is written in the 0-G1 pull request | 0-G1 |
| U-D1 | Read-only call-flow map vs the frozen "call flow diagrams" exclusion (`ARCHITECTURE.md` Out of Scope) | **Open.** Recommended: amend the frozen spec for a read-only map generated from the typed models | Track U step U10 |
| U-D2 | Visual routing builder vs the frozen "visual dialplan designer" exclusion | **Open.** Recommended: keep routing form-based; visual building only in the IVR designer | Track U |
| U-D3 | Business-hours calendar owner for PBX customers (FS-CC owns the calendar today) | **Open.** Must respect the FS-CC boundary | Track U step U8, routing by hours |
| U-D4 | Place of today's Config Center | **Open.** Recommended: SUPER_ADMIN "Advanced: FreeSWITCH files", unchanged | Track U information architecture |
| U-D5 | Usability targets per feature | **Open.** Set by the owner per brief | Track U acceptance |

**Scope of the 2026-12-24 directions:** architectural direction only. They are **not** approval to implement, migrate
the database, change FreeSWITCH configuration, deploy to the lab, modify runtime systems, commit, push, merge or
release. None is yet entered in `ENGINEERING_DECISION_LOG.md`.
| ADR-12 | Browser calling for FS-ENRS users | **Deferred** unless the owner decides separately | Phase 5 only |

Not owner decisions (engineering decides in briefs): event format, worker design, context naming, file-prefix
details within D2, encryption approach, test plans.

Summary:

"When" is proposed timing only, not a schedule. Items marked **NEEDS OWNER APPROVAL** change live call or config behaviour and need their own approval with before/after behaviour.

| # | Decision | Status | When |
|---|---|---|---|
| 1 | FusionPBX-style XML generation | Recommended: files (frozen Core Pipeline); no Lua XML handler. Mode X (`mod_xml_curl`) was approved 2026-11-28 for separate servers but conflicts with the frozen pipeline: implementation deferred until reconciled (D6) | Now (files) |
| 2 | Dialplan abstraction layer | Recommended: typed route model, no raw XML rows | Now (phase 1a) |
| 3 | Dialplan versions and rollback | Recommended: live pointer + immutable versions | Now (phase 2) |
| 4 | Safe publish to FreeSWITCH | Recommended: one pipeline for all generated files, with ownership verification for every resource; gateways first (0-G) | Now (phase 0, 0-G first) |
| 5 | Multiple FreeSWITCH nodes | Deferred: node registry design now, build in phase 6 | Defer |
| 6 | Tenant isolation | Recommended (refined 2026-12-24): integer `tenant_id` key, derived context names, organisation inside one tenant | Now |
| 7 | FS-ENRS platform and FS-CC contact centre stay separate | Recommended: FS-CC independent, owns CC; FS-ENRS owns PBX + Emergency | Confirmed in the owner's 2026-12-24 direction |
| 8 | Standard event processing | Recommended: one envelope + durable log | Now (phase 0f) |
| 9 | Reliable real-time distribution | Recommended: Socket.IO + sequence replay | Now (with 8) |
| 10 | Queue strategies | Recommended: mod_callcenter via FS-CC; skills in FS-CC | Proposed: confirm with owner |
| 11 | Conference resources | Recommended: room resource on mod_conference | Phase 4 |
| 12 | WebRTC | **Deferred**; if built, a shared package from FS-CC's engine, never a second engine | Phase 5 |
| 13 | Multiple SIP providers | Recommended: ordered gateways + cause failover, rules per deployment model; after 0-G | Phase 1d |
| 14 | HA/DR | Deferred (D5): target uptime and budget | Phase 6 |
| 15 | Air-gapped deployment | Recommended: offline-first everywhere (already the rule) | Now |
| 16 | Unified product: PBX + Emergency + common platform | **Approved (D1, 2026-12-24)** | Now (architecture) |
| 17 | Deployment models A/B/C and configuration ownership | Recommended; owner direction D2a–D2d given 2026-12-24 | Now (design), with 0-G |
| 18 | Module entitlement vs role permission | Recommended architecture only; licensing undecided | Future (design brief before any build) |
| 19 | Sites | Requires user decision (D3) | Before site-aware features |

---

### ADR-1 — Should FS-ENRS use FusionPBX-style XML generation?

- **Context.** FusionPBX lets FreeSWITCH ask a Lua script (`xml_handler`) for directory, dialplan and 7 config
  files at call time, reading PostgreSQL through a cache; some XML is still written to disk. FS-ENRS writes files.
- **Recommended approach.** Keep **generated files** (Config Center pipeline). Any use of **`mod_xml_curl`** (the
  2026-11-28 mode X decision, or directory lookups at scale) is deferred under D6. Do not adopt a
  Lua XML handler that queries the DB.
- **Alternatives.** (a) Lua XML handler reading the DB (FusionPBX). (b) `mod_xml_curl` for everything. (c) Files only.
- **Pros.** Files work on a customer's FreeSWITCH with nothing extra, survive app downtime, are diffable and
  versioned. xml_curl scales directory lookups.
- **Cons.** Files need reloadxml (cheap but global); xml_curl adds a hard runtime dependency: a fetch error or timeout leaves the lookup unanswered, while a "not found" reply should let FreeSWITCH continue to static XML [?] (to verify on a lab copy: fetch error vs not-found); TLS checks are off by default (`enable-cacert-check`, `enable-ssl-verifyhost`); no documented failover. Mitigations: short `timeout`, `disable-100-continue`, an HA URL behind a load balancer.
- **Migration.** None now. Only if the frozen spec is changed: xml_curl behind a per-node setting, answering "not found" for anything FS-ENRS
  does not own (decision 2026-11-28 §5.1a).
- **Risks.** xml_curl outage = no registrations; mitigated by HA API and short timeouts.
- **Existing decision (history).** On 2026-11-28 the owner **approved** mode X — `mod_xml_curl` for separate
  FreeSWITCH servers, authenticated HTTPS, answering only for FS-ENRS-owned routes, plus a local static security
  baseline — in `docs/dialplan-management/05-freeswitch-integration-guide.md` §5.1a and
  `FS-ENGINEERING/ENGINEERING_DECISION_LOG.md`. That decision stands.
- **Conflict.** `ARCHITECTURE.md` (frozen) starts every configuration at "XML file on disk" and says no layer may be
  bypassed. Mode X serves configuration over HTTP, so the approved decision and the frozen spec disagree. The
  earlier revision of this ADR wrongly described xml_curl as never approved.
- **Owner direction D6 (2026-12-24, option B).** Keep decision 4 on record; defer implementation until the two are
  formally reconciled (either the frozen spec gains a documented mode-X path, or decision 4 is revised). No
  xml_curl work now.
- **Now or defer.** Files now (Recommended). Mode X: approved in principle, implementation deferred (D6).

### ADR-2 — A dialplan abstraction layer?

- **Recommended.** Typed models (number, destination, inbound route, outbound route, call rules, feature codes)
  rendered by generators per node type. No raw XML rows, no free-form application names from users; allowed
  applications are an allow-list per generator.
- **Alternatives.** FusionPBX detail rows (condition/action) plus raw XML editor; hand-written XML per customer.
- **Pros.** One source of truth; validation and simulation possible; tenant-safe. **Cons.** Less flexible for exotic
  needs → a SUPER_ADMIN-only "custom file" stays possible as a customer-owned file (never edited by FS-ENRS).
- **Migration.** R2 builds models for new numbers; existing ENS/ERS hand-written entries migrated per tenant with
  backup. **Risks.** Ordering vs customer dialplan → R1 inspector verifies order. **Now (phase 1a). Recommended.**

### ADR-3 — Dialplan versions and rollback

- **Recommended.** Immutable versions for routes and IVR; a `live_version_id` pointer per object; rollback = move the
  pointer and re-publish; server-side diff. Keep N versions (setting), never delete a version that was live in the
  retention window.
- **Alternatives.** Re-publish an old version as a new one (today); file backups only.
- **Pros.** One-click, auditable undo. **Cons.** More rows; executor contract change.
- **Migration.** Null pointer = today's behaviour. **Risks.** Pointer and file out of step → drift check after
  publish. **Now (phase 2). Recommended.**

### ADR-4 — Safe publish to FreeSWITCH

- **Recommended.** Every FS-ENRS-written file goes through one pipeline: validate → render → diff → backup →
  atomic write (temp + rename) → reload/rescan → verify (`xml_locate` / status) → record version → automatic
  rollback on failure. Ownership marker + checksum in each file; drift detection; one writer per file.
- **Alternatives.** Per-feature writers (today: three paths with different safety); FusionPBX cache flush only.
- **Pros.** Same safety everywhere; audit. **Cons.** Refactor of IVR and gateway deploy.
- **NEEDS OWNER APPROVAL.** Before: three paths (Config Center with backup + rollback; IVR XML atomic but no backup; executor Lua and gateways non-atomic, no backup). After: one path, with verification and **automatic rollback (a second reloadxml)** as new behaviour.
- **Migration.** Prove byte-identical output, then switch callers. **Risks.** Deploy timing changes → lab dry run.
  **Now (phase 0b/0c). Recommended.**

### ADR-5 — Multiple FreeSWITCH nodes

- **Recommended.** Node registry (`fs_nodes`: role, address, ESL credentials reference, status); publish per node
  with drift per node; ESL connection per node in the event normaliser; calls tagged with `node_id`. Start
  active/standby, then N+1 behind an SBC. mod_callcenter multi-node stays FS-CC's decision (its docs warn shared
  DB + XML re-apply is unsuitable). Two nodes must never share one callcenter DB and XML, because both would claim agent and tier state.
- **Alternatives.** Single node forever; shared config via xml_curl only.
- **Pros.** Scale and resilience. **Cons.** Complexity, testing needs more than one lab VM.
- **Now or defer.** Design data model in phase 0 (node_id in events), build in phase 6. **Deferred.**

### ADR-6 — Tenant isolation

- **Recommended.** Tenant key = `tenant_id` from the token (existing): an **integer** (`tenants.id SERIAL`, `backend/src/db/schema.sql:24`), not a UUID; its type stays. FreeSWITCH context names derived from
  the id (`t_<short id>`), never from a domain name. Numbers and resources assigned by SUPER_ADMIN. `tenant_id`
  NOT NULL on tenant data where safe; children carry it too for direct filtering. Live control checks the channel's
  tenant. Secrets encrypted. Limits enforced in API/DB. The permanent role rule (SUPER_ADMIN > ADMIN > SUPERVISOR >
  OPERATOR > VIEWER, SUPER_ADMIN global in All Tenants and selected-tenant modes) is unchanged.
- **Alternatives.** FusionPBX domain-name-as-tenant with shared global contexts; database per tenant.
- **Pros.** Rename-safe, no cross-tenant contexts. **Cons.** Migration to add tenant_id on child tables.
- **Verified 2026-12-23.** Each organisation belongs to exactly one tenant (`organizations.tenant_id`,
  `schema.sql:56`; `tenantScope.js:114`). The M:N table `tenant_mappings` is dropped by migration 041 and never
  used, so there is no many-to-many concern and tenant-unification Part 2 (collapse organisations into tenants)
  is not needed. Organisation is a data-ownership key, **not** a security boundary. Locations, departments,
  contacts and responder groups have no `tenant_id` and rely on joining `organizations`: every by-id lookup needs
  an isolation test. Tenant-unification Part 1 steps 1–4 are merged (`8ad0b7d`); step 5 (constraints) is open.
  Migration 051 makes contact numbers unique platform-wide: decision D4.
- **Migration.** Additive columns, backfill, then constraints (separate approved migration plan, decision
  2026-11-28). **Now (phase 0 gaps; constraints phase 6). Recommended.**

### ADR-7 — FS-ENRS platform and FS-CC contact centre stay separate

- **Recommended, consistent with the owner's 2026-12-24 direction.** FS-ENRS = the unified platform (PBX/UC,
  IVR, Emergency Services, common platform; ADR-16). FS-CC = independent contact-centre product and repository
  (ACD, queues, agents, contact-centre routing, agent desktop, supervisor, QM); it owns `callcenter.conf.xml` and
  its `cc_*` Lua files, which FS-ENRS never modifies. FS-CC is not merged into FS-ENRS, and FS-ENRS roles and
  tenancy are not imported into FS-CC. Integration by service API, call correlation id and events; no shared DB; FS-CC remains
  single-tenant with admin/supervisor roles.
- **Alternatives.** Merge FS-CC into FS-ENRS; rebuild queues in FS-ENRS.
- **Pros.** Keeps FS-CC's working, lab-verified features (far ahead of FusionPBX). **Cons.** Two admin portals until
  M7 "one platform" (sign-in/shell) is decided. **Now (confirm). Recommended.**

### ADR-8 — Standard event processing

- **Recommended.** One envelope (`id, seq, type, tenant_id, occurred_at, node_id, correlation_id, subject, data`),
  a normaliser per FreeSWITCH node, a durable `platform_events` table partitioned by day, consumers read by `seq`.
  Raw ESL never reaches the browser.
- **Alternatives.** Per-feature ESL handlers (today); message broker (Kafka/NATS) — heavier to run air-gapped.
- **Pros.** Replay, audit, AI-readable (AI-2). **Cons.** Write volume → partitions + retention.
- **Migration.** Run beside current handlers; move consumers one by one. **Now (phase 0f). Recommended.**

### ADR-9 — Reliable real-time distribution

- **Recommended.** Keep Socket.IO tenant rooms; add the event `seq` so clients resume from the last seen event
  (replay from `platform_events`); Redis adapter only when the API runs more than one instance.
- **Alternatives.** Polling (FusionPBX call centre view: 1.5 s, 3 ESL commands per viewer); SSE.
- **Now (with ADR-8). Recommended.**

### ADR-10 — Queue strategies

- **Recommended.** Use mod_callcenter strategies through FS-CC (8 documented strategies plus tier rules). Skills,
  caller priority, estimated wait and keep-place callback are FS-CC roadmap items (RT-1, M8 S6). FS-ENRS does not
  build a second ACD; ERS ring-all stays for responders.
- **Alternatives.** Custom ACD in Node; mod_fifo. **Not recommended:** a parallel queue engine in FS-ENRS.
  **Now (confirm). Recommended.**

### ADR-11 — Conference resources

- **Recommended.** A room resource (tenant, number, PINs hashed, profile, max members, recording policy,
  moderator rules) executed by mod_conference with one generic Lua room script; live control generalised from the
  ERS control layer; session/member history from `conference::maintenance` (one event subclass; add-member / del-member come from its `Action` header). The room script verifies PINs through the internal API (like ENS `verify-pin`) and never puts a PIN in a channel variable or log. Capacity limits per tenant and node.
- **Alternatives.** FusionPBX-style rooms with clear-text PINs; external conferencing product.
- **Phase 4. Recommended.**

### ADR-12 — WebRTC

- **Options.** (a) FS-ENRS users get calling through a shared softphone package extracted from FS-CC's production
  engine (SIP.js, ticket relay). (b) Browser calling stays in FS-CC only; FS-ENRS operators use SIP phones.
  (c) A new engine in FS-ENRS (**Not recommended**: two engines diverge).
- **Common to all.** TURN (coturn) with short-lived credentials; DTLS-SRTP; WSS behind a valid certificate.
- **Status: Deferred** (2026-12-24). Not a Phase 1 dependency. If the owner later decides FS-ENRS users need
  browser calling, the only accepted shape is option (a): a shared package from FS-CC's production engine, decided
  on the FS-CC side too. Never a second engine. Phase 5.

### ADR-13 — Multiple SIP providers

- **Recommended.** Trunks per tenant or shared (SUPER_ADMIN); outbound routes with ordered trunks and failover on
  chosen hangup causes expressed as FreeSWITCH hangup causes (e.g. SERVICE_UNAVAILABLE, NETWORK_OUT_OF_ORDER, NORMAL_TEMPORARY_FAILURE; never USER_BUSY), mapping from SIP codes to be checked in the lab; per-trunk channel limits; health from `sofia xmlstatus gateway` (a trunk with `register=false` shows NOREG, so health needs `ping`/`ping-max` in the gateway config); caller-ID rules per route; secrets encrypted; LCR later.
- **NEEDS OWNER APPROVAL.** Before: one gateway, no failover (also for ENS dialling via `dialResolver.js`). After: ordered gateways + cause list; adding `ping` options changes gateway config.
- **Alternatives.** One default gateway (today `dialResolver.js`); FusionPBX max three bridges without health.
- **Per deployment model (2026-12-24).** Model A: only gateways inside an ownership grant, never a customer
  gateway file. Model B: all FS-ENRS gateways via the pipeline. Model C: tenant-unique names and per-gateway
  `startgw`/`killgw`, no profile-wide rescan. All models: only after 0-G (gateway safety) is done.
- **Phase 1d. Recommended.**

### ADR-14 — HA/DR

- **Options.** (a) Single server + tested backup/restore (RPO 24 h, RTO hours). (b) Active/standby: PostgreSQL
  replica + standby FreeSWITCH + VIP (RPO minutes, RTO minutes, calls in progress may drop). (c) Active/active
  FreeSWITCH behind an SBC + DB replica (best, most complex).
- **Recommendation.** (a) now with a restore drill, (b) for production customers, (c) only for large SaaS.
- **Status: Deferred (D5)** (target uptime, customer contracts, hardware budget). No SLA,
  RPO/RTO or budget is assumed here. Phase 6.

### ADR-15 — Air-gapped deployment (servers have no internet)

- **Recommended.** Offline-first everywhere (already an owner rule): fs-cp release package with all images
  (incl. PostgreSQL/Redis), checksums, manifest of source commits, install/upgrade/rollback guides; no runtime
  downloads (fonts, CDNs, models, voices, phone firmware); AI models and Piper voices shipped in the package;
  licences and certificates from files; NTP local. CI checks the built UI for external URLs.
- **Alternatives.** Online installer (FusionPBX `wget | sh` style) — **Not recommended** for our customers.
- **Now. Recommended.**

### ADR-16 — One unified product: PBX + Emergency Services + common platform

- **Owner decision D1, approved 2026-12-24.** FS-ENRS evolves into a Unified Enterprise Communications Platform
  powered by FreeSWITCH, in this repository and application. No separate FS-PBX product, repository or
  application. The name may change later.
- **Consequences.** General-purpose PBX features (extensions, devices, registrations, trunks, numbers, dialplan,
  routing, ring groups, forwarding, Follow Me, pickup, park, DND, voicemail, IVR, time conditions, feature codes,
  provisioning, CDR, recordings, monitoring — catalogue in `FS_ENRS_TARGET_ARCHITECTURE.md` §0.2) are **future
  FS-ENRS capabilities**, not exclusions. Emergency Services stay first-class, with their own navigation and
  controls. Both use one common platform (no duplicate infrastructure).
- **Supersedes** the 2026-12-23 audit recommendation that FS-ENRS should only integrate with customer PBXs.
  **Does not change** customer-file protection in Model A (ADR-17) or the urgency of gateway safety (0-G).

### ADR-17 — Deployment models and configuration ownership

- **Recommended (owner direction D2a–D2d, 2026-12-24).** Model A (customer-owned FreeSWITCH) and Model B (dedicated) are the initial
  targets; Model C (shared SaaS FreeSWITCH) is future only.
- **Model A rule.** Customer extensions, registrations, phones, profiles and normal dialplan stay protected. FS-ENRS
  manages only resources the customer explicitly assigns (observe → assign → manage → release; target
  architecture §0.5). A PBX capability is never by itself permission to write.
- **All models.** Every generated resource has one owner (customer, FreeSWITCH sample, FS-ENRS, FS-CC); every write
  goes through validation → ownership verification → pipeline → version and backup → controlled reload →
  verify → rollback. File-based configuration stays (ADR-1).
- **Owner direction (D2a–D2d, 2026-12-24).** Grants per FreeSWITCH server, one server now; recorded by SUPER_ADMIN
  with approver and date and audited; Model A reload/rescan only after an explicit confirmation of the server-wide
  effect (no windows or queue); gateway files `enrs_gw_<gatewayId>.xml`, FreeSWITCH gateway names unchanged.
- **Deployment model vs connection mode.** Two independent questions:

  | | Mode L — local files (exists) | Mode X — xml_curl (approved 2026-11-28, deferred D6) | Mode R — read-only (proposed) |
  |---|---|---|---|
  | Model A — customer-owned | FS-ENRS writes only inside the customer's grant | FreeSWITCH asks FS-ENRS only for FS-ENRS-owned routes | FS-ENRS writes nothing; produces files for the customer's IT |
  | Model B — dedicated | normal case (today's fs-cp) | possible, deferred | not needed |
  | Model C — shared SaaS (future) | per-tenant names | deferred | — |

  The model says **who owns** the server and its files; the mode says **how** FS-ENRS reaches it. 0-G covers mode L
  only; in modes X and R gateway files are not written by FS-ENRS.
- **Four ownership classes stay** (decision 2026-11-28): customer, FreeSWITCH sample, FS-ENRS-managed, FS-CC-managed.
  Gateway files generated from `sip_gateways` are FS-ENRS-managed (D7).

### ADR-18 — Module entitlement and role permission

- **Recommended architecture only.** Two separate backend checks on every module API: *entitlement* (is this tenant
  allowed to use the module?) and *permission* (may this user do this operation?). Frontend menu visibility is
  presentation only.
- **Unchanged.** Role hierarchy `SUPER_ADMIN > ADMIN > SUPERVISOR > OPERATOR > VIEWER`; SUPER_ADMIN global
  administrative access in All Tenants and selected-tenant modes.
- **Not decided by the owner (not invented here).** Commercial packages, pricing, licence enforcement, the final
  module catalogue, per-module role permissions, licence type. `feature_flags` is inert today and is not an
  entitlement system. **Future: a design brief before any build.**

### ADR-19 — Sites

- **Requires user decision (D3).** Recommended: optional Site level with its own `tenant_id` (NOT NULL) and optional
  `organization_id` (same tenant enforced); locations keep their meaning and may get an optional `site_id`; no
  automatic conversion; organisation never a security boundary; single-site customers see no extra screens.
  Nothing exists today (no "site" in schema or code, verified 2026-12-23). No schema change without approval.
