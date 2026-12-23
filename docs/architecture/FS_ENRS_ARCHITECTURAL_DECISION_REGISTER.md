# FS-ENRS architectural decision register (proposals)

Written 2026-12-23 from the FusionPBX study. **None of these is approved.** Each status means:
**Recommended** (team recommends; owner OK still needed) · **Requires user decision** (a real business choice) ·
**Deferred** (decide later) · **Not recommended**. Approved decisions are recorded only in
`FS-ENGINEERING/ENGINEERING_DECISION_LOG.md` after the owner says so.
Evidence: [research](FUSIONPBX_ARCHITECTURE_RESEARCH.md), [gaps](FUSIONPBX_FS_ENRS_FEATURE_GAP_ANALYSIS.md),
[target](FS_ENRS_TARGET_ARCHITECTURE.md), [roadmap](../roadmap/FS_ENRS_PRODUCT_ENGINEERING_ROADMAP.md).

Summary:

"When" is proposed timing only, not a schedule. Items marked **NEEDS OWNER APPROVAL** change live call or config behaviour and need their own approval with before/after behaviour.

| # | Decision | Status | When |
|---|---|---|---|
| 1 | FusionPBX-style XML generation | Recommended: files now, `mod_xml_curl` later as an option; no Lua XML handler | Now (files) / defer (xml_curl) |
| 2 | Dialplan abstraction layer | Recommended: typed route model, no raw XML rows | Now (phase 1a) |
| 3 | Dialplan versions and rollback | Recommended: live pointer + immutable versions | Now (phase 2) |
| 4 | Safe publish to FreeSWITCH | Recommended: one pipeline for all generated files | Now (phase 0) |
| 5 | Multiple FreeSWITCH nodes | Deferred: node registry design now, build in phase 6 | Defer |
| 6 | Tenant isolation | Recommended: `tenant_id` key, derived context names | Now |
| 7 | Separate PBX and contact centre | Recommended: keep FS-CC as CC owner | Proposed: confirm with owner |
| 8 | Standard event processing | Recommended: one envelope + durable log | Now (phase 0f) |
| 9 | Reliable real-time distribution | Recommended: Socket.IO + sequence replay | Now (with 8) |
| 10 | Queue strategies | Recommended: mod_callcenter via FS-CC; skills in FS-CC | Proposed: confirm with owner |
| 11 | Conference resources | Recommended: room resource on mod_conference | Phase 4 |
| 12 | WebRTC | Requires user decision: shared softphone package vs FS-CC only | Phase 5 |
| 13 | Multiple SIP providers | Recommended: ordered gateways + cause failover | Phase 1d |
| 14 | HA/DR | Requires user decision: target uptime and budget | Phase 6 |
| 15 | Air-gapped deployment | Recommended: offline-first everywhere (already the rule) | Now |

---

### ADR-1 — Should FS-ENRS use FusionPBX-style XML generation?

- **Context.** FusionPBX lets FreeSWITCH ask a Lua script (`xml_handler`) for directory, dialplan and 7 config
  files at call time, reading PostgreSQL through a cache; some XML is still written to disk. FS-ENRS writes files.
- **Recommended approach.** Keep **generated files** (Config Center pipeline) as the default. Add **`mod_xml_curl`
  for the directory only** as an option when tenants have thousands of extensions or several nodes. Do not adopt a
  Lua XML handler that queries the DB.
- **Alternatives.** (a) Lua XML handler reading the DB (FusionPBX). (b) `mod_xml_curl` for everything. (c) Files only.
- **Pros.** Files work on a customer's FreeSWITCH with nothing extra, survive app downtime, are diffable and
  versioned. xml_curl scales directory lookups.
- **Cons.** Files need reloadxml (cheap but global); xml_curl adds a hard runtime dependency: a fetch error or timeout leaves the lookup unanswered, while a "not found" reply should let FreeSWITCH continue to static XML [?] (to verify on a lab copy: fetch error vs not-found); TLS checks are off by default (`enable-cacert-check`, `enable-ssl-verifyhost`); no documented failover. Mitigations: short `timeout`, `disable-100-continue`, an HA URL behind a load balancer.
- **Migration.** None now; xml_curl later behind a per-node setting, answering "not found" for anything FS-ENRS
  does not own (decision 2026-11-28 §5.1a).
