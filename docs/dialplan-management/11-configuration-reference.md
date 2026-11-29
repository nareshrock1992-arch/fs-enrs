# 11. Configuration Reference

## 11.1 Environment variables
| Variable | Exists? | Meaning |
|---|---|---|
| `ESL_HOST`, `ESL_PORT`, `ESL_PASSWORD` | yes | Event socket of FreeSWITCH. R1: when `ESL_HOST` is not a loopback address, the inspector treats a script missing on this host as **unverified** (FreeSWITCH runs elsewhere) |
| `FS_CONF_DIR`, `FS_DIALPLAN_DIR`, `FS_SCRIPT_DIR`, `FS_SOUND_DIR`, `FS_SIP_PROFILE_DIR`, `FS_DIRECTORY_DIR`, `FS_RECORDINGS_DIR`, `FS_LOG_DIR`, `FS_DB_DIR`, `FS_STORAGE_DIR`, `FS_BASE_DIR`, `FS_GID` | yes | Paths (via `freeSwitchPathService`; never read directly) |
| `FS_SIP_DOMAIN`, `FS_DEFAULT_GATEWAY` | yes | Defaults for generated routes |
| `PLATFORM_DATA_DIR` | yes | Backups (`<dir>/config-backups`). fs-cp (R1): `/var/lib/fs-enrs/data` on the named volume `enrs_platform_data`; default `<cwd>/data` |
| `FS_CONFIG_MODE` (`local`\|`xml_curl`\|`readonly`) | **new** | Integration mode (guide 5) |
| `ENRS_XMLCURL_URL`, `ENRS_XMLCURL_SECRET` / client cert | **new** | Mode X only |

## 11.2 Installation settings (DB, super-admin, Routing → Overview → Settings) — new
| Setting | Default | Notes |
|---|---|---|
| Phone context(s) | discovered (`default`) | Where internal routes/policies go |
| Trunk context(s) | discovered (`public`) | Where inbound routes go |
| Managed directory names | `enrs-policy/<ctx>/`, `<ctx>/enrs_*.xml` | Change only before first deploy |
| Policy reject response | `respond 403` | Or `hangup CALL_REJECTED` |
| Backup retention | 90 days / 50 per file | |
| Live security test allowed | off | Enables the loopback test button |

## 11.3 Managed extension naming
`enrs_<kind>_<id>` — kinds: `policy`, `inbound`, `internal`, `feature`, `outbound`, `ivr` (exists), `emergency`.

## 11.4 Ownership marker fields
`owner`, `kind`, `version`, `generated`, `sha256` (guide 2 §2.2). R1 parses markers; it writes none.

## 11.5 R1 API (2026-11-29)
| Endpoint | Who | What |
|---|---|---|
| `GET /api/v1/platform/config/dialplan/inspection` | platform administrator | Read-only inspection (guide 7 §7.6) |
| `GET /api/v1/platform/config/dialplan:<x>` | platform administrator | Adds `ownership {owner, reason, drift}` and `readOnly` |
| `POST …/dialplan:<x>/deploy`, `…/rollback/<id>`, `/deployment/diagnostics/disable-legacy-extension` | platform administrator | 403 `READ_ONLY_CUSTOMER_FILE` for files FS-ENRS does not manage |
| `GET /api/v1/platform/config/status` | platform administrator | Health items `file_backups` and `db_version_history` |
