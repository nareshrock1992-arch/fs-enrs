# 2. Dialplan Ownership and Configuration Model

> Status: **design, awaiting approval (2026-11-28)**.

## 2.1 Four kinds of configuration

| Class | Examples | Who changes it | FS-ENRS may |
|---|---|---|---|
| **Customer-owned** | `dialplan/default.xml`, `public.xml`, `features.xml`, `directory/**`, `sip_profiles/*.xml`, their own `default/*.xml` files | Customer admin / DevOps | **Read and report only.** Change only through an approved migration (§2.5) |
| **FreeSWITCH sample** | Stock demo/test extensions (eavesdrop 88xxxx/\*0/779, intercept 886, echo 9196, delay echo 9195, conference demos 3xxx, `00_pizza_demo.xml`, `01_Talking_Clock.xml`, `7350-7352.xml`…) | Customer | Detect, warn, **neutralise by policy** (block) — never delete |
| **FS-ENRS-managed** | `enrs-policy/**`, `dialplan/<ctx>/enrs_*.xml`, context `enrs_outbound`, `ivr_executor.lua`, tenant gateway files (today `sip_profiles/external/<name>.xml` without a marker; proposed `enrs_gw_<name>.xml` with marker, migrated in R2) | FS-ENRS only (UI) | Create, change, delete, roll back |
| **FS-CC-managed** | `autoload_configs/callcenter.conf.xml`, future `dialplan/<ctx>/fscc_*.xml` | FS-CC only | Read, show as "FS-CC", never write |

### Owner decision 6 (2026-11-28): APPROVED — FS-CC owns the queue file (design and documentation only)
1. FS-CC is the **sole owner and writer** of `autoload_configs/callcenter.conf.xml`.
2. FS-ENRS may **read** queue information for destination selection, but never modifies or deploys this file.
3. FS-ENRS-generated routes may send calls to an FS-CC queue without editing any FS-CC configuration.
4. Any future FS-CC-generated dialplan files use clear FS-CC ownership markers (e.g. `fscc_*.xml` + `owner=fs-cc`)
   and are read-only to FS-ENRS.
5. FS-CC rewrites the **whole** queue file (`fs-cc/backend/utils/queueXml.js writeAndReloadXml`); queues added to it
   by hand are lost on the next FS-CC save. The customer guide (guide 9) instructs customers to migrate such queues
   into FS-CC before first use.
6. No FS-CC code or file-marker change now; that requires separate approval.

## 2.2 Ownership marker
Every file FS-ENRS writes starts with:
```xml
<!-- MANAGED BY FS-ENRS. Do not edit: changes are overwritten.
     owner=fs-enrs kind=<policy|inbound|internal|features|outbound|ivr|gateway>
     version=<config_versions.id> generated=<ISO time> sha256=<hash of the body> -->
```
- Only files with this marker (and in an allowed location) are writable by the engine.
- The `sha256` lets FS-ENRS detect **drift** (someone edited the file by hand). Drift blocks deploy until the admin
  chooses "keep my generated version" (overwrite, backed up) or "import" (later feature).
- Extensions inside managed files are named `enrs_<kind>_<id>` so they are recognisable in `xml_locate` output, CDRs
  and logs.

## 2.3 Managed files and contexts (names configurable; defaults below)

| Purpose | File / context | Loaded by |
|---|---|---|
| Security policy (must win) | `dialplan/enrs-policy/default/*.xml`, `dialplan/enrs-policy/public/*.xml` | **Policy hook** (§2.5) near the top of each context |
| Internal routes | `dialplan/default/enrs_internal.xml` | Existing `include default/*.xml` |
| Feature codes | `dialplan/default/enrs_features.xml` | Existing include |
| IVR numbers | `dialplan/default/enrs_ivr.xml` (*exists*) | Existing include |
| ERS / ENS numbers | `dialplan/default/enrs_emergency.xml` (replaces hand-written entries, A6) | Existing include |
| Inbound (DIDs) | `dialplan/public/enrs_inbound.xml` | Existing `include public/*.xml` |
| Outbound | context `enrs_outbound` in `dialplan/enrs_outbound.xml` | Reached only by `transfer <num> XML enrs_outbound` from managed routes |

Layout differences (flat vs nested, custom context names) are **discovered** with the existing
`detectDialplanTarget()` and the inspector, and can be overridden per installation (guide 11).

## 2.4 Conflict detection
Before every deploy (and on the Overview page) the inspector compares managed entries with the **effective** dialplan
from `xml_locate`:

| Check | How | Result |
|---|---|---|
| Same number/code handled twice | For each managed pattern, test it against every non-managed condition regex using the pattern's literal examples (e.g. `5000`, `*72`); and test non-managed patterns' examples against managed regexes | **Conflict** (blocking for policy and feature codes; warning for routes the customer may override on purpose) |
| Shadowing | Earlier customer entry matches a managed number → managed entry unreachable | Blocking with "which entry wins and why" |
| Managed number never reached | After deploy, `xml_locate` lookup for a test number does not resolve to the expected `enrs_*` extension | Deploy marked **failed**, auto-rollback offered |
| Drift | Marker sha256 ≠ file body | Blocking until resolved |
| Orphans | `enrs_*` extensions in the effective dialplan with no matching row in the DB | Warning ("left over") |