- **Risks.** xml_curl outage = no registrations; mitigated by HA API and short timeouts.
- **Now or defer.** Files now; xml_curl deferred to phase 6. **Status: Recommended.**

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

- **Recommended.** Tenant key = `tenant_id` UUID from the token (existing). FreeSWITCH context names derived from
  the id (`t_<short id>`), never from a domain name. Numbers and resources assigned by SUPER_ADMIN. `tenant_id`
  NOT NULL on tenant data where safe; children carry it too for direct filtering. Live control checks the channel's
  tenant. Secrets encrypted. Limits enforced in API/DB. The permanent role rule (SUPER_ADMIN > ADMIN > SUPERVISOR >
  OPERATOR > VIEWER, SUPER_ADMIN global in All Tenants and selected-tenant modes) is unchanged.
- **Alternatives.** FusionPBX domain-name-as-tenant with shared global contexts; database per tenant.
- **Pros.** Rename-safe, no cross-tenant contexts. **Cons.** Migration to add tenant_id on child tables.
- **Migration.** Additive columns, backfill, then constraints (separate approved migration plan, decision
  2026-11-28). **Now (phase 0 gaps; constraints phase 6). Recommended.**

### ADR-7 — Separate PBX and contact centre?

- **Recommended.** Yes. FS-ENRS = PBX/UC/IVR/ENS/ERS platform; FS-CC = contact centre (queues, agents, desk,
  supervisor, QM). Integration by service API, call correlation id and events; no shared DB; FS-CC remains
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
- **Status: Requires user decision** (product scope: do ENS/ERS operators need a browser phone?). Phase 5.

### ADR-13 — Multiple SIP providers

- **Recommended.** Trunks per tenant or shared (SUPER_ADMIN); outbound routes with ordered trunks and failover on
  chosen hangup causes expressed as FreeSWITCH hangup causes (e.g. SERVICE_UNAVAILABLE, NETWORK_OUT_OF_ORDER, NORMAL_TEMPORARY_FAILURE; never USER_BUSY), mapping from SIP codes to be checked in the lab; per-trunk channel limits; health from `sofia xmlstatus gateway` (a trunk with `register=false` shows NOREG, so health needs `ping`/`ping-max` in the gateway config); caller-ID rules per route; secrets encrypted; LCR later.
- **NEEDS OWNER APPROVAL.** Before: one gateway, no failover (also for ENS dialling via `dialResolver.js`). After: ordered gateways + cause list; adding `ping` options changes gateway config.
- **Alternatives.** One default gateway (today `dialResolver.js`); FusionPBX max three bridges without health.
- **Phase 1d. Recommended.**

### ADR-14 — HA/DR

- **Options.** (a) Single server + tested backup/restore (RPO 24 h, RTO hours). (b) Active/standby: PostgreSQL
  replica + standby FreeSWITCH + VIP (RPO minutes, RTO minutes, calls in progress may drop). (c) Active/active
  FreeSWITCH behind an SBC + DB replica (best, most complex).
- **Recommendation.** (a) now with a restore drill, (b) for production customers, (c) only for large SaaS.
- **Status: Requires user decision** (target uptime, customer contracts, hardware budget). Phase 6.

### ADR-15 — Air-gapped deployment (servers have no internet)

- **Recommended.** Offline-first everywhere (already an owner rule): fs-cp release package with all images
  (incl. PostgreSQL/Redis), checksums, manifest of source commits, install/upgrade/rollback guides; no runtime
  downloads (fonts, CDNs, models, voices, phone firmware); AI models and Piper voices shipped in the package;
  licences and certificates from files; NTP local. CI checks the built UI for external URLs.
- **Alternatives.** Online installer (FusionPBX `wget | sh` style) — **Not recommended** for our customers.
- **Now. Recommended.**
