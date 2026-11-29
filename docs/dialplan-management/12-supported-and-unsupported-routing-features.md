# 12. Supported and Unsupported Routing Features

Legend: **Now** = works today · **R#** = roadmap phase (see IMPLEMENTATION-PLAN) · **No** = not planned / DevOps only.

| Feature | Status | Notes |
|---|---|---|
| IVR flows bound to numbers | **Now** | IVR Designer → Deployment (`enrs_ivr.xml`) |
| SIP trunks (gateways) per tenant | **Now** | Telephony Gateways; status on Phone Registrations |
| Phone / trunk registration status | **Now** (PR #1) | Read-only |
| Raw dialplan XML editing | **Now**, super-admin | Config Center; blocked on stock files by audit A2 until R1 |
| Spy/demo code detection and blocking | R3 | Policy + hook |
| Inbound routes (DID → destination) | R4 | |
| Outbound routes with priority and failover trunk | R4 | |
| Internal routing (ranges → user/IVR/queue) | R4 | Queue = FS-CC queue name |
| ERS/ENS numbers generated (replace hand-written) | R5 | `enrs_emergency.xml` |
| Feature codes (forward, DND) | R8 | Needs per-user data (directory) — design separately |
| Time-of-day / holiday routing | R8 | Shared with M4 business hours |
| Remote FreeSWITCH configuration (`mod_xml_curl`) | R6 (optional) | Mode X |
| Caller-ID manipulation, number normalisation | R4 (basic), R8 (advanced) | |
| Least-cost routing, number portability lookup | No | Out of scope |
| SIP profile, directory (users/passwords), certificates, modules | **No** (DevOps) | Customer-owned |
| Editing customer `default.xml`/`public.xml` content | **No** | Only the one-line hook and surgical sample comment-out, both approved migrations |
| Dial codes for supervisor listening | **No** (by design) | FS-CC M3 with permissions + audit |
