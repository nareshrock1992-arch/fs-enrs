# 03 — API Reference

## Base URL

| Environment | URL |
|---|---|
| Development | `http://localhost:4100/api/v1` |
| Production | `https://<host>/api/v1` |

## Authentication

All UI endpoints require:
```
Authorization: Bearer <access_token>
```

Internal endpoints (Lua only) require:
```
X-Internal-Key: <INTERNAL_API_KEY from .env>
```

---

## Rate Limits

| Surface | Limit |
|---|---|
| All `/api/*` | 300 req/min (global) |
| `POST /api/v1/auth/login` | 10 req/15min |
| `/api/v1/internal/*` | 500 req/min (separate bucket) |

---

## Role Hierarchy

`ADMIN` > `SUPERVISOR` > `OPERATOR` > `VIEWER`

| Guard | Roles allowed |
|---|---|
| `adminOnly` | ADMIN |
| `adminOrSuper` | ADMIN, SUPERVISOR |
| `adminOrOp` | ADMIN, OPERATOR |
| `canTriggerEns` | ADMIN, SUPERVISOR, OPERATOR |
| `canManageIncidents` | ADMIN, SUPERVISOR |
| `anyRole` | All roles |

---

# Authentication (`/api/v1/auth`)

---

### `POST /api/v1/auth/login`
**Purpose:** Authenticate user, issue JWT access token and refresh cookie.  
**Auth:** None  
**Rate limit:** 10/15min

**Request body:**
```json
{ "email": "admin@enrs.local", "password": "Admin@12345" }
```

**Response 200:**
```json
{ "token": "<access_jwt>", "user": { "id": 1, "email": "...", "role": "ADMIN", "tenantId": "..." } }
```

Sets `HttpOnly` refresh token cookie (`enrs_refresh`).

**Response 401:** `{ "error": "Invalid credentials" }`

---

### `POST /api/v1/auth/refresh`
**Purpose:** Renew access token using refresh cookie.  
**Auth:** Refresh cookie  

**Response 200:** `{ "token": "<new_access_jwt>" }`

---

### `POST /api/v1/auth/logout`
**Purpose:** Invalidate refresh token, clear cookie.  
**Auth:** Bearer  

**Response 200:** `{ "message": "Logged out" }`

---

### `GET /api/v1/auth/me`
**Purpose:** Return current user profile.  
**Auth:** Bearer  

**Response 200:**
```json
{ "id": 1, "email": "admin@enrs.local", "role": "ADMIN", "first_name": "Admin", "last_name": "User" }
```

---

### `POST /api/v1/auth/change-password`
**Purpose:** Change current user's password.  
**Auth:** Bearer  

**Request body:**
```json
{ "currentPassword": "old", "newPassword": "New@Pass1" }
```

**Response 200:** `{ "message": "Password changed" }`

---

### `GET /api/v1/auth/sessions`
**Purpose:** The caller's own sign-in sessions (0d PR 2). Any role.  
**Auth:** Bearer  
**Query:** `status=live|recent` (default `live`; `recent` = live plus ended in the last 7 days), `limit` (1–200, default 50), `offset` (≥ 0). Other filters are ignored.

**Response 200:** `{ "items": [Session], "total": 3 }` — same item shape as `GET /api/v1/security/sessions`.

---

### `POST /api/v1/auth/sessions/:sid/end`
**Purpose:** Sign out one of the caller's **other** sessions (another device). That device gets 401 `session_revoked` with reason `signed_out`; its live socket gets `client:revoked { reason: "signed_out" }`. Audited `SESSION_ENDED` (`by: "self"`).  
**Auth:** Bearer · limit 60 per 5 min per user

**Response 200:** `{ "ended": 1 }` · **400** malformed sid, or `{ "code": "use_sign_out" }` for the session making the request (use `POST /auth/logout`) · **404** not one of the caller's sessions · **409** `{ "code": "already_ended" }`

---

### `POST /api/v1/auth/sessions/end-others`
**Purpose:** Sign out all of the caller's other devices: every live session except the one making the request (reason `signed_out_other_devices`; those devices are told `signed_out`, sockets after the commit). One `SESSIONS_ENDED_ALL` audit row (`by: "self"`, count) when anything ended.  
**Auth:** Bearer · limit 60 per 5 min per user

**Response 200:** `{ "ended": 2 }` (0 when no other session was live)

---

# Security — Active sessions (`/api/v1/security`)

