# 6. Configuration Deployment and Reload Guide

> Status: pipeline steps marked *exists* are in `DeploymentManager` today; the rest is **design**.

## 6.1 Pipeline (one change set → one version)
| # | Step | Detail | Exists? |
|---|---|---|---|
| 1 | Load pending change set | Rows changed in the routing model since the active version | new |
| 2 | Generate | Pure data → XML for each **affected managed file**; deterministic order; ownership marker with sha256 | new |
| 3 | Validate XML | Parses with the existing parser; rules (no duplicate *managed* names, allowed applications, no customer context names in managed files) | partly (parser exists) |
| 4 | Inspect live dialplan | `xml_locate` per context; classify; detect conflicts, shadowing, drift, missing hook | new |
| 5 | Dry run (preview) | Diff per file + conflicts + impact; nothing written. API `POST …/preview` | *exists* (generic) |
| 6 | Drift check | File on disk unchanged since preview (checksum) | *exists* |
| 7 | Backup | Every managed file about to change → `PLATFORM_DATA_DIR/config-backups/` | *exists* |
| 8 | Version snapshot | `config_versions` row (data + generated XML) | *exists* |
| 9 | Atomic write | Temp file + rename; only paths on the managed allow-list | *exists* (allow-list new) |
| 10 | Reload | `reloadxml` (mode L/X); none in mode R | *exists* |
| 11 | Verify | Every managed number/code resolves to its `enrs_*` extension in `xml_locate`; policy order check | *exists* (IVR); generalised new |
| 12 | Audit + status | Result, timings, user, reason; UI status stream | *exists* |
| 13 | Auto-rollback offer | If 10 or 11 fails: restore backups of this version, reload, verify again | *exists* (manual rollback) |

## 6.2 Properties
- **Idempotent**: same data → same bytes → "no change" (nothing written, no reload).
- **Scoped**: the writer refuses any path not on the managed allow-list or without the ownership marker.
- **Serialised**: one deployment at a time per installation (existing deployment mutex pattern in fs-enrs).
- **Safe for calls**: `reloadxml` does not drop or alter calls in progress; new calls use the new routing.
- **Failure reporting**: the failing step, FreeSWITCH's own message (e.g. XML parse error line), and what was rolled
  back.

## 6.3 When DevOps is still needed
Installing/removing the policy hook in mode X/R, file permissions/volumes, ESL network/ACL, enabling `mod_xml_curl`,
FreeSWITCH upgrades, SIP profile/certificate changes, directory (user/password) management.

## 6.4 What R1 changed in the existing pipeline (2026-11-29)
- **Step 1a — Ownership check** (new, deploy *and* rollback): the file on disk is classified before any backup or
  write. A dialplan file without a valid FS-ENRS marker is refused with HTTP 403 `READ_ONLY_CUSTOMER_FILE`; the
  refusal is audited and the file is byte-identical afterwards.
- **Writer guard** (second line): `AtomicWriter` refuses any write in the dialplan directory (configured path, or any
  path with a `dialplan/` segment) unless both the current file and the new content carry a valid FS-ENRS marker.
  This also covers the automatic restore after a failed reload.
- **Backup verification**: each backup is read back and compared (sha256); a mismatch (`BACKUP_VERIFY_FAILED`) stops
  the deployment before any write.
- Non-dialplan providers (vars, ACL, SIP profiles, …) are unchanged. The IVR pipeline (`enrs_ivr.xml`) and gateway
  files are unchanged (owner decision; legacy class).
- IVR Diagnostics no longer comments out entries in customer files ("Disable" removed; the conflict list stays).