Regex overlap is tested by examples, not by proof; the UI shows the exact pattern pairs so an admin can judge.

## 2.5 The one approved change to customer files: the policy hook

**Owner decision 1 (2026-11-28): APPROVED** — four-class ownership model, and a minimal policy hook under these
binding conditions:
1. Installed only through a controlled, documented, reversible migration.
2. The installer first inspects the customer's actual dialplan structure and include order.
3. Never overwrite or reformat the complete `default.xml` / `public.xml` (one-line textual insert only).
4. Show the exact proposed change and the backup location before applying.
5. Add the hook only where required; `public.xml` only with a verified requirement (inspector proves a restricted
   code is reachable from `public`; in stock FreeSWITCH `public` transfers only `1000–1019` to `default`).
6. The hook only references FS-ENRS-managed policy configuration — no routing logic in the hook itself.
7. Validate before and after; confirm the policy executes before unsafe sample codes (order check in `xml_locate`).
8. Rollback, and detection when the customer changes or removes the hook (Integration health + Security status).
9. Same mechanism on the lab and on customer FreeSWITCH, including a separate server: mode L = hook line + managed
   policy files; mode X = the `mod_xml_curl` dialplan binding answers first for restricted codes only and returns
   "not found" for everything else (FreeSWITCH falls back to its static dialplan) — same policy data, same checks.
10. Routine administration stays in the FS-ENRS UI (no CLI / XML).

Because FreeSWITCH evaluates entries in order and the stock `include default/*.xml` sits near the **end** of
`default.xml` (A5), a policy that must beat stock entries needs one line near the top of each context:
```xml
<context name="default">
  <X-PRE-PROCESS cmd="include" data="enrs-policy/default/*.xml"/>   <!-- FS-ENRS policy hook -->
  ...
```
- Added **once per installation** by a migration ("Install policy hook"), shown as a diff, with backup, explicit
  approval (super-admin + typed confirmation), audit entry and one-click removal.
- Inserted **textually** (one line, rest of the file byte-identical) — not by re-serialising the customer file.
- If the customer declines, policies still deploy but are marked **"not effective — hook missing"**, and the Security
  page offers the alternative remediation: surgically commenting out the specific sample entries (also reversible).

## 2.6 Data model (new tables, all versioned through `config_versions`)
`routing_inbound` (did pattern, destination type/target, priority, enabled, time condition later), `routing_outbound`
(pattern, gateway(s), strip/prefix, caller-ID policy, priority, enabled), `routing_internal` (pattern, destination:
user / IVR / queue (FS-CC) / ring group / voicemail later), `feature_codes` (code, function, enabled),
`restricted_codes` (pattern, reason, source: sample/catalog/custom, action: block|allow-with-approval), and
`dialplan_findings` (inspector results with class and status). Tenant id on every row; FreeSWITCH-wide items
(policies) have `tenant_id NULL` and are super-admin only.

## 2.7 What R1 implements (2026-11-29)
- `backend/platform/configuration/ownership/ownership.js`: the five classes (`customer`, `sample`, `enrs`,
  `enrs-legacy`, `fscc`), marker parse/format with sha256 of the body, `classifyFile`, `classifyEntry`.
- Defaults: no marker → **customer**; stock file name with any difference → customer ("based on sample"); unknown
  marker owner → customer; marker with a wrong checksum → drift, not writable; `enrs_*`/`fscc_*` names that FS-ENRS or
  FS-CC did not really generate → customer with the flag `unverified-managed-name`.
- **Write permission comes only from a valid FS-ENRS marker.** R1 writes no marked files, so in R1 every dialplan file
  is view-only in the Config Center (`GET …/dialplan:<x>` returns `ownership` and `readOnly`).
- Sample detection (`catalogs/freeswitchSampleCatalog.js`, data in `freeswitchSampleData.js`) compares entry name,
  conditions (field + expression) and the list of applications. It is a **label only** and never grants writing.

**Known limits, to fix before R2/R3 rely on them** (checkpoint 2026-11-29):
| # | Limit | Needed before |
|---|---|---|
| C1 | Action arguments are not compared (a changed bridge target still reads "sample") | R3 acts on "sample" |
| C2 | Attributes not compared (`continue`, `break`, time-of-day conditions, action vs anti-action) | R3 |
| C3 | Duplicated entries are not counted in the file match | R3 |
| C4 | An exact copy of a stock entry in a custom context reads "sample" | R3 |
| C6 | The marker is not tied to the file path (a copied managed file keeps a valid marker) | R2 writes markers |
| C7 | `kind`, `version`, `generated` are not covered by the checksum | R2 |
