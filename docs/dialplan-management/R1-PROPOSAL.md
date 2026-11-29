# R1 Implementation Proposal — Dialplan Ownership Foundation (final draft for owner approval)

> Prepared 2026-11-28 from decisions 1–8 (`FS-ENGINEERING/DECISIONS.md`) and the owner's review feedback (2026-11-28,
> two rounds). **R1 is NOT authorised.** Nothing is built, committed, pushed, merged or deployed, and the lab is not
> changed until the owner gives a separate explicit go-ahead on the checklist in §11.

## 0. Owner decisions on this proposal
1. **Agreed in principle:** customer-owned and FreeSWITCH sample **dialplan** files become **view-only**; super-admins
   can still inspect them; FS-ENRS-managed files change only through the approved managed workflow; all other Config
   Center areas (vars, ACL, SIP profiles, event socket, conference, switch, gateways) unchanged.
2. **Base branch:** wait until fs-enrs PR #1 and then PR #2 (depends on #1) are merged in that order; build R1 from the
   resulting clean `main`.
3. **Review feedback incorporated (round 1):** legacy files stay operational without write permission (§10.1);
   inspection reports "incomplete" whenever anything cannot be verified (§10.2); every write path audited and guarded
   with direct tests (§10.3); checksum scope defined and reported honestly (§10.4); Docker tests only on the owner's
   development laptop (§10.5).
4. **Review feedback incorporated (round 2):** one fs-cp restore acceptance row (A8); KF-2 baseline must be the same
   30 tests, never a cover for new failures (A9); T4/T5 mutation checks must prove prohibited writes are refused (A10).

## 1. Goal and boundary
Lay the foundation for later phases **without changing FreeSWITCH**: know who owns every dialplan entry, find unsafe
entries, validate stock files correctly, make customer/sample dialplan files unwritable by every FS-ENRS path, and keep
restorable backups.
**R1 does not:** change any FreeSWITCH file; install the policy hook; deploy a security policy; add markers to legacy
files; add routing tables, DB migrations or tenant changes; change the IVR deployment pipeline; touch FS-CC.

## 2. Repositories and branches
| Repo | Branch | Base |
|---|---|---|
| fs-enrs | `feat/r1-dialplan-foundation` | clean `main` after PR #1 → PR #2 are merged |
| fs-cp | `feat/r1-backup-volume` | `main` (compose, docs, restore test only — **no** sync of fs-enrs/fs-cc code into fs-cp) |
| FS-ENGINEERING | (no branch) | reports, decisions, known issues |

## 3. Tasks
- **T1 Ownership model** — classes `customer | sample | enrs | enrs-legacy | fscc`; marker parse/format and checksum;
  file and entry classification per §10.1. **Classification never grants write permission by itself** (only a verified
  FS-ENRS marker does — and R1 writes no marked files).
- **T2 Security catalog** — `security` tag for `eavesdrop` (call listening), `intercept`, `three_way` (call takeover).
- **T3 Read-only inspector** — whole-dialplan `xml_locate`, ordered entries with owner + safety, first-match evaluator,
  completeness rules per §10.2; super-admin read-only API; read-only dashboard card. No remediation.
- **T4 Validator correction** (decision 5) — duplicate names: note in customer/sample files, error in managed files;
  every other check unchanged.
- **T5 Complete write protection** — guard every dialplan write path listed in §10.3 (Config Center deploy and
  rollback, writer, **IVR Diagnostics "disable legacy extension"**); IVR pipeline keeps writing only its own
  `enrs_ivr.xml`; direct tests per path.
- **T6 Backup safety** (decision 7) — checksum re-read after backup; health split into "Restorable file backups"
  (persistence verified, §10.5) and "Database version history"; failed backup stops a deploy.
- **T7 fs-cp backup volume** (decision 7) — named volume, `PLATFORM_DATA_DIR`, guide, restore test script.
- **T8 Documentation** — guides 2, 6, 7, 8, 10, 11; admin guide; FS-ENGINEERING reports; SEC-8 stays open.

## 4. Dependencies
T1 → T2 → T3; T1 → T4 → T5; T6 and T7 independent; T8 last. No DB migration (inspector is stateless).

