# 4. Admin UI Configuration Guide (information architecture)

> Status: **design, awaiting approval (2026-11-28)**. Mockups follow existing FS-ENRS patterns (`PageHeader`, `Table`,
> side panels, Config Center diff/deploy modals). Existing pages and business logic stay; IVR Designer is reused.

## 4.1 Navigation
A new top-level group **Routing** (super-admin and admin; see 4.4 for who sees what):

| Page | Purpose | Main control |
|---|---|---|
| **Overview** | Health of routing at a glance: last deploy, pending changes, security status, conflicts, ownership map | Status cards + "needs attention" list |
| **Inbound routes** | Phone numbers (DIDs) → destination | Routing table |
| **Outbound routes** | Dialled pattern → trunk(s) | Routing table with priority + failover |
| **Internal routing** | Extensions / ranges → user, IVR, queue (FS-CC), ring group | Routing table |
| **IVR & menus** | Existing IVR Designer; number bindings shown here as read-only links | Visual flow (exists) |
| **Feature codes** | Product codes (`*72` forward, `*97` voicemail…) on/off | Table with toggles |
| **Security** | Restricted and unsafe codes, findings, remediation | Findings list + policy table |
| **Changes** | Pending changes → validate → preview diff → deploy, live status | Change set panel |
| **History** | Versions, who/when/what, diff between versions, rollback | Timeline |
| Advanced (existing Config Center → Dialplan) | Raw XML tree editor for experts; **super-admin only**; ownership badges + read-only for customer/sample files by default | Existing tree editor |

## 4.2 Page patterns
- **Routing tables** (inbound/outbound/internal): columns *Priority · Match · Destination · Conditions · Status
  (enabled) · Owner*. Drag to reorder priority. Row click opens a **side panel** (not a giant form) with three short
  sections: *Match* (number/pattern with live "test a number" box), *Destination* (type picker → only that type's
  fields), *Options* (caller ID, time condition later). Sensible defaults pre-filled.
- **Match builder**: admins type numbers or simple patterns (`5XXX`, `+9715XXXXXXX`, `911`); the UI converts to regex
  and shows it under "Advanced" only. Validation messages say what is wrong in admin words ("This pattern also matches
  extension 5000 handled by the customer's dialplan — calls will go to the customer's entry first").
- **Ownership badges** on every item from the inspector: `FS-ENRS` (blue), `Customer` (grey), `FS-CC` (violet),
  `FreeSWITCH sample` (amber), `Unsafe` (red), `Conflict` (red outline). Customer/sample rows are visible (so admins
  understand routing) but not editable here.
- **Changes are staged.** Edits create a pending change set; nothing reaches FreeSWITCH until **Deploy**. The Changes
  page shows validation (blocking errors / warnings), the XML diff per managed file, conflicts and the impact ("3
  numbers change destination").
- **Deploy status** streams the existing pipeline steps (backup → write → reload → verify) with plain results; failure
  shows the step, the reason and "Roll back".
- **History**: each version with author, time, summary, diff; "Roll back to this version" uses the existing rollback.

## 4.3 Security page
- Status banner: *Secure* / *Attention: 2 call-listening codes are open* (red) / *Policy not effective: hook missing*.
- **Findings list** (from the inspector): code, what it does, where it is (file, line, owner), risk, recommended action.
  Classes: spy/listen, intercept/pickup-any, demo/test, open outbound (e.g. dial-anything), conflict.
- **Policies table** (restricted codes): pattern, reason, action (*Block* default; *Allow* requires typed reason and is
  audited). Defaults pre-loaded from the catalog: `779`, `88XXXX`, `*0…`, plus other high-risk stock codes.
- **Controlled remediation** buttons, each with diff, backup and undo: "Block with FS-ENRS policy (recommended)",
  "Install policy hook" (one-time migration), "Comment out sample entry" (surgical, customer file — explicit approval).
- A line that explains *Supervisors listen through FS-CC Live Operations (logged), not with dial codes.*

## 4.4 Who sees what

**Owner decision 3 (2026-11-28): APPROVED** — super-admins manage platform-wide configuration and assign phone
numbers and extension ranges; tenant admins manage routing only within their assigned resources. Conditions:
1. Tenant isolation enforced in **backend APIs and database queries** (every query bound to the caller's tenant via
   `tenantScope`), not only in the UI.
2. A tenant admin can never access, modify, deploy or roll back another tenant's routing configuration (deploy and
   rollback operate only on the caller's own rows; tests prove cross-tenant attempts get 403/404).
3. Explicit ownership/assignment records for phone numbers and extension ranges (`number_assignments`,
   `extension_range_assignments` — who, which tenant, since when).
4. Overlapping assignments and routing conflicts are rejected before deployment.
5. Super-admin reassignment is audited and warns about existing routes and active usage (live calls/registrations on
   those numbers).
6. Shared outbound routes and security policies stay platform-controlled.
7. Single-tenant installations keep today's simple experience (everything auto-assigned to the one tenant; no
   assignment screens unless a second tenant exists).
8. **No tenant-related database or business-logic changes in the current release** without a separate migration plan
   and owner approval (planned as its own step in R4).

| Role | Routing pages | Security | Advanced XML |
|---|---|---|---|
| SUPER_ADMIN | All, all tenants, edit + deploy | Full | Yes |
| ADMIN (tenant) | Own tenant's inbound/internal/IVR/feature rows; edit, deploy **own** managed rows (deploy runs the shared pipeline) | Read-only status | No |
| SUPERVISOR / OPERATOR | Read-only Overview | No | No |
FreeSWITCH-wide items (policies, hook, outbound context) are super-admin only.

## 4.5 Mockups to produce before build (per TASTE: mockup before major UI)
Overview, Inbound routes table + side panel, Security page, Changes/deploy panel. Approval of these mockups is part of
roadmap phase R4.
