# Implementation Plan — FS-ENRS Dialplan and Routing Management

> Status: **proposal, nothing implemented (2026-11-28)**. Each phase is a separate branch + PR, lab-verified before the
> next. Every phase: unit tests, real-DB tests where SQL changes, full fs-enrs regression (KF-2 baseline unchanged),
> build, lab check with evidence, docs update.

## R1 — Ownership model foundation (small, unblocks everything)
**Owner decision 5 (2026-11-28): APPROVED (validator correction, R1 only; implementation starts only after explicit go-ahead).** Safeguards: (1) duplicate names in customer and FreeSWITCH sample files are informational notes, not blocking errors; (2) duplicates in FS-ENRS-managed files stay blocking errors; (3) validation follows real FreeSWITCH behaviour (matching patterns and order), not names alone; (4) the correction never rewrites, reformats or deploys customer or sample files; (5) all validation checks unrelated to duplicate names are preserved; (6) regression tests: stock default.xml validates with notes only, managed-file duplicates still rejected; (7) Config Center can inspect stock files without false duplicate-name errors.

**Build:** ownership classes + marker; managed-path allow-list in the writer; inspector v1 (read `xml_locate`,
classify customer / managed / FS-CC / sample by catalog); catalog `security` field for `eavesdrop`, `intercept`,
`three_way`…; **fix A2** (duplicate names → warning, not error, for non-managed files); `PLATFORM_DATA_DIR` volume in
fs-cp (A9).
**fs-cp item (decision 7):** named volume + PLATFORM_DATA_DIR + persistence/writability startup check + backup-success gate + restore procedure with acceptance test (see guide 8, decision 7).
**Accept:** stock `default.xml` validates (warnings only); inspector lists lab entries with correct classes, flags
779/88xxxx/\*0 as *Call listening*; writer refuses any non-allow-listed path (test); no customer file changed.
**Tests:** parser/validator on the shipped sample; classification fixtures (stock vanilla dialplan, lab-like nested,
flat layout); writer allow-list negative tests; inspector with mocked `xml_locate` output.

## R2 — Generator + managed deployment
**Build:** routing data model tables (§2.6) + migrations; generator (data → XML, deterministic, marker+sha256);
pipeline integration (dry run, drift, backup, version, atomic write, reload, verify per number, audit, rollback);
move `enrs_ivr.xml` and gateway files under the marker (no behaviour change).
**Accept:** same data twice → no write/no reload; preview shows exact diff; drift blocks; failed verify offers
rollback and rollback restores bytes; IVR deploy unchanged (existing tests green).
**Tests:** golden-file tests for generated XML; idempotency; drift; rollback byte-equality; real-DB migration tests;
deployment mutex.

## R3 — Security dial-code management (closes SEC-8 through the product)
**Build:** restricted-codes table with catalog defaults; policy file generator; *Install policy hook* migration
(textual one-line insert per context, diff, typed confirmation, backup, undo); surgical sample comment-out option;
verification (order check in `xml_locate`; optional loopback test); Security page (status, findings, policies,
remediation); audit.
**Accept (lab):** after approval, hook installed with a one-line diff, `default.xml` otherwise byte-identical;
`xml_locate` shows `enrs_policy_block_spy` before the first eavesdrop; dialling 779 from a test phone is rejected and
logged; *Remove hook* restores the original bytes exactly; customer entries never deleted.
**Tests:** textual insert/remove round-trip (byte equality) on several layouts; policy XML golden files; verification
order logic; permission tests (super-admin only); audit rows.

## R4 — Routing administration UI
**Pre-step (decision 3, condition 8):** separate migration plan for number/range assignment tables and tenant scoping — owner approval before any tenant DB/logic change.
**Build:** mockups first (Overview, Inbound table + side panel, Security, Changes) → owner approval; then pages per
guide 4; tenant scoping; "test a number"; ownership badges; staged change sets.
**Accept:** an admin creates an inbound route to an IVR and an outbound route with failover without XML; validation
messages in admin words; tenant admin sees/edits only own rows.
**Tests:** model/unit tests for match builder (pattern ↔ regex), table ordering, scoping; API RBAC tests; e2e
(Playwright) create → deploy → live status on the dev stack with mocked ESL.

## R5 — IVR Designer and ERS/ENS integration
**Build:** IVR bindings shown in Routing (read-only links); ERS/ENS numbers generated into `enrs_emergency.xml`
(replacing hand-written entries after an import step that shows what will replace what).
**Accept:** ERS/ENS numbers work exactly as before (lab call tests); no hand-written entries needed.
**Tests:** generator goldens for ERS/ENS; import diff tests; existing Lua tests unchanged.

## R6 — Validation, rollback, remote mode
**Build:** conflict detection (§2.4) complete with examples; orphan detection; optional mode X (`mod_xml_curl` serving
FS-ENRS contexts only, authenticated, IP-allowlisted); mode R (read-only with "apply manually" export).
**Accept:** shadowing case blocked with clear explanation; separate-server lab test in mode X (or documented skip).
**Tests:** conflict matrix tests; xml_curl endpoint auth/filter tests (never serves customer contexts).

## R7 — Health and audit reporting
**Build:** Integration health checks (guide 5 §5.4) on Overview; audit report page/export; alerts for drift and
"Unsafe" findings.
**Accept:** each health check fails/passes correctly in tests; audit export lists who changed what.

## R8 — Advanced routing (later, separately approved)
Time-of-day/holiday (with M4), feature codes needing per-user data, advanced number normalisation, ring groups.

## Order and dependencies
**Owner decision 8 (2026-11-28): APPROVED (architecture and phase order — not the start of implementation).** (1) Strict sequence R1 → R2 → R3, no skipping or early starts; (2) each phase has its own branch, pull request, scope, implementation checklist, test evidence and lab validation report; (3) before each phase: detailed scope, affected repositories/files, risks, rollback plan and acceptance criteria for explicit owner approval; (4) R1 is foundation-only — no FreeSWITCH dialplan change, no security-policy deployment; (5) R2 preserves existing IVR deployment behaviour and never overwrites customer-owned configuration; (6) R3 delivers and verifies the security policy including the static baseline for remote FreeSWITCH; the spy-code gap is not called closed until live verification succeeds; (7) R4 UI mockups and the separate tenant-migration plan are reviewed before any routing UI or tenant DB change; (8) M3 supervisor listening (FS-CC) may be planned after R3 without disturbing this sequence; (9) the lab spy-code exposure stays until R3 (test-only environment): documented, lab restricted to test calls, owner notified if real customer calls are ever routed through it — no one-off lab edits; (10) no push, merge, deployment, production or lab configuration change without explicit approval.

R1 → R2 → R3 (security first value) → R4 → R5 → R6 → R7; R8 later. M3 supervisor listening (FS-CC) can start after R3,
because blocking the stock codes does not depend on it.