## 5. Test strategy
All automated tests run in the dev distro (WSL "Ubuntu", Node 22 = lab) through `FS-ENGINEERING/scripts/test-all.sh`;
results are reported exactly as run. The fs-cp restore test is defined once, in §6 (A8).
| Area | Tests |
|---|---|
| Ownership | marker round-trip; checksum/drift; fixtures: stock vanilla dialplan, lab-like nested layout, flat layout, FS-CC file, unmarked `enrs_ivr.xml` (→ legacy, not writable) |
| Sample catalog | stock entries recognised by full signature; customer entries with similar numbers but safe applications **not** flagged |
| Inspector | sanitised lab-shaped `xml_locate` fixture; order preserved; unsafe by application; each "incomplete" trigger in §10.2 produces `complete=false`; first-match evaluator cases; command allow-list spy (only `xml_locate`); no file writes (spy) |
| API | SUPER_ADMIN 200; ADMIN / SUPERVISOR / OPERATOR 403 |
| Validator | stock `default.xml` → notes only; managed duplicate → error; existing provider/parser/discovery tests unchanged |
| Write protection | each path in §10.3 table called **directly** (API and function level): customer/sample/legacy file refused, audit row written, file byte-identical; managed test file allowed |
| Backups | re-read checksum; failed backup stops deploy; persistence check with mountinfo fixtures |
| Regression | full fs-enrs backend + frontend + build (A9); mutation checks (A10) |

