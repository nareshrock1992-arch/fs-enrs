# 9. Customer Deployment Guide (DevOps)

> Status: **design**. Lab values are examples only — every customer installation is discovered or configured.

## 9.1 Before installing
| Question | Why |
|---|---|
| Where is FreeSWITCH (same host / other host)? | Chooses mode L, X or R (guide 5) |
| FreeSWITCH version (≥ 1.10 supported) | XML features, `xml_locate` |
| Config directory and dialplan layout (nested `default/*.xml` include or flat) | Discovered, but confirm |
| Context names used by phones and trunks (often `default`, `public`) | Hook + managed files per context |
| May FS-ENRS add the policy hook line to `default.xml` / `public.xml`? | Security policy effectiveness |
| ESL reachable from FS-ENRS (host, port, password, ACL) | Status, reload, verify |
| Persistent volume for `PLATFORM_DATA_DIR` | Backups survive container recreation |
| Does `autoload_configs/callcenter.conf.xml` already contain queues added by hand? | FS-CC owns and **rewrites the whole file**; hand-added queues are lost on the first FS-CC save. **Migrate them into FS-CC (Queues page) before first use** (decision 6) |

## 9.2 Install steps (fs-cp provides the containers; FS-ENRS the configuration)
1. fs-cp: set `FS_*` paths, `ESL_*`, `FS_CONFIG_MODE`, mount the config tree (mode L) and `PLATFORM_DATA_DIR` volume.
2. Start; open FS-ENRS as super-admin → Routing → **Overview → Integration health**; fix any failed check.
3. Routing → **Security** → review findings → *Install policy hook* (shows the one-line diff; approve) → *Block with
   FS-ENRS policy*. Verify status *Secure*.
4. Import or create routes (Inbound/Outbound/Internal), deploy, verify *Live*.
5. Record in the customer handover: mode, hook installed (yes/no), backup location, rollback procedure.

## 9.3 Upgrades
FS-ENRS upgrades regenerate managed files only if their generator version changed (shown as a pending change set
"Generator update" — reviewed and deployed like any change). Customer files are never touched by an upgrade.

## 9.4 Uninstall
Routing → Overview → *Remove FS-ENRS routing* (super-admin): removes managed files and the hook (restoring original
bytes), reloads, verifies. Customer configuration is left exactly as before installation.
