# 8. Backup and Rollback Guide

> Status: backup/version/rollback *exist* in the Config Center framework. R1 (2026-11-29) implemented items 2–5 and 7
> of decision 7 below (see §8.4); scoping to managed files is R2.

## 8.1 What is kept
| Item | Where | Retention (proposed) |
|---|---|---|
| File backup before each deploy | `${PLATFORM_DATA_DIR}/config-backups/<provider>/<time>_<file>` | 90 days or last 50 per file |
| Version (routing data + generated XML + checksum) | DB `config_versions` | Forever (small) |
| Audit entry | DB `config_audit_log` | Per customer policy (default 1 year) |
| Hook / remediation backups | Same as file backups, tagged `migration` | Until the hook is removed + 90 days |

**Required (audit A9):** in Docker, `PLATFORM_DATA_DIR` must point to a persistent volume (fs-cp change). Without it,
file backups vanish when the container is recreated (versions in the DB survive).

### Owner decision 7 (2026-11-28): APPROVED — persistent backup storage in fs-cp (design + R1 scope only)
1. A **named Docker volume** that survives container recreation, image upgrades and normal deployment updates (not
   tied to the container lifecycle).
2. `PLATFORM_DATA_DIR` set to a fixed documented path (`/var/lib/fs-enrs/data`); the app runs non-root with correct
   ownership and permissions on it.
3. Startup check: directory exists **and** is writable **and** is the expected persistent mount — verified from the
   container's mount table (`/proc/self/mountinfo`: the path is its own mount, not the container's writable layer) plus
   a volume sentinel file created at volume initialisation. Writable alone is never reported as "persistent".
4. Before every deployment the backup step must succeed (file written and re-read checksum matches); otherwise the
   deployment stops. (Today `BackupManager` throws on failure and the pipeline aborts — R1 adds a test proving it.)
5. Health page shows **"Database version history"** and **"Restorable file backups"** as two separate items.
6. Documented volume backup and restore, including recovery after accidental volume deletion or corruption (restore
   from the volume backup; if lost, rebuild managed files from DB versions and re-run the hook verification).
7. fs-cp acceptance tests include a **tested restore** across container recreation and image upgrade.
8. Retention unchanged: 90 days or last 50 per file; migration backups kept until the policy hook is removed + 90 days.
9. Remote baseline updates keep their backups on the FreeSWITCH server; FS-ENRS shows the exact location and status.
10. Backups needed for rollback or migration recovery are never deleted automatically (retention skips any backup
    referenced by an active version, an installed hook or an open migration).

## 8.4 What R1 implements (2026-11-29)
- **Backup check**: every backup is read back and its sha256 compared; if it differs the deployment stops before any
  write (`BACKUP_VERIFY_FAILED`).
- **Health**: two items — *Restorable file backups* and *Database version history*.
- **Persistence check** (from `/proc/self/mountinfo`, never from "writable" or the sentinel file):

| Result | When |
|---|---|
| Persistent volume | In a container, the backup directory is its own named volume or bind mount |
| Host directory | Not a container, normal disk file system |
| NOT persistent | Temporary file system (tmpfs, ramfs, overlay…), or in a container on the container's own layer |
| Unnamed Docker volume (warn) | Anonymous volume — not reattached when the container is replaced |
| Unknown (warn) | The mount table cannot be read |

  A container is recognised by `/.dockerenv`, `/run/.containerenv` (Podman), the cgroup, `KUBERNETES_SERVICE_HOST`
  or an overlay root file system (cgroup v2 hosts have no Docker word in the cgroup). The sentinel file
  `.fs-enrs-backup-volume` is written only after the volume was verified and is never used as proof.
- **fs-cp**: named volume `enrs_platform_data` at `/var/lib/fs-enrs/data`, `PLATFORM_DATA_DIR` set, one-shot
  `enrs-data-init` gives it to the `node` user; guide `fs-cp/deploy/BACKUP_GUIDE.md`; restore test
  `fs-cp/deploy/tests/backup-volume-restore.sh` (laptop Docker only).

## 8.2 Rollback
- **To a version** (History → "Roll back to this version"): regenerates/restores the managed files of that version,
  `reloadxml`, verifies, records a *new* version "rollback of vN" (history is never rewritten).
- **Automatic offer** when reload or verification fails during a deploy.
- **Migration undo**: "Remove policy hook" / "Restore sample entry" restore the exact original bytes of the customer
  file from the tagged backup, after checking the file did not change since (drift check).
- **Emergency (no UI)**: DevOps copies the backup file back and runs `fs_cli -x reloadxml`; documented in guide 10.

## 8.3 What rollback does not do
It does not restore customer-owned files that FS-ENRS never changed, FreeSWITCH modules, SIP profiles, or the
FS-CC `callcenter.conf.xml`.