0d PR 2. `requireAuth` + `superAdminOrAdmin`; other roles get 403. **SUPER_ADMIN:** every tenant and Super Admin sessions; `?tenant_id=` limits reads and actions to that tenant (another tenant's session is then 404). **ADMIN:** only sessions of its own tenant's users, never a Super Admin's; any other session or user is **404** (never 403); a `tenant_id` it sends is ignored. Never returned: refresh hashes, the rotation salt, the user agent, tokens.

**Session item:**
```json
{ "sid": "uuid", "sidShort": "1a2b3c4d", "current": false,
  "user": { "id": 7, "email": "op@example.com", "fullName": "Op One", "role": "OPERATOR" },
  "tenant": { "id": 2, "name": "Acme" },
  "ip": "10.0.0.5", "browser": "Chrome", "os": "Windows", "device": "desktop",
  "createdAt": "ISO", "lastActiveAt": "ISO", "expiresAt": "ISO",
  "status": "live", "endKind": null, "endReason": null, "endedAt": null, "endedBy": null }
```
`tenant` is `null` for Super Admin sessions. `status`: `live` (not ended, before its maximum, within the idle limit or kept by the live-emergency exception) or `ended`. `endKind`: `signed_out` | `ended` (by an administrator) | `revoked` | `expired` | `idle` | `reuse`; a session past its maximum or idle limit that the 10-minute job has not marked yet shows `expired` / `max_lifetime` (or `idle` / `idle_timeout`) and counts as ended: the single end routes answer 409, the bulk routes do not count it. `endedBy`: `{ id, fullName }`; a tenant user (incl. ADMIN) sees a Super Admin or another tenant's user as `{ "id": null, "fullName": "Platform administrator" }`. Order: live first, then last activity (newest first).

---

### `GET /api/v1/security/sessions`
**Query:** `status=live|recent` (default `live`), `tenant_id` (Super Admin only), `user_id`, `q` (e-mail or full name, ≤ 120 chars, matched literally), `limit` (1–200, default 50), `offset`. Malformed values → 400.

**Response 200:** `{ "items": [Session], "total": 12 }`

---

### `POST /api/v1/security/sessions/:sid/end`
**Purpose:** End one session (`end_kind = ended`, reason `ended_by_admin`). The user gets 401 `session_revoked` reason `ended` at once; live sockets get `client:revoked { reason: "ended" }` after the commit. Audited `SESSION_ENDED` (actor, `target_user_id`, reason, tenant).  
**Limit:** 60 per 5 min per administrator (plus the global limit).

**Response 200:** `{ "ended": 1 }` · **400** malformed sid, or `{ "code": "use_sign_out" }` for the caller's own current session · **404** unknown or outside the caller's scope · **409** `{ "code": "already_ended" }`

---

### `POST /api/v1/security/users/:id/end-sessions`
**Purpose:** End every live session of one user (reason `ended_by_admin`; a tenant admin only those of its own tenant); the caller's own current session is kept when they end their own sessions. One `SESSIONS_ENDED_ALL` audit row (count, reason, tenant). Same limit as above.

**Response 200:** `{ "ended": 2 }` (0 when nothing was live) · **400** bad id · **404** unknown, deleted or outside the caller's scope

---

# PBX numbers (`/api/v1/pbx`) — read-only (PBX REL-1)

All endpoints: `requireAuth` + `superAdminOrAdmin` (other roles 403). Nothing is written to the database or FreeSWITCH:
the registry (`emergency_numbers`) is read with SELECTs, and FreeSWITCH only gets the DialplanInspector's allow-listed
read commands (Super Admin lists, and tests of numbers the caller may see). Responses are masked (`maskDeep`) and
`Cache-Control: no-store`.

---

### `GET /api/v1/pbx/numbers`
**Query:** `tenant_id` (Super Admin only; a tenant admin is always bound to their own tenant). Malformed → 400.

**Response 200:**
```json
{ "items": [{ "id": 1, "number": "1222", "label": "Medical emergency", "tenant": { "id": 2, "name": "Al Noor" },
              "destination": { "kind": "IVR", "id": 10, "name": "Main IVR" }, "managedBy": "platform", "status": "live" }],
  "total": 1, "truncated": false, "kinds": ["IVR","ENS","ERS","REJOIN","OPEN_ACCESS"],
  "serverScan": { "complete": true, "checkedAt": "…", "patterns": 2, "reasons": [] } }
```
`status`: `live` | `inactive` | `incomplete` (the configuration it points to no longer exists) | `read-only` (server rows).
Super Admin also gets numbers answered by dialplan entries the platform does not own: `managedBy: "server"`,
`destination.kind: "SERVER"`, `tenant: null`, `serverOwner` (`customer` | `sample` | `fscc`). Entries that match more
than one number are counted in `serverScan.patterns`, not listed. FreeSWITCH unreachable → platform rows as usual and
`serverScan: { complete: false, unavailable: true, reasons: ["FreeSWITCH is not reachable"] }`. Tenant admins:
`serverScan: null`.

---

### `POST /api/v1/pbx/numbers/explain`
**Purpose:** "Where does this number go, and why?" **Body:** `{ "number": "+966 11 410 2000" }` (spaces, dashes, dots and
brackets ignored; then digits with an optional leading `+`, `*`, `#`, ≤ 32) → 400 otherwise.
**Limit:** 30 per minute per administrator.

**Response 200:** `{ number, found, determinate, verdict, summary, steps: [{ text }], notices: [], destination, tenant (Super Admin only), checkedAt }`.
`verdict`: `ok` | `not_found` | `not_routed` (set up, but no FreeSWITCH rule sends it to the platform) | `shadowed` (a
rule that does not hand the call to FS-ENRS answers first) | `out_of_date` (the deployed rule starts another IVR or
another FS-ENRS service) | `inactive` (switched off on the platform) | `unlisted` (a rule hands the call to FS-ENRS but
the number is not in the registry) | `server` (answered by a server rule, Super Admin) | `unchecked` (FreeSWITCH could
not be asked, or returned no readable dialplan).
How the path is worked out: starting from the phones' context (directory `user_context`) and, as an extra step, the
SIP profiles' context (outside lines); entries in order, conditions AND-ed, first match wins unless it continues;
static `transfer` hops are followed (at most 5); `execute_extension` is not followed (it returns to the rule) and
counts as a transfer that could not be followed. A rule counts as the platform's when FS-ENRS generated it or when it
runs an FS-ENRS script (`ivr_executor.lua`, `ers_*.lua`, `ens_*.lua`), whoever wrote it; such a rule ends the path.
`determinate: false` when a rule before the match depends on call data, has anti-actions or another `break` mode
(a notice says when such a rule would hand calls to FS-ENRS),
uses an expression PCRE and JavaScript read differently, already handles the call and continues, when a transfer
cannot be followed, or when the inspection has routing gaps. The stock loop guard and continuing rules that only set
variables are not counted. A tenant admin asking about a number of another tenant, or an unknown one, gets
`{ found: false, verdict: "not_found", summary: "This number is not set up for your organisation." }` and FreeSWITCH is
not asked. A tenant admin sees a rule name only for `enrs_ivr_<that number>`; other rule names, their actions (only
an FS-ENRS script hand-off is described), transfer targets and context names are shown to Super Admin only.
Known limits: nested conditions are not read; only the first SIP profile context is checked for outside lines; a rule
with `transfer` before the FS-ENRS script is reported as a hand-off.

### `GET /api/v1/pbx/status`

PBX REL-1 slice 2 — phone system status (read-only). `requireAuth` + `superAdminOrAdmin`; `Cache-Control: no-store`;
at most 20 checks a minute per user (429).
Tenant: ADMIN is always its own tenant (a `tenant_id` in the query is ignored); SUPER_ADMIN sees all tenants, or one
with `?tenant_id=N` (400 when not a positive integer). Nothing is written to the database or to FreeSWITCH: the only
FreeSWITCH commands are `status`, `sofia xmlstatus`, `sofia xmlstatus gateway` (allow-listed) and, for Super Admin, the
dialplan inspector's own allow-listed read commands. Each FreeSWITCH command and query has a 5 s limit (the Super
Admin dialplan inspection shares the Numbers page's inspection, 15 s); a missing source gives its part
`available: false` with a reason and a "could not be checked" attention row, the rest still answers (200). An `-ERR`
or non-XML gateway reply counts as not read.

```json
{
  "checkedAt": "ISO time", "scope": "tenant | all",
  "calling": { "state": "ok | warn | down", "cause": "no_answer | profiles (warn only)", "text": "Calling is working." },
  "trunks": { "available": true, "total": 2, "up": 2, "unchecked": 0, "problems": 1, "lastApplied": { "name": "…", "at": "…" },
    "items": [{ "name": "hq_avaya", "kind": "Avaya connection", "state": "by_address", "stateText": "…",
                "applied": "applied | pending | failed | never", "appliedText": "…", "lastAppliedAt": "…", "problem": false }] },
  "ivr": { "available": true, "total": 1, "pending": 1, "failed": 0, "last": { "name": "…", "at": "…" },
    "items": [{ "id": "flow uuid", "name": "Main IVR", "publishedVersion": 3, "lastDeployAt": "…",
                "state": "applied | pending | failed", "text": "Deployed · callers hear version 3" }],
    "sharedFile": { "state": "applied | pending | restored | failed", "text": "…", "problem": false } },
  "attention": [{ "tone": "bad | warn", "text": "…", "link": "/settings/gateways | /deployment | null" }]
}
```

Trunk `state`: `signed_in`, `by_address` (a peer that does not register and answers FreeSWITCH's keep-alive check),
`unchecked` (does not register and the keep-alive check is off: FreeSWITCH's "UP" proves nothing, so it is neither
connected nor a problem; `trunks.unchecked` counts them, `trunks.up` does not),
`connecting`, `not_signed_in`, `down`, `not_running` (applied but not loaded), `not_applied` (never applied; a running
gateway of the same name is not reported), `off`, `off_running` (switched off but still running), `removing` (deleted,
still held on the phone system until released; not counted in `total`), `unknown` (FreeSWITCH not reachable).
Trunk `applied`: `applied`, `failed` (the last apply failed or was refused), `never`; `pending` only when the gateway
module records a saved-but-not-applied edit (`deploy_state = 'saved'`, not written yet — known limit). IVR: callers
always hear the latest published version (the internal lookup serves it); a deploy writes the number bindings, so
`pending` means published but never deployed, and `failed` means the last deploy failed or only partly worked. Super Admin only: `calling.version`, `calling.uptimeSec`, `calling.profiles`
(`[{ name, running }]`), `trunks.items[].tenant` / `.message`, `trunks.serverOnly` (gateways running on the server that
no tenant owns; left out when the platform's trunk names could not be read), `ivr.items[].by` / `.tenant`,
`ivr.sharedFile.message` / `.at`, and `unmanaged`
(`{ available, total, complete, groups: [{ owner, label, count }] }` — dialplan rules not managed by FS-ENRS, counted
by owner; informational). Tenant admins never receive addresses, realms, user names, FreeSWITCH version, profile
names, file paths, deploy messages, other tenants' items or server rules. Known limits: a PBX trusted only by an ACL,
with no gateway entry, is not listed as a trunk; a trunk edited but not applied yet still reads "Applied" (see above).

---

# Users (`/api/v1/users`)

All endpoints: `requireAuth` + `adminOnly`

---

### `GET /api/v1/users`
**Purpose:** List all users in the tenant.  
**DB:** `users`  
**Response:** `[{ id, email, role, first_name, last_name, is_active, created_at }]`

---

### `GET /api/v1/users/:id`
**Purpose:** Get a single user.

---

### `POST /api/v1/users`
**Purpose:** Create user.  
**Body:** `{ email, password, role, first_name, last_name }`  
**Response 201:** User row.

---

### `PUT /api/v1/users/:id`
**Purpose:** Update user (role, name, active status).  
**Body:** `{ role?, first_name?, last_name?, is_active? }`

---

### `DELETE /api/v1/users/:id`
**Purpose:** Soft-delete user.

---

# Organizations (`/api/v1/organizations`)

### `GET /api/v1/organizations`
`requireAuth` + `adminOrOp`  
**Query:** `limit=1000&search=...`  
**Response:** `{ data: [org], total, page, limit }`

### `GET /api/v1/organizations/:id`
### `POST /api/v1/organizations`
`adminOnly` — Body: `{ name, code?, address?, phone?, email? }`
### `PUT /api/v1/organizations/:id`
### `DELETE /api/v1/organizations/:id`

### `GET /api/v1/organizations/locations`
**Query:** `organization_id=<n>`  
**Response:** `[{ id, name, organization_id, address }]`

### `POST /api/v1/organizations/locations`
### `PUT /api/v1/organizations/locations/:id`
### `DELETE /api/v1/organizations/locations/:id`

### `GET /api/v1/organizations/departments`
**Query:** `organization_id=<n>`

### `POST /api/v1/organizations/departments`
### `PUT /api/v1/organizations/departments/:id`
### `DELETE /api/v1/organizations/departments/:id`

---

# Emergency Contacts (`/api/v1/contacts`)

### `GET /api/v1/contacts`
`requireAuth` + `adminOrOp`  
**Query:** `limit=1000&organization_id=&search=`  
**Response:** `{ data: [contact], total, page, limit }`

Contact shape:
```json
{
  "id": 1, "first_name": "John", "last_name": "Smith",
  "extension_number": "1001", "mobile_number": "+601112223333",
  "email": "john@org.com", "organization_id": 1, "is_active": true
}
```

### `GET /api/v1/contacts/:id`
### `POST /api/v1/contacts`
`adminOnly` — Body: `{ first_name, last_name, extension_number?, mobile_number?, organization_id }`
### `PUT /api/v1/contacts/:id`
### `DELETE /api/v1/contacts/:id`

### `POST /api/v1/contacts/bulk-upload`
`adminOnly`  
**Body:** `multipart/form-data` — `file` (CSV), `organization_id`  
**Response:** `{ imported: N, errors: [...] }`

---

# Responder Groups (`/api/v1/groups`)

### `GET /api/v1/groups`
**Query:** `organization_id=&limit=1000`

### `POST /api/v1/groups`
`adminOnly` — Body: `{ name, description?, organization_id }`

### `PUT /api/v1/groups/:id`
### `DELETE /api/v1/groups/:id`

### `POST /api/v1/groups/:id/members`
`adminOnly` — Body: `{ contact_ids: [1, 2, 3] }`

### `DELETE /api/v1/groups/:id/members/:contactId`
`adminOnly`

---

# ENS Configurations (`/api/v1/ens`)

### `GET /api/v1/ens/configurations`
`requireAuth` + `adminOrOp`  
**Response:** `[{ id, name, description, pin_required, is_active, ... }]`

### `GET /api/v1/ens/configurations/:id`
### `POST /api/v1/ens/configurations`
`adminOnly`  
**Body:**
```json
{
  "organization_id": 1,
  "name": "Building A ENS",
  "pin": "1234",
  "no_pending_msg": "No active broadcasts",
  "expiry_announcement": "This broadcast has expired",
  "contact_ids": [1, 2],
  "group_ids": [1]
}
```

### `PUT /api/v1/ens/configurations/:id`
### `PATCH /api/v1/ens/configurations/:id/toggle`
Toggles `is_active`.

### `DELETE /api/v1/ens/configurations/:id`

### `GET /api/v1/ens/notifications`
**Query:** `configuration_id=&status=&from=&to=`  
**Response:** `[{ notification_uuid, campaign_name, status, started_at, completed_at }]`

### `POST /api/v1/ens/notifications`
`canTriggerEns`  
**Body:** `{ configuration_id, message?, priority? }`  
**Purpose:** Manually trigger an ENS broadcast from the UI (not the Lua path).

---

# ERS Configurations (`/api/v1/ers`)

### `GET /api/v1/ers/configurations`
`requireAuth` + `adminOrOp`  

**Response fields include (after migration 027):**
```json
{
  "id": 1,
  "name": "Main Gate ERS",
  "primary_bridge_number": "3010",
  "secondary_bridge_number": "3011",
  "conference_profile": "default",
  "conference_type": "STATIC",
  "recording_enabled": false,
  "recording_mode": "MANUAL",
  "recording_trigger": "CONFERENCE_CREATED",
  "recording_format": "wav",
  "max_concurrent_conferences": 2,
  "queue_enabled": true,
  "record_conferences": false,
  "is_active": true
}
```

### `GET /api/v1/ers/configurations/:id`
### `POST /api/v1/ers/configurations`
`adminOnly`  
**Body:** All ERS configuration fields (see ErsConfigSchema in ersController.js)

### `PUT /api/v1/ers/configurations/:id`
`adminOnly`

### `PATCH /api/v1/ers/configurations/:id/toggle`
`adminOnly` — Toggles `is_active`

### `DELETE /api/v1/ers/configurations/:id`
`adminOnly`

### `GET /api/v1/ers/configurations/:id/tier-groups`
`adminOrOp` — Returns tier 1 (primary) and tier 2 (secondary) responder groups + contacts

### `PUT /api/v1/ers/configurations/:id/tier-groups`
`adminOnly` — Body: `{ primary_group_ids: [], secondary_group_ids: [], primary_contact_ids: [], secondary_contact_ids: [] }`

---

### `GET /api/v1/ers/incidents`
`adminOrOp`  
**Query:** `configuration_id=&status=ACTIVE|COMPLETED|QUEUED&from=&to=`  
**Response:** Incident list with responder count

### `GET /api/v1/ers/incidents/:uuid/detail`
`adminOrOp` — Full incident detail with participants, responders, recording path

### `GET /api/v1/ers/incidents/:id/responders`
`adminOrOp` — Responder invite + answer history

### `POST /api/v1/ers/incidents/:uuid/complete`
`adminOrOp` — Mark incident COMPLETED from UI (supervisor action)  
**Body:** `{ recording_file?: "/path/to.wav" }`

### `POST /api/v1/ers/incidents/:uuid/cancel`
`adminOrOp` — Cancel a QUEUED incident

### `GET /api/v1/ers/queue`
`adminOrOp` — Active queue entries with position + wait time

---

### Conference Controls (ERS module)

### `GET /api/v1/ers/conference/:room/members`
`adminOrOp` — Members from in-memory registry  
**ESL:** `conference <room> list`

### `POST /api/v1/ers/conference/:room/kick`
`adminOrOp` — Body: `{ member_id }`  
**ESL:** `conference <room> kick <memberId>`

### `POST /api/v1/ers/conference/:room/mute`
`adminOrOp` — Body: `{ member_id, muted: true|false }`  
**ESL:** `conference <room> mute/unmute <memberId>`

### `POST /api/v1/ers/conference/:room/play`
`adminOrOp` — Body: `{ audio_path }`  
**ESL:** `conference <room> play <audio_path>`

---

# IVR Flows (`/api/v1/ivr`)

### `GET /api/v1/ivr/node-types`
`requireAuth` — Returns all available IVR node type definitions (palette + property schemas)  
**Controller:** `ivrController.getNodeTypes()`

### `GET /api/v1/ivr/flows`
`requireAuth` + `adminOrOp`  
**Query:** `limit=&page=&search=`

### `GET /api/v1/ivr/flows/templates`
`requireAuth` + `adminOrOp` — Returns built-in IVR flow templates

### `POST /api/v1/ivr/flows/templates/:id/create`
`adminOnly` — Creates a new flow from a template  
**Body:** `{ name? }`

### `GET /api/v1/ivr/flows/:uuid`
### `POST /api/v1/ivr/flows`
`adminOnly` — Body: `{ name, description?, graph? }`

### `PUT /api/v1/ivr/flows/:uuid`
`adminOnly` — Save graph  
**Body:** `{ name?, description?, graph: { entry_node_id, nodes: {...} } }`

### `DELETE /api/v1/ivr/flows/:uuid`
`adminOnly`

### `POST /api/v1/ivr/flows/:uuid/validate`
`adminOrOp`  
**Body:** `{ graph? }` — validates saved graph or provided graph  
**Response:** `{ valid: true }` or `{ valid: false, errors: [...] }`

### `POST /api/v1/ivr/flows/:uuid/publish`
`adminOnly`  
**Body:** `{ change_notes? }`  
**Purpose:** Creates immutable version snapshot in `ivr_flow_versions`  
**Response:** `{ version: N, published_at: "..." }`

### `GET /api/v1/ivr/flows/:uuid/versions`
`adminOrOp` — Returns all published version history

### `GET /api/v1/ivr/flows/:uuid/versions/:version`
`adminOrOp` — Returns a specific version's graph snapshot

### `PATCH /api/v1/ivr/flows/:uuid/bind`
`adminOnly` — Body: `{ emergency_number_id: N }`  
**Purpose:** Link a flow to an emergency number (enables deployment)

### `PATCH /api/v1/ivr/flows/:uuid/unbind`
`adminOnly` — Body: `{ emergency_number_id: N }`

Bind, unbind and `DELETE /api/v1/ivr/flows/:uuid` (which unbinds every number of the flow) each write a
`number.changed` history entry per number whose IVR link changed, in the same transaction (see "Number history (audit)").
A flow delete adds `details.reason = "ivr_flow_deleted"`. A repeat bind to the same flow, or a refused request, writes none.

---

# Deployment (`/api/v1/deployment`)

### Audio Library

### `GET /api/v1/deployment/audio`
`adminOrOp` — List uploaded audio files  
**DB:** `audio_library`

### `GET /api/v1/deployment/audio/categories`
`adminOrOp`

### `POST /api/v1/deployment/audio/scan`
`adminOnly` — Scan FS sound directory and import new files

### `POST /api/v1/deployment/audio/upload`
`adminOnly` — `multipart/form-data`: `file`, `category`, `description`  
**Purpose:** Upload audio file → staging → deploy to FreeSWITCH sounds directory

### `POST /api/v1/deployment/audio/:id/deploy`
`adminOnly`  
**ESL:** copies file to `FS_SOUND_DIR/enrs/`

### `GET /api/v1/deployment/audio/:id/stream`
`adminOrOp` — Token auth (`?token=`) for browser `<audio>` elements

### `DELETE /api/v1/deployment/audio/:id`
`adminOnly`

---

### Flow Deployment

### `GET /api/v1/deployment/flows`
`adminOrOp` — All IVR flows with last deployment status  
**DB:** `ivr_flows` JOIN `ivr_flow_deployments`

### `GET /api/v1/deployment/flows/:uuid/preview`
`adminOrOp` — Shows what Lua + XML would be generated without writing anything

### `POST /api/v1/deployment/flows/:uuid/deploy`
`adminOnly`  
**Pipeline:**
1. Load published version from `ivr_flow_versions`
2. `luaGenerator.js` → Lua script → write to `FS_SCRIPT_DIR`
3. `xmlGenerator.js` → Dialplan XML → write to `FS_DIALPLAN_DIR/enrs/`
4. ESL `api reloadxml` → hot-reload
5. Record in `ivr_flow_deployments`  
**Socket event:** none (response is synchronous)

### `GET /api/v1/deployment/flows/:uuid/history`
`adminOrOp` — Deployment records  
**Query:** `limit=10`

### `POST /api/v1/deployment/redeploy-all`
`adminOnly` — Re-deploy all currently bound + published flows

---

### Diagnostics

### `GET /api/v1/deployment/diagnostics`
`adminOrOp` — Checks: ESL connectivity, FS path accessibility, dialplan conflicts  
**ESL:** `status`

### `POST /api/v1/deployment/diagnostics/reloadxml`
`adminOnly`  
**ESL:** `api reloadxml`  
**Response:** `{ result: "...", success: true }`

### `GET /api/v1/deployment/diagnostics/paths`
`adminOrOp` — Returns resolved FS paths + whether each directory exists

### `GET /api/v1/deployment/diagnostics/esl`
`adminOrOp` — ESL connected status + host + port

### `POST /api/v1/deployment/diagnostics/disable-legacy-extension`
`adminOnly` — Comments out a conflicting `<extension>` block in a dialplan XML file  
**Body:** `{ file: "/etc/freeswitch/dialplan/default.xml", extension_name: "3010" }`

---

# Service Registry (`/api/v1/services`)

### `GET /api/v1/services`
`requireAuth` + `anyRole`  
**Query:** `type=ENS|ERS|IVR&is_active=true`  
**DB:** `emergency_numbers`  
**Purpose:** Emergency number to service-type binding registry

### `GET /api/v1/services/:id`
### `POST /api/v1/services`
`adminOnly`  
**Body:**
```json
{
  "number": "1222",
  "type": "ERS",
  "description": "Main Gate Emergency",
  "ers_configuration_id": 1,
  "is_active": true
}
```

Adding a number this tenant removed earlier brings that record back (same id) with the new settings: the base schema
keeps `number` unique over all rows, removed ones included. Another tenant's removed number is still refused (409).

### `PUT /api/v1/services/:id` (also `PATCH`)
Partial update; fields left out keep their value (an empty label clears it). Used by the Numbers page (add / edit / switch on-off).
- **Changing `type` clears the destination links the new type does not use** (`IVR` → `ivr_flow_id`, `ENS` →
  `ens_configuration_id`, `ERS` / `REJOIN` / `OPEN_ACCESS` → `ers_configuration_id`), even when the body repeats them.
  The deployment builds an IVR rule for any number that still has an `ivr_flow_id`, so a stale link would keep routing
  calls to the old IVR. Without a type change, only links the body sets change.
- **An explicit `null` unlinks** (before this change a `null` was ignored). The Service Registry form sends `null` for
  the links its chosen type does not use.
- The row is locked for the update (one transaction), so a concurrent change is not overwritten.
- IVR / ENS / ERS / organization references must belong to **the number's own tenant** (403 otherwise). This also
  applies to SUPER_ADMIN in All Tenants mode. `tenant_id` never changes.
- 404 when the number does not exist or belongs to another tenant (tenant ADMIN).

### `DELETE /api/v1/services/:id`
Soft delete (`deleted_at`); 204, or 404 when already removed or another tenant's.

### Number history (audit)
Every add, edit, switch on/off, remove and revive through these endpoints writes one `audit_logs` row in the same
transaction (a refused change writes none; an edit that changes nothing writes none). `entity_type = emergency_number`,
`entity_id` = the number's id, `tenant_id` = the number's tenant. Actions: `number.added`, `number.changed`,
`number.switched_on`, `number.switched_off`, `number.removed`, `number.revived`. `details`: `number`; `changes`
(`{ field: [old, new] }`, destination links as `{ id, name }`); `previous` (settings before a remove or a revive).
Read them with `GET /api/v1/audit?entity_type=emergency_number&entity_id=<id>` (admins; a tenant admin sees only their tenant's).
The audit list also accepts `entity_id` as a filter. The IVR builder's bind / unbind / flow delete write the same entries (see the IVR flows section).

---

# Campaigns (`/api/v1/campaigns`)

### `GET /api/v1/campaigns/engine/stats`
`adminOrOp` — Live campaign engine statistics (active calls, pending, queue depth)

### `GET /api/v1/campaigns`
`adminOrOp`  
**Query:** `status=PENDING|RUNNING|COMPLETED|CANCELLED`  
**DB:** `ens_campaigns`

### `GET /api/v1/campaigns/:id`
### `GET /api/v1/campaigns/:id/destinations`
`adminOrOp` — Delivery status per destination

### `POST /api/v1/campaigns`
`adminOrOp`  
**Body:** `{ configuration_id, message?, contacts?: [...] }`  
**Purpose:** Trigger ENS campaign from UI  
**Socket event:** `enrs::campaign_started`

### `POST /api/v1/campaigns/:id/pause`
`adminOrOp` — Pause active campaign  
**Socket event:** `enrs::campaign_paused`

### `POST /api/v1/campaigns/:id/resume`
**Socket event:** `enrs::campaign_resumed`

### `POST /api/v1/campaigns/:id/cancel`
**Socket event:** `enrs::campaign_cancelled`

---

# Dashboard (`/api/v1/dashboard`)

### `GET /api/v1/dashboard/metrics`
`requireAuth`  
**Response:**
```json
{
  "totalContacts": 145,
  "activeIncidents": 2,
  "activeCampaigns": 1,
  "totalConfigurations": 5
}
```

### `GET /api/v1/dashboard/active`
`requireAuth` — Active incidents + active campaigns

### `GET /api/v1/dashboard/chart`
`requireAuth`  
**Query:** `period=week|month|year`  
**Response:** `{ labels: [...], incidents: [...], campaigns: [...] }`

---

# Reports (`/api/v1/reports`)

### `GET /api/v1/reports/notifications`
`canExportReports`  
**Query:** `from=&to=&configuration_id=`

### `GET /api/v1/reports/incidents`
`canExportReports`  
**Query:** `from=&to=`

### `GET /api/v1/reports/contact-usage`
`canExportReports` — Most-called responders

### `GET /api/v1/reports/ers-incidents`
`canExportReports` — ERS-specific incident report with responder answers  
**Query:** `from=&to=&configuration_id=`

### `GET /api/v1/reports/ens-broadcasts`
`canExportReports` — ENS broadcast delivery summary  
**Query:** `from=&to=&configuration_id=`

---

# Settings (`/api/v1/settings`)

### `GET /api/v1/settings`
`adminOnly` — All `system_settings` rows

### `GET /api/v1/settings/test-mode`
`requireAuth` (all roles) — Returns `{ enabled: bool, caller_id: string }`

### `GET /api/v1/settings/emergency-numbers`
`adminOrSuper` — Active emergency numbers (used by IVR Builder BindNumbersModal)

### `PUT /api/v1/settings/:key`
`adminOnly` — Body: `{ value: "..." }` — Upsert a setting by key

### `GET /api/v1/settings/esl/status`
`adminOnly` — ESL connection status

### `GET /api/v1/settings/feature-flags`
`adminOnly` — All feature flags

### `PATCH /api/v1/settings/feature-flags/:key`
`adminOnly` — Body: `{ is_enabled: true|false }`

---

# SIP Gateways (`/api/v1/gateways`)

### `GET /api/v1/gateways`
`requireAuth` — List configured SIP gateways  
**DB:** `sip_gateways`

### `POST /api/v1/gateways`
`adminOrSuper`  
**Body:** `{ name, host, username, password, register: true|false, proxy?, port?, codec? }`

### `PUT /api/v1/gateways/:id`
`adminOrSuper`

### `DELETE /api/v1/gateways/:id`
`adminOrSuper`

### `POST /api/v1/gateways/:id/deploy`
`adminOrSuper`  
**Purpose:** Generates gateway XML → writes to `FS_SIP_PROFILE_DIR` → ESL `sofia profile internal rescan`  
**ESL:** `sofia profile internal rescan`

---

# Monitoring (Conference Operations Center) (`/api/v1/monitoring`)

All endpoints: `requireAuth`. Controls require `adminOrSuper`.

### `GET /api/v1/monitoring/conferences`
`requireAuth` — Returns live conference state from **in-memory registry** (no DB query)  
**Response:**
```json
[{
  "name": "3010",
  "createdAt": "2026-07-17T10:00:00Z",
  "recording": false,
  "locked": false,
  "members": [
    { "id": "1", "callerNum": "7001003", "muted": false, "talking": false, "role": "moderator" }
  ]
}]
```

### `GET /api/v1/monitoring/status`
`requireAuth` — ESL connection status + conference count

### `GET /api/v1/monitoring/debug/conf-sync`
`adminOrSuper` — Forces `xml_list` re-sync for all conferences

---

### Conference-Level Controls

| Method | URL | ESL Command | Purpose |
|---|---|---|---|
| POST | `/monitoring/conferences/:room/lock` | `conference <room> lock` | Lock conference |
| POST | `/monitoring/conferences/:room/unlock` | `conference <room> unlock` | Unlock |
| POST | `/monitoring/conferences/:room/record/start` | `conference <room> record <path>` | Start recording |
| POST | `/monitoring/conferences/:room/record/stop` | `conference <room> norecord <path>` | Stop recording |
| POST | `/monitoring/conferences/:room/play` | `conference <room> play <path>` | Play audio file |
| POST | `/monitoring/conferences/:room/say` | `conference <room> say <text>` | TTS announcement |
| POST | `/monitoring/conferences/:room/invite` | `conference <room> bgdial <dialstr>` | Invite participant |
| DELETE | `/monitoring/conferences/:room` | `conference <room> kick all` | Terminate conference |

### Member-Level Controls

| Method | URL | ESL Command |
|---|---|---|
| POST | `…/members/:id/mute` | `conference <room> mute <id>` |
| POST | `…/members/:id/unmute` | `conference <room> unmute <id>` |
| DELETE | `…/members/:id` | `conference <room> kick <id>` |
| POST | `…/members/:id/deaf` | `conference <room> deaf <id>` |
| POST | `…/members/:id/undeaf` | `conference <room> undeaf <id>` |
| POST | `…/members/:id/volume` | `conference <room> volume_in/out <id> <level>` |
| POST | `…/members/:id/energy` | `conference <room> energy <id> <level>` |
| POST | `…/members/:id/floor` | `conference <room> vid-floor <id>` |
| POST | `…/members/:id/transfer` | `conference <room> transfer <id> <ext> XML default` |

---

# Media Library (`/api/v1/media-library`)

### `GET /api/v1/media-library`
`requireAuth` + `canViewMedia` (SUPER_ADMIN, ADMIN, SUPERVISOR, OPERATOR; see `docs/media-rbac.md`). Tenant-scoped: SUPER_ADMIN sees all tenants, or one tenant with `tenant_id=`. Every other role sees only its own tenant, and `tenant_id` is ignored.  
**Query:**
- `search`: matches `name` or `description` (case-insensitive substring) or an exact `tags` element. `%` and `_` act as wildcards.
- `category`: exact match.
- `deployed`: `true` returns deployed files; any other non-empty value returns not-deployed (pending) files.
- `sort`: `name|category|created_at|size_bytes|duration_sec` (default `created_at`). Any other value falls back to the default.
- `dir`: `asc`, or anything else for `desc`. Rows with equal sort values are ordered by `id` in the same direction, so paging is deterministic.
- `page`, `limit`: read as numbers and truncated to integers. Anything that isn't an integer ≥ 1 (missing, non-numeric, 0, negative) falls back to `page=1` / `limit=50`. `limit` is capped at **200** and `page` at 1,000,000. The response echoes the normalized values.

**Response:** `{ files, total, page, limit, summary }`. `files`, `total`, `page` and `limit` are unchanged; `summary` is additive.
- `total` equals `summary.total`. The page query and the summary use the same filter.
- `summary` covers the **whole filtered set**, not the current page:
  - `{ total, deployed, pending, size_bytes, duration_sec, by_category }`;
  - soft-deleted files are excluded;
  - files with unknown size or duration (NULL) count as 0.
- `summary.by_category` (`{ <category>: count }`) applies every filter **except** `category`, so the counts stay useful when switching categories. Categories with no files are omitted.

**Compatibility:** the IVR and ENS media pickers (`search`, `limit=30`, `deployed=true`) get the same rows, default order (`created_at DESC`) and fields as before.  
**DB:** `media_files`. Three queries per request: page, totals, category breakdown.

### `GET /api/v1/media-library/categories`
`adminOrOp`

### `POST /api/v1/media-library/upload`
`adminOnly` — `multipart/form-data`: `file`, `category`, `description`, `tags`

### `POST /api/v1/media-library/scan`
`adminOnly` — Scan media directories and import untracked files

### `GET /api/v1/media-library/:id`
### `PUT /api/v1/media-library/:id`
`adminOnly`

### `POST /api/v1/media-library/:id/deploy`
`adminOnly` — Copy file to `FS_SOUND_DIR/enrs/`

### `GET /api/v1/media-library/:id/access`
`requireAuth`. **Query:** `purpose=stream|download` (default `stream`).
Returns `{ sig, purpose, expires_in }` with `Cache-Control: no-store`. The `sig`
is valid for one file and one purpose for `expires_in` seconds (3600). Returns
404 if the file is not visible in the caller's tenant. See `docs/media-rbac.md`.

### `GET /api/v1/media-library/:id/stream`
`?sig=` (from `/access`), Bearer, or `?token=` (**deprecated**; it puts the session token in URLs). Supports a single byte `Range` (206). An unsatisfiable range returns 416.

### `GET /api/v1/media-library/:id/download`
`?sig=`, Bearer, or `?token=` (deprecated). `Content-Disposition: attachment` with RFC 5987 `filename*`.

### `GET /api/v1/media-library/:id/waveform`
`requireAuthOrToken` — Returns JSON peak data for waveform visualizer

### `DELETE /api/v1/media-library/:id`
`adminOnly`

---

# Recordings (`/api/v1/recordings`)

### `GET /api/v1/recordings`
`adminOrOp`  
**Query:** `recording_type=ERS|ENS|IVR|MANUAL&status=&conference_room=&incident_uuid=&ers_config_id=&organization_id=&tag=&search=&date_from=&date_to=&page=&limit=` (limit ≤ 100)  
**Response:** `{ recordings, total, page, limit, summary: { by_status, by_type, all_types_total } }`. `total` and `summary` cover the whole filtered set, not just the current page. `by_type` and `all_types_total` ignore the `recording_type` filter, so type tabs can show their counts.  
**DB:** `recordings` (renamed from `conference_recordings` in migration 026)

### `GET /api/v1/recordings/:id`
`adminOrOp`

### `PUT /api/v1/recordings/:id`
`adminOrOp` — Update metadata (tags, notes)

### `POST /api/v1/recordings/:id/archive`
`adminOrOp` — Mark as archived

### `DELETE /api/v1/recordings/:id`
`adminOnly` — Soft-delete

### `GET /api/v1/recordings/:id/access`
`adminOrOp`. **Query:** `purpose=stream|download`. Same contract as `GET /media-library/:id/access`.

### `GET /api/v1/recordings/:id/stream`
`?sig=`, Bearer, or `?token=` (deprecated). Supports a single byte `Range`. An unsatisfiable range returns 416.

### `GET /api/v1/recordings/:id/download`
`?sig=`, Bearer, or `?token=` (deprecated). `Content-Disposition` uses RFC 5987 `filename*`.

### `GET /api/v1/recordings/:id/waveform`
`requireAuthOrToken` — Cached in `recordings.waveform_peaks` JSONB column

---

# Health Check

### `GET /api/health`
No auth.  
**Response:** `{ "status": "ok", "service": "fs-enrs", "time": "<ISO>" }`

---

# Internal API — Lua Contract (`/api/v1/internal`)

> **Auth:** `X-Internal-Key: <INTERNAL_API_KEY>`  
> **Rate limit:** 500 req/min  
> **Never expose to WAN**

---

## Service Lookup

### `GET /api/v1/internal/services/:number`
### `GET /api/v1/internal/services?number=<n>`
**Purpose:** Unified entry point — Lua calls this first to determine service type.  
**Controller:** `serviceController.internalServiceLookup()`  
**Response:**
```json
{ "success": true, "type": "ERS", "configuration_id": 1, "name": "Main Gate" }
```

---

## ERS Internal API

### `GET /api/v1/internal/ers/lookup?number=<dest>`
**Purpose:** Full ERS configuration lookup for a dialed number (first call from `dial_911_conference.lua`).  
**Controller:** `ersInternalController.ersLookup()`  
**DB:** `emergency_numbers` JOIN `ers_configurations`  
**Response includes:**
- `primary_bridge_number`, `secondary_bridge_number` (STATIC mode) or generated room names (DYNAMIC mode)
- `conference_profile` (always a valid FS profile name — sanitized by `getConferenceProfile()`)
- `primary_responders`, `secondary_responders` (merged from groups + contacts)
- `conference_type`, `recording_enabled`, `recording_mode`, `recording_trigger`
- `slot`, `group_type`, `can_accept`, `active_conferences`
- `pin_required` (boolean only — raw PIN never returned)

### `GET /api/v1/internal/ers/tier-status`
**Query:** `configuration_id=&tier=primary|secondary`  
**Purpose:** Live member count check (never uses DB status).  
**ESL:** `getConferenceMemberCount(room)`

### `POST /api/v1/internal/ers/ring-all`
**Purpose:** Backend-driven incident creation + ring-all (parallel originate).  
**Body:** `{ configuration_id, caller_number, caller_name?, tier }`  
**Actions:**
1. Checks tier live occupancy (rejoin path)
2. Creates `ers_incidents` row
3. Calls `startRingAll()` (background loop)
4. **Socket event:** `enrs::ers_incident_created`

### `POST /api/v1/internal/ers/overflow/enqueue`
**Purpose:** Queue a caller when both bridges are occupied.  
**Body:** `{ configuration_id, caller_number, caller_name? }`  
**Socket event:** `enrs::ers_queue_changed`

### `GET /api/v1/internal/ers/overflow/poll`
**Query:** `queue_id=`  
**Purpose:** Lua calls every ~3s. Returns `status=ACTIVE` when dequeued.  
**Socket event:** `enrs::ers_queue_changed` (on promotion)

### `POST /api/v1/internal/ers/overflow/cancel`
**Body:** `{ queue_id }`  
**Socket event:** `enrs::ers_queue_changed`

### `GET /api/v1/internal/ers/playback/authorize`
**Query:** `caller_number=`  
**Purpose:** UUUU line: check if caller is authorized to listen (active incident exists)

### `POST /api/v1/internal/ers/incidents`
**Purpose:** Create incident (called from Lua after conference join).  
**Body:**
```json
{
  "configuration_id": 1,
  "caller_number": "7001003",
  "conference_room": "3010",
  "group_type": "primary",
  "status": "ACTIVE"
}
```
**Socket event:** `enrs::ers_incident_created`

### `POST /api/v1/internal/ers/incidents/:uuid/complete`
**Purpose:** Lua calls when caller disconnects.  
**Body:** `{ recording_file?: "/path/to.wav" }`  
**Socket event:** `enrs::ers_incident_ended`

### `PATCH /api/v1/internal/ers/incidents/:uuid/responder`
**Purpose:** Lua logs responder join/answer.  
**Body:** `{ responder_number, status: "INVITED"|"ANSWERED", joined_via? }`  
**Socket event:** `enrs::ers_responder_update`

### `POST /api/v1/internal/ers/incidents/:uuid/observer`
**Body:** `{ observer_number }`  
**Socket event:** `enrs::ers_observer_joined`

### `GET /api/v1/internal/ers/incidents/rejoin`
**Query:** `configuration_id=&caller_number=`  
**Purpose:** Check if caller can rejoin an active incident (STATIC bridge rejoin)

### `GET /api/v1/internal/ers/incidents/open-join`
**Query:** `configuration_id=`

### `GET /api/v1/internal/ers/incidents/:uuid/status`
**Purpose:** Queue hold-loop poll — returns current incident status + conference_room  
**Response:** `{ status: "ACTIVE"|"QUEUED"|"COMPLETED", conference_room: "3010" }`

---

## ENS Internal API

### `GET /api/v1/internal/ens/lookup?number=<n>`
**Purpose:** Full ENS configuration lookup (first call from `blast_call.lua`).  
**Response:** `{ configuration_id, name, pin_required, no_pending_msg, ... }`

### `POST /api/v1/internal/ens/verify-pin`
**Body:** `{ configuration_id, pin }`  
**Purpose:** Validate DTMF PIN. Raw PIN never in lookup response.  
**Response:** `{ valid: true }` or `{ valid: false }`

### `POST /api/v1/internal/ens/campaign/start`
**Purpose:** Lua calls after recording message — launches campaign.  
**Body:** `{ configuration_id, recording_file, caller_number }`  
**Actions:** Creates `ens_campaigns` row → campaign engine picks it up  
**Socket event:** `enrs::ens_started`

### `GET /api/v1/internal/ens/notifications/queue-status`
**Query:** `configuration_id=`

### `POST /api/v1/internal/ens/notifications`
### `GET /api/v1/internal/ens/notifications/:uuid/pending-contacts`
### `PATCH /api/v1/internal/ens/notifications/:uuid/delivery`
**Body:** `{ contact_id, status: "DELIVERED"|"FAILED", answered_at? }`  
**Socket event:** `enrs::ens_delivery`

### `POST /api/v1/internal/ens/notifications/:uuid/complete`
**Socket event:** `enrs::ens_complete`

### `GET /api/v1/internal/ens/campaigns/latest`
**Query:** `configuration_id=`  
**Purpose:** `ENS_retry_playback.lua` calls this to get recording for playback

### `GET /api/v1/internal/ens/campaigns/:id/playback-log`
### `GET /api/v1/internal/ens/callbacks/authorize`
### `POST /api/v1/internal/ens/callbacks`
**Socket event:** `enrs::ens_callback`

---

## IVR Internal API

### `GET /api/v1/internal/ivr/lookup?number=<n>`
**Purpose:** IVR flow lookup — Lua calls to get flow configuration for a dialed number.  
**Controller:** `ivrInternalController.ivrLookup()`  
**Response:** `{ flow_id, entry_node_id, nodes: {...}, tts_engine, ... }`