## 6. Acceptance criteria (each must pass, or stay **open** with the reason)
| # | Criterion | Evidence |
|---|---|---|
| A1 | Config Center opens the stock and the lab `default.xml` without false duplicate-name errors; managed duplicates still rejected | Test output + screenshot (lab, read-only view) |
| A2 | Inspector on the lab lists all contexts and entries in order with owner and safety; flags the verified `eavesdrop` (2) and `intercept` (3) entries; flags nothing by number alone; reports `complete=true` **only** when no §10.2 trigger applies | API response (sanitised) + screenshot |
| A3 | Every dialplan write path in §10.3 refuses customer/sample/legacy files, writes an audit row and leaves the file byte-identical | Direct tests per path |
| A4 | `enrs_ivr.xml` and legacy gateway files keep working: IVR deploy and gateway deploy behave exactly as before | Existing tests green + lab IVR call (only if a deploy is approved) |
| A5 | Health shows "Restorable file backups" and "Database version history" separately; "persistent" only when verified | Tests + screenshot |
| A6 | A failed backup stops the deploy before any write | Direct test |
| A7 | No FreeSWITCH file changed during lab validation — byte-identical **for the whole defined scope** (§10.4); any unreadable/missing/unverified file → criterion **open**, never "passed" | Before/after checksum report |
| A8 | **Persistent-volume restore across container recreation and image upgrade**, run on the owner's development laptop (Docker Desktop, or Docker Engine in the dev distro on the same laptop, §10.5). If neither is available: **NOT RUN**, criterion stays **open** | Script output |
| A9 | fs-enrs backend: the KF-2 baseline is the **same 30 failing tests** — their exact names are captured from the clean `main` (after PR #1 → #2) **before** any R1 change and stored in `FS-ENGINEERING/KNOWN_FAILURES.md`; R1 results are compared by name; all others pass; **any new failure fails R1** — new failures are never accepted as baseline. Frontend all pass; build OK | baseline name list + test-all summary + failing-name diff (empty) |
| A10 | Mutation checks: (a) disabling the T5 guard makes the prohibited-write tests **fail** (proving they detect a customer/sample write); (b) disabling the T4 managed-file rule makes the managed-duplicate test fail; (c) reverting T4 to the old rule makes the stock-file test fail | Mutation run log |

## 7. Risks and safeguards
| Risk | Safeguard |
|---|---|
| T5 removes existing super-admin abilities (edit customer dialplan in Config Center; Diagnostics one-click disable) | Owner decision 0.1; read-only views kept; the Diagnostics conflict list stays (information), the disable button explains that customer files are view-only and that R3 brings controlled remediation |
| Inspector load on FreeSWITCH | On demand only, timeout, no polling |
| Misclassification | Application-based rule, default "customer", "incomplete" instead of guessing |
| Lab validation | App code only (pull + `fs-enrs-backend` restart), asked for approval at that time; no FreeSWITCH change |

## 8. Rollback
- fs-enrs: revert the R1 PR on `main` (or redeploy the previous commit on the lab: `git switch` back + backend
  restart). No DB migration, no FreeSWITCH files touched, nothing else to undo.
- fs-cp: revert the compose/doc change; the backup volume is kept (never auto-deleted).
- Evidence after rollback: health and Config Center as before; checksum report unchanged.

## 9. Status of owner decisions
1. View-only change — agreed in principle (0.1); confirm with §11.
2. Base branch — decided (0.2).
3. R1 checklist (§11) — **APPROVED by the owner 2026-11-28.** Start condition: fs-enrs PR #1 then PR #2 merged into
   `main` (neither merged at approval time).

## 10. Clarifications

### 10.1 Ownership without a marker; legacy FS-ENRS files
Default is always **customer (read-only)**.
- File level: marker → owner (checksum verified); `autoload_configs/callcenter.conf.xml` → FS-CC (decision 6);
  stock signature (name **and** content) → sample, name only → "customer (based on sample)"; otherwise customer.
- **Legacy FS-ENRS files** (`dialplan/<target>/enrs_ivr.xml`, and `sip_profiles/external/<name>.xml` whose name matches
  a `sip_gateways` row) are classified **"FS-ENRS legacy (unmarked)"**:
  - they **stay operational**: the IVR pipeline and gateway deployment keep writing them exactly as today (their own
    code paths, unchanged by R1);
  - the classification **does not grant write permission** to anything else (Config Center deploy/rollback,
    Diagnostics, generic writer refuse them like customer files);
  - adding ownership markers to them is a **separate, previewable, reversible migration with explicit approval**
    (planned for R2, not part of R1).
- Entry level (`xml_locate` has no file names): `enrs_*`/`fscc_*` counts as managed only if it matches generated
  output (e.g. `enrs_ivr_<bound number>` from the DB); otherwise "unverified managed name" → customer. Sample needs
  name + condition + applications to match.

### 10.2 Inspector completeness
**Verified on the lab (read-only, 2026-11-28):** `xml_locate dialplan` returns the whole dialplan section after include
expansion — 4 contexts (`default`, `features`, `public`, `skinny-patterns`), 104 extensions, every condition and
action with its application, comments stripped (disabled entries are not live). Both SIP profiles use dialplan type
`XML`; phones use `user_context=default`; profiles use context `public`; `mod_xml_curl` is not loaded. Applications
found: `eavesdrop` ×2, `intercept` ×3.
The inspection reports **`complete=false` (never "secure")** with the reason when any of these apply:
1. ESL unavailable, timeout, or the response cannot be parsed.
2. A SIP profile uses a dialplan type other than `XML` (e.g. `enum`, `LUA`) — those routes are not in `xml_locate`.
3. An XML dialplan binding (`mod_xml_curl` or another module) is active that FS-ENRS does not own — the static view may
   differ from live routing.
4. A context referenced by a SIP profile, a directory `user_context`, or a `transfer`/`execute_extension` target is
   missing from the returned section.
5. A reachable entry runs a script (`lua`, `javascript`, `python`, `perl`, `system`): the script's actions are not
   visible in the dialplan. In mode L FS-ENRS scans readable scripts for `eavesdrop`/`intercept`/`three_way`; any
   script it cannot read → "unverified".
6. Runtime-dependent routing that cannot be evaluated statically (`inline` dialplans, `${…}` variables in a condition
   field or a transfer/execute target).
Partial results are still shown, clearly labelled, but the security inspection is reported as **incomplete**.

### 10.3 Every dialplan write path (code audit of fs-enrs, 2026-11-28)
| # | Path | Writes | R1 treatment | Direct test |
|---|---|---|---|---|
| W1 | Config Center `POST /platform/config/:providerId/deploy` → `DeploymentManager.deploy` → `AtomicWriter` | any discovered dialplan file | Refuse unless FS-ENRS-marked (none in R1) → customer/sample/legacy refused, audited | API + function |
| W2 | Config Center `POST /platform/config/:providerId/rollback/:versionId` → `DeploymentManager.rollback` | same | Same rule; re-reads file from disk | API + function |
| W3 | `AtomicWriter.write` called directly | any path | Refuses dialplan paths not on the managed allow-list (empty for writes to existing customer files) | function |
| W4 | IVR Diagnostics `POST /deployment/diagnostics/disable-legacy-extension` → `diagnosticsService.disableLegacyExtension` | comments out an entry **in a customer file**, no backup/version | **Refused** for customer/sample/legacy files (all files it can target) → 403 with explanation; replaced by R3 controlled remediation | API + function |
| W5 | IVR deploy `POST /deployment/flows/:uuid/deploy` and redeploy-all → `deploymentEngine` | only `enrs_ivr.xml` (+ `ivr_executor.lua` in scripts) | Unchanged (legacy, operational); test asserts it writes no other dialplan path | function |
| W6 | Gateway deploy → `gatewayDeployment.js` | `sip_profiles/external/<name>.xml` | Unchanged (not dialplan); test asserts the path stays inside the gateway naming rule | function |
| W7 | Media/audio copy, TTS cache, recordings (`deploymentController.copyToFreeSwitch`, `mediaLibraryController`, `campaignEngine`, `piperClient`, `mediaDependencyService`, `conferenceManager`) | sound/recording directories | Not dialplan; unchanged; listed for completeness | — |
| W8 | `POST /deployment/diagnostics/reloadxml` | no file (reload only) | Unchanged | — |
No import/export or background job writes dialplan files today (searched: all `writeFile/rename/copyFile/unlink/
appendFile/createWriteStream/chmod/chown/symlink` call sites in `backend/src` and `backend/platform`). R1 adds a test
that fails if a new write call site appears in those folders without being on a reviewed list.

### 10.4 FreeSWITCH checksum verification scope (lab validation)
- **Scope:** the FreeSWITCH config directory and scripts directory as reported by FreeSWITCH itself
  (`global_getvar conf_dir`, `global_getvar script_dir`; on the lab `/opt/freeswitch/etc/freeswitch` — 223 files — and
  `/opt/freeswitch/share/freeswitch/scripts` — 4 files), recursively, all regular files.
- **Symlinks:** recorded with their target; a target inside the scope is hashed as part of the scope; a target outside
  the scope is listed as "outside scope — not verified". (Lab: 0 symlinks today.)
- **Report:** file count, hashes compared, and every **unreadable, missing, new or unverified** file listed by path.
- **Lab fact:** 1 file is root-only (`tls/wss.pem.bak-20261109-061324`, a key backup, mode 600). As `user` it is
  "unreadable — not verified". For a full-scope result the owner runs a **read-only root script** before and after,
  which prints only file paths and SHA-256 hashes (never contents). Without it, A7 stays **open**.
- "Byte-identical" is claimed **only** if every file in scope was read and matched.

### 10.5 Docker tests — only on the owner's development laptop
- Runs **only on the development laptop**: Docker Desktop (installed, 29.7.2; currently not running — the owner starts
  it) or Docker Engine inside the dev distro on the same laptop. **Never on the lab server.**
- Throwaway compose project and volume, minimal stub image; steps: create volume + backups → recreate container →
  change image tag → verify backups intact and restorable → remove the throwaway project (the real volumes are never
  touched).
- If unavailable: **NOT RUN**, A8 stays **open**.
- Unit tests (persistence detection with mountinfo fixtures) run without Docker.

## 11. Final R1 checklist (for approval)

### 11.1 Repository and branch
fs-enrs `feat/r1-dialplan-foundation` from clean `main` (after PR #1 → PR #2); fs-cp `feat/r1-backup-volume` from
`main`. One PR each; not pushed/merged without approval.

### 11.2 Files expected to change
**fs-enrs — new**
- `backend/platform/configuration/ownership/ownership.js`
- `backend/platform/configuration/catalogs/freeswitchSampleCatalog.js`
- `backend/platform/configuration/inspector/DialplanInspector.js`
- `frontend/src/platform/config/DialplanInspectionCard.jsx`
- Tests: `backend/src/__tests__/unit/ownership.test.js`, `sampleCatalog.test.js`, `dialplanInspector.test.js`,
  `dialplanWriteProtection.test.js` (W1–W6), `backupSafety.test.js`, `platformHealthBackups.test.js`,
  `platformConfigInspection.api.test.js`, `writeCallSites.test.js`; fixtures in
  `backend/src/__tests__/fixtures/dialplan/` (copy of the stock sample, sanitised lab-shaped `xml_locate` output)

**fs-enrs — changed**
- `backend/platform/configuration/catalogs/dialplanCatalog.js` (security tags)
- `backend/platform/configuration/providers/DialplanFileProvider.js` (T4)
- `backend/platform/configuration/deploy/DeploymentManager.js`, `AtomicWriter.js` (T5 W1–W3)
- `backend/platform/configuration/deploy/BackupManager.js` (checksum re-read)
- `backend/platform/health/PlatformHealthChecker.js` (two backup checks)
- `backend/src/services/diagnosticsService.js` + `backend/src/controllers/deploymentController.js` (W4 refusal, 403)
- `backend/src/routes/v1/platformConfig.js` (inspection endpoint)
- `backend/src/__tests__/unit/dialplanFileProvider.test.js` (duplicate-name test split)
- `frontend/src/platform/config/ConfigDashboard.jsx`, `ConfigPage.jsx`, `renderers/HierarchicalRenderer.jsx`
  (view-only banner, no Deploy for read-only files), `frontend/src/pages/deployment/DeploymentDashboard.jsx`
  (disable button → explanation), `frontend/src/api/client.js` (inspection call) + their tests
- Docs: `docs/dialplan-management/*`, `docs/24-administrator-guide.md`, `docs/10_CONFIGURATION_GUIDE.md`

**fs-cp — changed/new:** `deploy/docker-compose.yml`, `deploy/BACKUP_GUIDE.md`, `deploy/tests/backup-volume-restore.sh`
(new).
**FS-ENGINEERING:** `PROGRESS.md`, `DAILY_TEST_REPORT.md`, `KNOWN_FAILURES.md`, R1 lab report.

### 11.3 Files explicitly prohibited from changing
- **Any FreeSWITCH file** on the lab or a customer system (config dir, scripts dir, sounds, certificates).
- fs-enrs: `backend/src/services/deploymentEngine.js` (IVR pipeline), `backend/src/services/gatewayDeployment.js`,
  `backend/src/utils/gatewayXmlGenerator.js`, `backend/platform/configuration/parsers/**` (parser/serialiser),
  non-dialplan providers (`VarsProvider`, `AclProvider`, `SofiaProvider`, `SwitchCoreProvider`, `EventSocketProvider`,
  `ConferenceProvider`, `GatewayFileProvider`), `backend/src/db/migrations/**`, `backend/src/middleware/tenantScope.js`,
  `backend/src/middleware/rbac.js`, `Lua-scripts/**`, `docs/freeswitch/default.xml` (sample kept as-is; tests use a copy).
- fs-cc: whole repository.
- fs-cp: embedded application copies `fs-cp/fs-enrs/**`, `fs-cp/fs-cc/**`; any `.env` file.
A diff check before the PR fails if any prohibited path appears.

### 11.4 Test commands
```
wsl -d Ubuntu -- bash /mnt/c/Users/naresh/Documents/FS-ENGINEERING/scripts/test-all.sh enrs-backend enrs-frontend
wsl -d Ubuntu -- bash -lc "cd ~/work/fs-enrs/backend && npx vitest run src/__tests__/unit/<file>.test.js"
wsl -d Ubuntu -- bash -lc "cd ~/work/fs-enrs/frontend && npx vite build --outDir /tmp/enrs-build --emptyOutDir"
bash fs-cp/deploy/tests/backup-volume-restore.sh        # laptop Docker only (§10.5)
```
Mutation checks (A10) are run by temporarily disabling one rule in the private test copy, running the focused tests,
and restoring — documented in the report with the failing test names.

### 11.5 Acceptance criteria
A1–A10 in §6.

### 11.6 Rollback procedure
§8. Lab: `git switch` back to the previous fs-enrs branch as `user` + `sudo -n /usr/local/bin/pm2 restart
fs-enrs-backend`; verify health and the checksum report.

### 11.7 Evidence required for approval of the R1 PR
1. test-all summary (backend, frontend) + failing-test name diff against the KF-2 baseline (must be empty).
2. Mutation run log (A10).
3. Prohibited-path diff check output (11.3).
4. Lab validation report (only if deployment to the lab is approved): inspection response (sanitised), screenshots
   (inspection card, view-only banner, health), before/after checksum report with any unverified files listed (A7).
5. fs-cp restore test output, or NOT RUN with reason (A8).
6. Updated documentation list.
