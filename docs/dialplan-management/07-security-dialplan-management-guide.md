# 7. Security Dialplan Management Guide

> Status: **design, awaiting approval (2026-11-28)**. Current lab state: spy codes **open** (audit A1).

## 7.0 Owner decision 2 (2026-11-28): APPROVED — block by FS-ENRS policy, customer entries untouched
Binding safeguards (they override anything below that disagrees):
1. Block **only verified** call-listening / intercept / takeover entries (application proven by the inspector:
   `eavesdrop`, `intercept`, `three_way` …). A number that merely *looks* like a stock code is never blocked. The
   known stock numbers (779, 88XXXX, \*0…, 886) are **detection hints only**.
2. The inspector separates real unsafe applications from legitimate customer routing that uses similar patterns
   (decision is by application, not by number).
3. The policy must not touch normal inbound, outbound, internal, emergency or IVR calls: each policy pattern is derived
   from the unsafe entry's own condition and tested against every other route's numbers; any overlap narrows the
   pattern or is flagged for review — never blocked blindly.
4. Exceptions: super-admin only, typed reason, **expiry date** (default 7 days, max 30), fully audited; the UI warns
   "This re-enables the original privileged dialplan entry for everyone who can dial it".
5. No raw dial codes or privileged monitoring exposed to ordinary agents (agent UI never shows them; M3 listening only
   via FS-CC with permissions + audit).
6. Security page shows each detected entry, its ownership, policy status, **last verification time/result** and any
   exceptions.
7. **"Secure" only when** the policy is confirmed active in the live dialplan **and** its precedence is verified.
8. Verification is **call-free by default** (live `xml_locate` + first-match evaluation in FS-ENRS). The optional live
   self-test runs only with 0 active calls, on a `loopback` leg that hangs up within seconds and can never reach a
   listening step (policy-or-hangup guard); it is never connected to a real customer or agent.
9. If the policy cannot be installed or verified: red **"Not protected"** warning with the reason; never a claim of
   protection.
10. Removing/disabling the policy: explicit confirmation (typed), warning that the original customer dialplan
    behaviour (including listening codes) becomes active again; audited.

## 7.1 What is checked
The inspector reads the effective dialplan (`xml_locate`, local or remote) and flags:

| Class | Detected by | Example (stock FreeSWITCH) | Default action |
|---|---|---|---|
| **Call listening (spy)** | application `eavesdrop` (any data), `three_way` | `779` eavesdrop all; `88XXXX` / `*0…` eavesdrop by extension | **Block** |
| **Call takeover** | `intercept`, `intercept` with `last_dial*` | `886` intercept last call | Block |
| **Demo / test** | Known stock names and files (catalog of FreeSWITCH vanilla entries) | echo `9196`, delay echo `9195`, conference demos, `00_pizza_demo.xml`, `01_Talking_Clock.xml` | Warn; block optional |
| **Open outbound** | Pattern that forwards anything (`^(\d+)$` → `bridge sofia/gateway/...`) without restriction | — | Warn |
| **Conflict** | Same number handled by FS-ENRS and another owner (guide 2 §2.4) | — | Block deploy of the managed entry |

The catalog gains a `security` field per application (`eavesdrop`, `intercept`, `three_way`, `bind_meta_app`,
`execute_extension`…). Unknown applications stay warnings (audit A3 fixed).

## 7.2 Remediation options (always: preview diff → backup → apply → verify → audit → undo)
| Option | What changes | Customer file touched? | Use when |
|---|---|---|---|
| **A. Block by policy (recommended)** | FS-ENRS policy file `enrs-policy/default/10_restricted.xml` answers restricted codes with a reject (`respond 403` / hang up `CALL_REJECTED`) and logs `ENRS_POLICY_BLOCK` | No (needs the one-time hook) | Default |
| **B. Install policy hook** (one time) | One `X-PRE-PROCESS include` line at the top of `default` (and `public`) | Yes — one line, textual insert, approved migration | Once per installation, if missing |
| **C. Comment out sample entry** | The specific extension wrapped in `<!-- FS-ENRS-REMEDIATION id=… -->` markers, everything else byte-identical | Yes — surgical | Customer refuses the hook |

