# 5. FreeSWITCH Integration Guide

> Status: mode L *exists* (IVR, gateways, Config Center); modes X and R are **design, awaiting approval**.

## 5.1 Supported deployment modes

| Mode | FreeSWITCH is… | How FS-ENRS reads status | How FS-ENRS changes routing | Status |
|---|---|---|---|---|
| **L — Local files** | On the same Linux server, or its config directory is shared (bind mount / NFS) | ESL | Writes its managed files into the mounted config tree, `reloadxml` | *exists* |
| **X — XML over HTTP (`mod_xml_curl`)** | On a separate server | ESL | FreeSWITCH asks FS-ENRS for the **FS-ENRS contexts only** (`enrs_outbound`, policy and route fragments are served as a dialplan section filtered by context); no files written on the FreeSWITCH host | Proposed, optional |
| **R — Read-only** | Anywhere reachable by ESL | ESL | None — FS-ENRS shows inspector findings, generated XML for DevOps to apply, and verifies after they apply it | Proposed (fallback) |

`mod_xml_curl` is **not required**: mode L covers same-host and shared-storage installs (today's fs-cp default), mode R
covers locked-down customers. Mode X is offered for separate servers where the customer allows a module and an HTTPS
call from FreeSWITCH to FS-ENRS. Hooks (§2.5) are still one-line file changes in mode X, applied once by DevOps.

## 5.1a Owner decision 4 (2026-11-28): APPROVED — mode X for separate servers + local static security baseline, no agent
Conditions:
1. The **static baseline** (policy hook + baseline policy file on the FreeSWITCH host) independently blocks every
   currently verified unsafe listening/takeover entry, even when FS-ENRS is unavailable.
2. Installed through the approved, reversible policy-hook migration (decision 1).
3. Remote configuration uses **authenticated HTTPS** (client certificate or signed requests, IP allow-list); secrets
   in the platform's secret store, never in files or logs.
4. For anything FS-ENRS does not own, `mod_xml_curl` answers "not found" so FreeSWITCH uses its normal customer
   dialplan.
5. If FS-ENRS is unreachable: clear "Dynamic routing unavailable" status; never "Secure" when the baseline is
   missing, invalid or outdated.
6. Security page shows **dynamic policy status** and **static baseline status** separately.
7. Baseline updates follow the same preview → validation → backup → apply → verify → rollback process. Without an
   agent FS-ENRS cannot write remote files: it produces the update package (diff, file, checksum, previous version for
   rollback); DevOps applies it with one documented fs-cp command that backs up the old file on the FreeSWITCH host;
   FS-ENRS then verifies over ESL (marker checksum + precedence in `xml_locate`).
8. **Baseline drift** detection: the baseline file carries the ownership marker + checksum; any difference from the
   approved policy → warning on Security and Overview.
9. Never automatic overwrites of customer configuration; never silent baseline updates.
10. Failure scenarios, recovery and customer responsibilities: table 5.6.

## 5.2 Connection details (per installation)
| Setting | Mode | Notes |
|---|---|---|
| `ESL_HOST`, `ESL_PORT`, `ESL_PASSWORD` | all | Existing. ESL must be reachable from FS-ENRS; restrict with FreeSWITCH ACL + firewall |
| `FS_CONF_DIR`, `FS_DIALPLAN_DIR` (+ existing `FS_*`) | L | Existing. Discovered layout overrides in DB (§11) |
| `FS_CONFIG_MODE` = `local` \| `xml_curl` \| `readonly` | all | New |
| `ENRS_XMLCURL_URL`, client certificate / shared secret | X | New. FreeSWITCH → FS-ENRS over HTTPS, IP-allowlisted |
| `PLATFORM_DATA_DIR` | L | Existing; **must be a persistent volume** in Docker (A9) |

## 5.3 Permissions (mode L)
- FS-ENRS runs as a user in the FreeSWITCH group (fs-cp `FS_GID`); it needs **write** only on: `dialplan/enrs-policy/`,
  `dialplan/<ctx>/enrs_*.xml` targets, `dialplan/enrs_outbound.xml`, `scripts/ivr_executor.lua`,
  gateway files in `sip_profiles/external/` (today `<name>.xml`; proposed `enrs_gw_<name>.xml`); **read** on the rest
  of the config tree.
- Recommended: managed files in their own directories with group-write; customer files stay root-owned/read-only for
  the FS-ENRS user. (The lab currently grants group write on `default.xml` — not required by this design.)

## 5.4 Validation checks ("Integration health", shown on Routing → Overview)
1. ESL connected; FreeSWITCH version.
2. Mode-specific: config dir readable; managed dirs writable (L) / xml_curl binding answers (X).
3. Layout discovered: contexts `default` and `public` exist; include patterns found; **policy hook present per context**.
4. `reloadxml` permitted; last reload result.
5. Effective dialplan reachable (`xml_locate`).
6. Clock skew < 5 s (for audit times).
Each check: pass / fail, plain message, link to the guide section.

## 5.5 Reload behaviour
Routine changes use `reloadxml` only — **calls in progress are not affected** (the XML dialplan is read when a new call
is routed). Never used in routine paths: `reload mod_sofia`, `sofia profile restart`, FreeSWITCH restart. Gateway
changes keep using `sofia profile <p> rescan` (adds/changes gateways without dropping calls).

## 5.6 Failure scenarios (mode X with static baseline)
| Scenario | What still works | What the admin sees | Recovery | Responsibility |
|---|---|---|---|---|
| FS-ENRS down / network to FS-ENRS lost | Customer dialplan; static baseline still blocks verified unsafe codes | "Dynamic routing unavailable" (red); FS-ENRS-managed routes (IVR/emergency/inbound) not served — calls to them fall to the customer dialplan | Restore FS-ENRS/network; status returns to green after a successful lookup | Platform operator (FS-ENRS), customer network |
| xml_curl slow (timeout) | Same as above for affected calls | Latency/timeout counter on Overview | Check FS-ENRS load / network; timeout configurable (default 2 s) | Platform operator |
| Baseline missing or removed | Dynamic policy only while FS-ENRS is reachable | "Not protected when FS-ENRS is down — baseline missing" | Re-run the baseline install command (DevOps) | Customer DevOps |
| Baseline outdated (new unsafe entry found) | Old baseline blocks previously verified codes; dynamic policy blocks the new one | "Baseline out of date" + update package | DevOps applies package; FS-ENRS verifies | Customer DevOps |
| Baseline edited by hand (drift) | Unknown | "Baseline drift" warning, protection not claimed | Re-apply approved baseline package | Customer DevOps |
| Credentials expired / rejected | Customer dialplan + baseline | "Remote configuration rejected (auth)" | Rotate credentials in FS-ENRS + FreeSWITCH xml_curl config | Customer DevOps + platform operator |
| `mod_xml_curl` not loaded | Customer dialplan + baseline | Integration health: xml_curl check failed | Load module / config per guide 9 | Customer DevOps |
