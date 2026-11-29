# 10. Troubleshooting Guide

| Symptom | Likely cause | What to do |
|---|---|---|
| Deploy fails at **Reload** | ESL down, or FreeSWITCH rejected the XML | Overview → Integration health; the deploy log shows FreeSWITCH's message (file/line). Roll back offered automatically |
| Deploy fails at **Verify** ("route not live") | Managed file not included (layout), or an earlier entry wins (shadowing) | Changes → conflicts shows which entry wins; check the include patterns in Integration health |
| Security shows **Policy not effective — hook missing** | Hook not installed or removed by someone | Security → *Install policy hook* (or DevOps adds the one line, guide 2 §2.5) |
| **Drift** detected on a managed file | Someone edited an FS-ENRS file by hand | Keep generated version (overwrites, backed up) — or copy the manual change into the UI first |
| Validation: **duplicate extension name** in a customer file | Old validator rule (audit A2) | Fixed in R1: an information note for customer/sample files (all entries are active); still an error in FS-ENRS-managed files |
| Config Center shows **"View only — customer file"** (no Deploy) | The file has no FS-ENRS ownership marker | Expected (R1): FS-ENRS changes only files it manages. Change customer files with your usual process |
| Deploy/rollback answers **403 READ_ONLY_CUSTOMER_FILE** | Same as above, through the API | Expected; the file was not touched and the refusal is in the audit log |
| IVR Diagnostics has no **Disable** button any more | Removed in R1: it edited customer files without backup | Ask the FreeSWITCH administrator to remove or rename the extension; controlled fix in R3 |
| Dialplan inspection says **Inspection incomplete** | Something that could run a listening/takeover code could not be verified | Read the reasons (guide 7 §7.6); common: ESL down, FreeSWITCH on another host (scripts not readable), mod_xml_curl loaded |
| Health: **Restorable file backups — NOT persistent / unnamed volume** | Backups would be lost when the container is replaced | fs-cp: use the compose file with the named volume `enrs_platform_data` (BACKUP_GUIDE.md) |
| Calls dropped after deploy | Should not happen with `reloadxml`; check that nothing ran `reload mod_sofia`/restart | Audit log shows exactly which commands ran |
| Backups missing after container update | `PLATFORM_DATA_DIR` not on a volume (audit A9) | fs-cp (R1): named volume `enrs_platform_data`; the health page now warns before this happens; versions in the DB are still available |
| Remote FreeSWITCH: changes not visible | Mode X binding not answering or mode R (read-only) | Integration health → xml_curl check; in mode R apply the shown XML via DevOps |

**Emergency manual rollback (no UI):** copy the newest backup of the affected managed file from
`${PLATFORM_DATA_DIR}/config-backups/` back to its path, then `fs_cli -x reloadxml`. Record it in the change log.