Never: deleting customer entries, re-serialising a customer file, silently changing anything.

### Example policy file (generated)
```xml
<!-- MANAGED BY FS-ENRS ... kind=policy ... -->
<include>
  <extension name="enrs_policy_block_spy">
    <condition field="destination_number" expression="^(779|88\d{4}|\*0.*)$">
      <action application="log" data="WARNING ENRS_POLICY_BLOCK ${caller_id_number} dialled ${destination_number}"/>
      <action application="respond" data="403 Forbidden"/>
    </condition>
  </extension>
</include>
```
(Exact patterns come from the restricted-codes table; reject cause and logging are configurable.)

## 7.3 Verification
After any remediation FS-ENRS checks, through ESL:
1. `xml_locate dialplan context name default` contains `enrs_policy_block_spy` **before** the first `eavesdrop` entry
   (order proves it wins), or the sample entry is commented out.
2. Optional live test (super-admin button): originate a loopback call to `779` from a test channel and confirm it is
   rejected — no real phone, no customer call involved.
Status on the Security page turns *Secure* only when verification passes.

## 7.4 Privileged listening (supervisors)
Listening, whispering and barging are **FS-CC features (M3)**: role check, live-call check, ESL `eavesdrop` originated
to the supervisor's own phone, every start/mode/stop written to an audit table. No dial code is ever exposed to agents.
Blocking the stock codes does not affect this, because FS-CC uses ESL, not the dialplan.

## 7.5 Audit
Every finding change, policy change, hook install/removal and remediation writes the existing platform audit
(`config_audit_log`) with user, time, reason, diff and verification result.

## 7.6 R1: read-only inspection (implemented 2026-11-29)
Platform → Configuration → **Dialplan inspection** → *Inspect now* (platform administrators only). API
`GET /api/v1/platform/config/dialplan/inspection` (no cache). It sends only read commands (`xml_locate dialplan`,
`xml_locate directory`, `sofia xmlstatus [profile <name>]`, `module_exists <binding module>`,
`xml_locate configuration configuration name lua.conf`) and reads scripts used by reachable entries. Nothing is
written; directory secrets are never returned.

It reports **complete** only when everything that could run a listening/takeover application was verified. Otherwise
it says *Inspection incomplete* with the reasons:

| Reason code | Meaning |
|---|---|
| `esl_unavailable`, `no_dialplan` | FreeSWITCH could not be asked, answered with an error, or returned no contexts |
| `profiles_unavailable`, `no_profiles`, `directory_unavailable`, `no_entry_contexts` | Entry points (SIP profiles, phone `user_context`) unknown |
| `non_xml_dialplan` | A SIP profile also routes with a non-XML dialplan |
| `xml_binding_active`, `modules_unavailable` | `mod_xml_curl`/`ldap`/`scgi`/`radius` or a mod_lua dialplan handler serves routing (or could not be checked) |
| `context_missing`, `dynamic_context` | A used context is missing, or a transfer picks the context during the call |
| `script_unverified` | A script could not be read, is chosen during the call, is a `system` command, or is missing on this host while FreeSWITCH runs elsewhere |
| `parse_failed`, `generated_names_unavailable` | A context could not be parsed; FS-ENRS could not list its own generated entries |

Findings: `unsafe` (reachable), `unsafe-script`, `indirect` (an entry transfers/loopback-bridges to an unsafe one),
`unverified` (a script or a route that is known only during the call), `unreachable`, `info`.

**Still not verified by R1 (documented limits):** entry points other than SIP profiles and phones (ESL `originate`,
Verto, Skinny, conference/callcenter) — "unreachable" means only "not reached from SIP phones or trunks";
`transfer_after_bridge`/`park_after_bridge`, `api`/`bgapi` actions and inline `lua ~…`; scripts that load other
scripts (`require`, `dofile`) or call `uuid_bridge`/`uuid_transfer`; mod_perl/mod_python bindings. R3 policy blocks
the unsafe codes regardless of these limits.
