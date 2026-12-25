# FusionPBX architecture research (areas A–J)

Research date: 2026-12-23. Status: research and recommendations only. Nothing here is an approved requirement;
decisions are in [`FS_ENRS_ARCHITECTURAL_DECISION_REGISTER.md`](FS_ENRS_ARCHITECTURAL_DECISION_REGISTER.md).

| Item | Value |
|---|---|
| FusionPBX source studied | `github.com/fusionpbx/fusionpbx`, branch `master`, commit `39274834eb0df973fb027927d12b221dc6c1c64b` (2026-12-22, `git describe` = `5.7.2-12-g39274834e`, latest tag 5.7.2), 24,861 commits |
| Local read-only clone | `Development-Lab\FS-ENRS\Experiments\2026-12-23-fusionpbx-research\fusionpbx\` (271 MB incl. 134 MB `.git`). Read and grep only; nothing was run or installed |
| FusionPBX docs | https://docs.fusionpbx.com/en/latest/ (37 pages, read 2026-12-23; list in the reference index) |
| FreeSWITCH docs | https://developer.signalwire.com/freeswitch/ (mod_callcenter, mod_conference, mod_xml_curl, mod_event_socket, mod_verto chapters) |
| FS-ENRS compared | `nareshrock1992-arch/fs-enrs` main `9b8c512` (this branch `docs/fusionpbx-research`) |
| FS-CC compared (read-only) | `nareshrock1992-arch/fs-cc` main `bb9445b3` |

Companion documents: [gap analysis](FUSIONPBX_FS_ENRS_FEATURE_GAP_ANALYSIS.md) ·
[target architecture](FS_ENRS_TARGET_ARCHITECTURE.md) · [roadmap](../roadmap/FS_ENRS_PRODUCT_ENGINEERING_ROADMAP.md) ·
[decision register](FS_ENRS_ARCHITECTURAL_DECISION_REGISTER.md) · [source reference index](FUSIONPBX_SOURCE_REFERENCE_INDEX.md).
Existing FS-ENRS docs this builds on (not duplicated): `docs/03-freeswitch-integration.md`, `docs/06-xml-generation-pipeline.md`,
`docs/dialplan-management/`, `docs/architecture/IVRArchitecture.md`, `docs/architecture/RoutingArchitecture.md`,
`docs/platform-configuration-architecture.md`.

## How to read the evidence marks

- **[V]** verified implementation fact, with file, function/class and table. Paths are prefixed `FP:` (FusionPBX),
  `EN:` (FS-ENRS) or `CC:` (FS-CC) and are relative to that repository's root at the commit above.
- **[I]** interpretation or recommendation by the research team.
- **[?]** could not be verified; the text says what was looked for.

No FusionPBX code is reproduced in this document. Behaviour is described in our own words; identifiers (file,
function, table and column names) are quoted only to make findings checkable.

## Summary for the owner (plain words)

1. **FusionPBX is a configuration database for FreeSWITCH.** Admins fill in PHP forms; rows go into PostgreSQL;
   FreeSWITCH asks a Lua script (the "XML handler") for its directory, dialplan and module settings at call time,
   and that script reads the same database, with a cache in front. It is a broad, mature PBX. It is **not** a
   contact-centre product, not an IVR designer, and has no real reporting.
2. **Where FS-ENRS is already better:** IVR designer (graph, drafts, conflict check, immutable versions, one
   generic executor), safe configuration writes (backup, checksum, drift check, rollback in the Config Center),
   tenant-scoped live events, and a clear role model. FS-CC is far ahead of FusionPBX in the contact centre and
   the browser phone.
3. **Where FusionPBX is ahead:** breadth of PBX features (extensions, SIP directory, ring groups, follow-me,
   forwarding, DND, pickup, parking, time conditions, inbound/outbound routes, call block, toll restrictions),
   phone provisioning, voicemail, CDR import, conference rooms with PINs, and a permission catalogue with
   hundreds of fine-grained rights.
4. **What we should learn, not copy:** a declarative routing model rendered to FreeSWITCH, the settings
   hierarchy (global → tenant → user), a cache keyed by FreeSWITCH lookup, event-driven live pages, and
   fine-grained permission names. **What we should avoid:** two sources of truth (form rows plus raw XML),
   plaintext SIP and API secrets, provisioning open by default, a domain-name-as-tenant model with shared
   global contexts, and live control actions that do not check the call belongs to the caller's tenant.

5. **Product direction (owner decision D1, 2026-12-24).** FS-ENRS will itself become the unified communications
   platform, with FusionPBX-class PBX features **and** its Emergency Services, in this one repository and
   application (no separate PBX product). So point 3 is a list of **future FS-ENRS capabilities**, built our way
   (learn, not copy; no FusionPBX code). Customer-owned FreeSWITCH resources stay protected (Model A), file-based
   configuration stays (mode X / `mod_xml_curl` was approved on 2026-11-28 for separate servers, but its
   implementation is deferred until it is reconciled with the frozen spec, D6), FS-CC stays separate, and gateway safety
   (0-G) was the first implementation task (0-G1 merged 2026-12-25 as fs-enrs PR #20–#22, main 02f7b89, lab PASS). Details: target architecture §0, decision register ADR-16 to
   ADR-19, roadmap tracks.

## Licensing (verified in the clone; not legal advice)

**Facts [V]:**
- The repository has **no top-level LICENSE file**. `FP:resources/licenses.php` names the FusionPBX licence as
  **MPL 1.1** (initial developer Mark J Crane) and lists third-party licences.
- Per-file headers are mixed: of 1,271 PHP files, 579 carry an MPL 1.1 header and 10 a BSD-style header; of 186
  Lua files under `app/`, 39 carry MPL 1.1 and 61 a BSD-style ("Redistribution and use in source and binary
  forms…") header. The rest have no licence header. The 1,044 phone provisioning templates under
  `FP:resources/templates/provision/` mostly carry none.
- Bundled libraries (checked in their folders or `licenses.php`): PHPMailer LGPL 2.1, TCPDF LGPLv3, FPDI Apache
  2.0, Chart.js MIT, qr_code BSD-2-Clause, jQuery MIT, Bootstrap MIT, Ace BSD, Moment.js MIT, Font Awesome
  (CC BY 4.0 icons / SIL OFL fonts / MIT code), Tempus Dominus MIT, pwstrength MIT, POP3Class BSD. FreeSWITCH
  itself is MPL 1.1. [?] fpdf, sortablejs, captcha, pop3 folders had no licence file to check.
- The docs site states no licence or trademark terms; the CLA refers to "the project's open source licence".

**What this means [I]:**
- **MPL 1.1 is file-level copyleft.** If we copied or modified a FusionPBX file and distributed it (including
  inside an on-premise Docker image), that file, with our changes, would have to be made available in source
  form under MPL 1.1, with notices kept and a description of changes. Our own separate files would not be
  affected ("Larger Work"), but MPL 1.1 has extra duties (a LEGAL file for known claims, change
  documentation) and is not compatible with the GPL.
- **BSD-headed Lua files** may be reused with attribution, but the mixed headers and files with no header make
  the provenance of any single file uncertain.
- **Independent implementation of ideas is free.** Architecture, data-model concepts, feature lists and
  FreeSWITCH usage patterns are not protected by copyright. FS-ENRS must keep writing its own code in its own
  stack (Node.js services, React, PostgreSQL), and the docs here describe behaviour in our words.
- **Commercial on-premise distribution of FS-ENRS is unaffected** as long as no FusionPBX file is included.
  FusionPBX is also not a runtime dependency, and this research recommends it never becomes one.

| Category | Examples | Position |
|---|---|---|
| Ideas we build ourselves | routing model, settings hierarchy, XML-handler caching, permission catalogue, provisioning key catalogue, CDR spool import | Free to do; write our own code and data model |
| Integration options | Run FreeSWITCH modules FusionPBX uses (mod_callcenter, mod_conference, mod_xml_cdr, mod_xml_curl, mod_lua) | FreeSWITCH is MPL 1.1 and already our base; using modules is not copying FusionPBX |
| May legally be reused, with care | BSD-headed Lua scripts; MIT/BSD third-party libraries in their original upstream form (take them from upstream, not from FusionPBX) | Not recommended for FS-ENRS code; prefer upstream packages through normal dependency review |
| Needs legal review before any use | Any MPL 1.1 FusionPBX file; files with no licence header; provisioning templates (vendor formats, unclear origin); the FusionPBX name or logo | Do not use without written legal advice |

Rule for the team: **no FusionPBX file, snippet or template enters any FS-ENRS repository**, and FusionPBX is
never added as a runtime dependency.

## Part 1 — Areas A (overall), I (multi-tenancy), J (security / admin)


Commit studied 39274834e (5.7.2-12). Evidence: [V] verified, [I] interpretation, [?] not verified. Paths are repo-relative to `FP:`.
Scope note: read/grep only. A few items were sampled (not every app read); sampled items say so.

---------------------------------------------------------------------
## A. OVERALL ARCHITECTURE
---------------------------------------------------------------------

### A1. Request path (web)

**How it works**
1. Every page does `require resources/require.php`, then (protected pages) `resources/check_auth.php`.
2. `require.php`: autoloader (`resources/classes/auto_loader.php`) -> `config::load()` (file `config.conf`; empty config redirects to `/core/install/install.php`) -> compat globals `$db_host`... -> `database::new()` -> security headers -> `session_start()` (httponly, secure, samesite Lax by default) -> resolve `domain_uuid` from the HTTP Host header via `select ... from v_domains where lower(domain_name)=lower(:domain_name)` -> `new settings(...)` -> `cidr.php` -> `switch.php` -> optional `?domain_uuid=..&domain_change=true` switch (needs `domain_select`).
3. `check_auth.php`: rotate session id every 900 s (and write `user_logs::add`), validate session by sha256 of `session.validate` server vars (default HTTP_USER_AGENT), else run `authentication->validate()` (plugin chain), log failures to syslog, load per-user `settings`.
4. Page script checks `permission_exists('x_view')` etc., runs SQL, renders HTML via `resources/header.php`/`footer.php` and `themes/<template>`.

**Source**
- [V] `FP:index.php` redirects logged-in users to `core/dashboard/` (or `login.destination` setting), else to `login.php`.
- [V] `FP:resources/require.php` tenant resolved from Host header; `$_SESSION['domain_name']` stored from the DB row, not from the client string.
- [V] `FP:resources/require.php` domain switch: non-`domain_all` users limited to their own domain and children using `view_domains.domain_uuid_path` (recursive view in `core/domains/resources/database/views/domains.php`).
- [V] `FP:resources/check_auth.php` session fingerprint = hash of `session.validate` env values; mismatch -> logout.
- [V] Frontend: server-rendered PHP; theme in `themes/` and `core/themes`. jQuery/Bootstrap style; Smarty-style template engine under `resources/templates/engine`. No SPA framework found. [?] I did not open `resources/` JS bundles to list versions; only noted `active_calls/resources/javascript/websocket_client.js` (plain JS WebSocket client).

**Strengths**: one uniform entry bootstrap; tenant is a property of the session; simple deploy (PHP + PG + FreeSWITCH).
**Weaknesses**: global variables (`$database`, `$settings`, `$domain_uuid`), auth/permission checks are per-page convention (each page script must remember to call them) rather than a router middleware.
**Lesson for FS-ENRS** [I]: keep Express middleware for tenant + permission (central), not per-route convention. Session fingerprint + 15-min id rotation are cheap hardening to mirror in JWT refresh design.

### A2. Module layout: app_config / app_menu / app_defaults / upgrade

**How it works**
1. Each module `app/<x>/` or `core/<x>/` has `app_config.php` (declarative array `$apps[$x]`): name/uuid, `destinations`, `permissions` (name + default groups + optional menu uuid), `default_settings` (category/subcategory/value), `cache` key to flush, and `db` (table name, parent, fields incl. type for pgsql/sqlite/mysql, key flags).
2. `app_menu.php` declares menu items bound to permission names; `app_languages.php` holds all translations; `app_defaults.php` runs on every upgrade (idempotent data fixes).
3. `core/upgrade/upgrade.php` (CLI) drives: `resources/classes/schema.php` `schema::upgrade()` diffs declared fields against `information_schema` and creates/alters tables and columns (additive; `create_table`, `column_exists`, `get_column_default`), then default_settings, permissions, menu, domain defaults, app_defaults; also installs/restarts services (`upgrade_services`, `restart_services`, `stop_services`) and fixes file permissions (`update_file_permissions`, `update_php_fpm`).
4. DB views are declared in `core/*/resources/database/views/*.php` and created via `database::views()`.

**Source**
- [V] `FP:app/gateways/app_config.php` declares permissions `gateway_view/add/edit/delete/domain/all/channels/destinations`, all default group superadmin only; `cache.key = configuration.sofia.conf.${hostname}`; table `v_gateways`.
- [V] `FP:resources/classes/schema.php` methods `upgrade()`, `create_table()`, `column_exists()`, `table_info()`.
- [V] `FP:core/upgrade/upgrade.php` functions `upgrade_services()`, `stop_services()`, `restart_services()`, `update_file_permissions()`.
- [V] `FP:core/domains/app_config.php` tables `v_domains` with `domain_parent_uuid`.

**Strengths**: a module is self-contained and drops in; permissions and defaults ship with the module; idempotent upgrade.
**Weaknesses**: schema is additive only, no versioned migrations (cannot drop/rename safely, no down path) - [I] from `schema::upgrade` design (no migration table seen); config as PHP arrays is untyped; defaults re-applied each upgrade can fight local edits.
**Lesson** [I]: FS-ENRS should keep numbered SQL migrations (already better), but borrow "module manifest": permissions + default settings + menu declared next to the feature, so adding a feature registers its permissions automatically.

### A3. Database access layer

**How it works**
1. `database::save(array &$array, bool $transaction_save=true)` takes a nested array `table => rows => child tables`; per row it picks insert vs update by UUID presence, checks `permission_exists(singular($table).'_add'|'_edit')` (parent) and `<child>_add|_edit` for children, wraps all in `beginTransaction()`; rolls back on any error.
2. `database::delete(array)` similar, checks `<singular>_delete`, uses a transaction.
3. After commit, if `app/database_transactions/app_config.php` exists, insert a row into `v_database_transactions` with `old`/`new` JSON, `transaction_type` (add/update/delete), `transaction_code`, `domain_uuid`, `user_uuid`, `app_name`, `app_uuid`.
4. Identifiers sanitised with `database::sanitize()`, UUIDs checked by `is_uuid`, values bound as parameters. `select()` takes SQL + params.

**Source**
- [V] `FP:resources/classes/database.php` `save()` (~L2382), `delete()` (~L1440), `permission_exists(...)` calls at ~L1661, 2513, 2642, 2945, 3143; transaction insert ~L3378 and delete path ~L1731.
- [V] table `v_database_transactions` columns: database_transaction_uuid, domain_uuid, user_uuid, app_name, app_uuid, transaction_code, transaction_address, transaction_type, transaction_date, transaction_old, transaction_new, transaction_result (`FP:app/database_transactions/app_config.php`).
- [V] `FP:app/database_transactions/resources/classes/database_transactions.php` `database_maintenance()` prunes by retention days (default setting declared in app_config).
- [V] `database.php` hand-rolled; the permission check lives INSIDE the data layer, so any code path that uses `save()` is guarded by the same naming rule.

**Strengths**: permission + transaction + audit in one chokepoint; before/after JSON audit trail for every config change; parent/child atomic save (e.g., extension + users + settings).
**Weaknesses**: audit is optional (only when app is installed), written after commit (not same transaction) so a crash can lose the record; raw `database.select()` SQL in pages bypasses scoping, so tenant filters are repeated by hand in each page (see I).
**Lesson** [I]: FS-ENRS should have one `auditedWrite(tenantId, userId, table, old, new)` helper used by every config mutation, written in the same SQL transaction as the change.

### A4. Settings hierarchy

**How it works**
1. `new settings([database, domain_uuid, user_uuid])` loads three layers in order and later layers override: `v_default_settings` (global) -> `v_domain_settings` (tenant) -> `v_user_settings` (user); also theme, device-profile and device settings variants.
2. Rows are `(category, subcategory, name/type, value, enabled)`; `get('category','subcategory',$default)` returns a scalar or array depending on `name` (e.g., "array").
3. Optional APCu caching of the parsed result; `settings::clear_cache()`.
4. Switch paths (`switch.conf`, `switch.log`, `switch.sip_profiles`...) are default settings too.

**Source**: [V] `FP:resources/classes/settings.php` `default_settings()`, `domain_settings()`, `user_settings()`, `get()`, `set()`, `clear_cache()`; tables v_default_settings, v_domain_settings, v_user_settings.
**Strengths**: uniform override model; admin can override per tenant without schema change.
**Weaknesses**: stringly-typed key space (category/subcategory), no schema or validation of keys; mix of operational paths and product options in one table.
**Lesson** [I]: FS-ENRS already needs platform defaults -> tenant overrides; model as typed registry (key, type, scope allowed, default) rather than free strings.

### A5. Cache

**How it works**
1. PHP `cache` class: method from default setting `cache.method` = `file` (default) or `memcache`; location `/var/cache/fusionpbx`.
2. `file` method: write/read/unlink files named from the key (":" replaced by "."; key sanitised against traversal).
3. `memcache` method: PHP does NOT talk to memcached directly; it sends ESL commands `memcache set/get/delete/flush` via event socket (FreeSWITCH `mod_memcache`), plus a `sendevent CUSTOM` with subclass `fusion::memcache` / `fusion::file` so every FreeSWITCH node in a cluster applies the same delete (this is the invalidation broadcast).
4. Lua side `resources/functions/cache.lua`: same API (`get/set/delete`), picks method from config; for file method writes temp file then renames (atomic); `send_event` fires the `fusion::<method>` custom event.
5. Invalidation: editing code explicitly deletes keys, e.g. `extension` class deletes `directory:<ext>@<context>` (and number alias); dialplan class deletes `dialplan:<context>`; sip profile/gateway code deletes `<hostname>:configuration:sofia.conf`; `remove_config_from_cache($name)` deletes three key shapes. TTL from `expire["directory"]`, `expire["dialplan"]`.
6. Key families seen: `directory:<user>@<domain>`, `dialplan:<context>` (+ `:<destination>` for single public mode), `<hostname>:configuration:sofia.conf`, `dialplan` mode/destination values.

**Source**
- [V] `FP:resources/classes/cache.php` `get()`, `set()`, `delete()`, `flush()`; delete sends `Event-Subclass: fusion::memcache|file`.
- [V] `FP:app/switch/resources/scripts/resources/functions/cache.lua` (event fire function, `key2file`, tmp file).
- [V] `FP:app/extensions/resources/classes/extension.php` ~L749-752, 864-867 deletes directory keys.
- [V] `FP:app/dialplans/resources/classes/dialplan.php` L1173, 1258, 1347, 1507 `$cache->delete("dialplan:" . $dialplan_context)`.
- [V] `FP:app/sip_profiles/resources/classes/*` `$cache->delete($hostname . ":configuration:sofia.conf")`.
- [V] `FP:resources/switch.php` `remove_config_from_cache()`.

**Strengths**: cache lives next to FreeSWITCH (hit rate matters because FS asks for XML on every register/call); fan-out via a FreeSWITCH event (no extra infrastructure).
**Weaknesses**: invalidation is manual per code path (forgetting one = stale registrations/dialplans); PHP uses ESL for cache ops so if ESL is down, cache ops fail silently (`get` returns false); key = text built from names, so renaming a domain/extension orphans keys; no negative caching ("send not found but do not cache it" in directory.lua).
**Lesson** [I]: FS-ENRS generates XML from Lua/Node; use a cache with explicit version stamps per tenant (e.g. `tenant:<id>:dialplan:v<N>`) and bump the version on save, so invalidation is one atomic increment, not a hand-maintained list.

### A6. FreeSWITCH integration: the XML handler (core of the design)

**How FreeSWITCH asks Lua for XML (exact)**
1. `app/switch/resources/conf/autoload_configs/lua.conf.xml` sets `xml-handler-script = "app.lua xml_handler"` and `xml-handler-bindings = "configuration,dialplan,directory,languages"`. `[V]`
2. Whenever FS needs any of these four sections (not found in static XML) it runs `app.lua xml_handler` with globals `XML_REQUEST` (section, tag_name, key_name, key_value) and `params` (event headers).
3. `app/switch/resources/scripts/app/xml_handler/index.lua` reads params (domain from `domain`/`domain_name`/`variable_domain_name`/`variable_sip_from_host`, `Caller-Context`, `Caller-Destination-Number`, `Hunt-Context`, `purpose`, `profile`, `user`...) and dispatches: section `configuration` -> `resources/scripts/configuration/<key_value>.lua` if the file exists; `directory` -> `directory/directory.lua`; `dialplan` -> `dialplan/dialplan.lua`; `languages` -> `languages/languages.lua`. The script sets `XML_STRING`.
4. Configuration files served by Lua [V]: `acl.conf`, `callcenter.conf`, `conference.conf`, `ivr.conf`, `local_stream.conf`, `sofia.conf`, `translate.conf` (7 files). Everything else (modules.conf, switch.conf, vars.xml, event_socket.conf...) comes from the on-disk `conf/` tree, which is partly written by PHP (A7).

**Directory (`directory.lua`, ~857 lines)**
- Sub-actions by params: `purpose=gateways` or caller function `switch_xml_locate_domain` -> `action/domains.lua`; `switch_load_network_lists` -> `action/acl.lua`; `message-count`, `group_call`, `reverse-auth-lookup`, `mod_directory.c populate_database` -> `action/directory.lua`.
- Normal path (sip_auth / user_call / REGISTER): key `directory:<user>@<domain>`; cache get -> hit returns stored XML; miss -> SQL: `v_extensions e join v_domains d ... left join v_follow_me ... where e.domain_uuid = :domain_uuid and extension/number_alias = :user` (the select list has ~60 columns: password, caller ids, limit_max, user_context, auth_acl, cidr, sip_force_contact, forward_*, follow_me_*, dial_string, max_registrations, ...), plus `v_extension_users`, `v_users.contact_uuid` for contact lookups, and `registrations` check when building a proxy dial string (`fs_path`, load-balancer mode). Builds `<domain name=...><user id=...><params> (password, vm-password, dial-string...) <variables> (user_context, domain_name, domain_uuid, accountcode, effective/outbound caller id, toll_allow, call_timeout, limit_max, ... export_vars="domain_name,domain_uuid")`. Then `cache.set` for both extension and number alias keys with `expire["directory"]`. Debug flag can dump XML to temp dir.
- [V] Extension password stored in `v_extensions.password` and emitted into the directory XML (FS needs it for digest auth).

**Dialplan (`dialplan.lua`, 323 lines)**
- Reads default settings `dialplan.destination` and `destinations.dialplan_mode` (cached) -> mode `multiple` (default) or `single` (public context, per-destination XML).
- Cache key `dialplan:<call_context>` (public + single mode: `dialplan:<ctx>:<destination>`); on miss builds `<context name=...>` from `v_dialplans.dialplan_xml` (pre-rendered XML stored per dialplan row at save time by `dialplan::xml()`), ordered by `dialplan_order`.
- For public/@ contexts: `where dialplan_context = :call_context`; for others: `dialplan_context in (:call_context, '${domain_name}', 'global')`, always `dialplan_enabled = true` and `(hostname = :hostname or hostname is null)` (per-server dialplans).
- Single mode public: SELECT dialplans whose `v_destinations` number (with prefix/area code/trunk prefix/+ variants) matches the called number, UNION public dialplans with `domain_uuid is null`; includes only if `domain_enabled` true (disabled tenant = inbound routes dropped). If none: emits a "not-found" extension that logs a 404 and also protects against slow-query (timeout check).
- [V] result cached with `expire["dialplan"]`.

**sofia.conf.lua (347 lines)**: key `<hostname>:configuration:sofia.conf`; SQL on `v_sofia_global_settings`, `v_sip_profiles` + `v_sip_profile_settings` (enabled, hostname match), `v_gateways` (where `profile = :profile and enabled = true and (hostname = :hostname or null)`); gateways are embedded in the profile XML, gateway `name` = lower(`gateway_uuid`). [V]

**Source files**: [V] `FP:app/switch/resources/conf/autoload_configs/lua.conf.xml`; `FP:app/switch/resources/scripts/app/xml_handler/index.lua`; `.../resources/scripts/{configuration,dialplan,directory,languages}/`.
**Strengths**: DB is the single source of truth; no file regeneration for the hot path (extensions, dialplans, profiles); multi-server via `hostname` column and cache fan-out; disabled domain handled at query time.
**Weaknesses**: a Lua+SQL round-trip on every register/INVITE when cache cold (latency spike after flush; thundering herd); logic spread over ~60-column hand-built XML strings; passwords in plain text in cache files / memcache; Lua depends on PG schema (any column change must be mirrored in Lua SQL); pre-rendered `dialplan_xml` in DB means editing templates requires re-save (the dialplan `defaults()`/import path).
**Lesson for FS-ENRS** [I]: FS-ENRS also uses Lua + XML generation. Copy: (1) per-section dispatch table, (2) pre-rendered XML stored on save, so runtime is one indexed SELECT, (3) domain-enabled check at query time (kill-switch per tenant), (4) per-host column for multi-node, (5) cache with TTL. Avoid: stale-cache-by-forgetting; plaintext SIP passwords in cache (use short TTL + file perms 0600 or no cache for auth).

### A7. XML written to disk (hybrid)

**Findings**
- [V] `FP:resources/switch.php` `save_gateway_xml()` writes `<sip_profiles dir>/<profile>/v_<gateway_uuid>.xml` for each gateway of the current domain (or null-domain) when setting `switch.sip_profiles` is set; it first deletes previously generated files (`v_<domain>-*` pattern when multiple domains). This is a legacy path, because the Lua `sofia.conf` handler already serves gateways. [I]
- [V] `save_var_xml()` writes `<switch conf>/vars.xml` from `v_vars` (global channel variables). `save_sip_profile_xml()` writes per-profile files (empty file when disabled). `save_call_center_xml()` writes call-center config. `save_switch_xml()` orchestrates: extension xml, settings, modules, vars, call center, gateways, sip profiles.
- [V] `FP:core/domains/domain_edit.php` L600-605 rewrites `<dialplan dir>/<domain>.xml` and `.../public/<domain>.xml` on domain rename (legacy file dialplans).
- [V] Switch CDR is delivered as files: `FP:app/switch/resources/conf/autoload_configs/xml_cdr.conf.xml` (mod_xml_cdr; `log-dir`, url example `.../app/xml_cdr/xml_cdr_import.php`, `cred`), read by service `xml_cdr_service` or POSTed.
- [V] Debug `xml_string` flag writes XML to temp dir (`directory.lua`, `dialplan.lua`).
- Result: runtime config via Lua (directory, dialplan, 7 configuration files, languages); static config via files (vars, modules, profile/gateway legacy, switch.conf).

**Weakness**: dual source of truth (file vs Lua) for gateways/profiles: a gateway can be defined by both paths; `reload` ordering issues. **Lesson** [I]: pick ONE path per object; FS-ENRS should serve all tenant data via Lua (or one generator) and keep static files for platform-only config.

### A8. ESL access

- [V] `FP:resources/classes/event_socket.php` `event_socket` singleton: `create($host,$port,$password)`, `request()`, `api()`, `command()`, `async()`, `read_event()`, `add_filter()`, `register_filters()`, `clear_filters()`, `drain()`. Host/port/password from `config.conf` keys `switch.event_socket.*` (or legacy `event_socket.*`); defaults 127.0.0.1:8021 and password **ClueCon**.
- [V] `FP:resources/classes/switch_settings.php` holds `event_socket_ip_address/port/password`, creates an `event_socket` from them.
- [V] Legacy helpers in `FP:resources/switch.php`: `event_socket_create`, `event_socket_request`, `event_socket_request_cmd`.
- [V] Services open their own ESL connections (`active_calls_service.php` reads password from config with default `ClueCon`).
**Weakness**: default password in code. **Lesson** [I]: refuse to start with a default ESL password; ESL bound to loopback/ACL only.

### A9. Background services and websockets

**Service framework** [V] `FP:resources/classes/service.php` abstract class `service` (1467 lines): daemonises (pcntl_fork), pid file in runtime dir (`get_pid_filename`), drops privileges (`posix_setuid/gid`), signals (SIGUSR1/SIGHUP -> `reload_settings()`, SIGUSR2/SIGTERM -> shutdown), syslog logging with levels, CLI options, `run()` abstract. Added 2024-05-31 (`642c0acb7 introduce new service framework`). [V] git log.
- [V] `core/services` app: `v_services` table, UI to list/start/stop/enable services; `core/services/resources/classes/services.php` runs `system("systemctl ...")` / `service ...` / copies unit files to `/etc/systemd/system` with `escapeshellarg` (L625-650, 707). A web request can therefore start/stop daemons; guarded by service permissions [I - guard names not read].
- Unit files per service in each `resources/service/{debian,freebsd}/`.

**Services found** (each `app/*/resources/service/*.php`, small launcher + class in `resources/classes`):
| Service | Role |
|---|---|
| `active_calls` | ESL subscriber to CHANNEL_CREATE/CALLSTATE/DESTROY/PARK/UNPARK/EXECUTE etc.; republishes to websocket server; handles topics view / hangup / eavesdrop |
| `active_conferences` | same for conference events |
| `operator_panel` | agents/calls/conferences panel over websocket (added 2026-03-25 `7503d0eec Operator panel using WebSocket`) |
| `system_status` (`system_dashboard_service`) | CPU/mem/session info pushed to dashboard |
| `event_guard` | ESL subscriber on `sofia::pre_register`, `sofia::register_failure`, custom `event_guard:unblock`; blocks IPs with iptables/nftables/pf classes (`event_guard_iptables.php` uses `exec()` with `escapeshellarg` on chain names), logs to table, allow-lists via access controls/registered/successful-login logs |
| `email_queue`, `fax_queue` | DB queue workers (spawn `email_send`/`fax_send` jobs) |
| `xml_cdr` | inotify (fallback: directory scan) on `<log>/xml_cdr`; imports files, moves failures to `failed/{xml,size,sql}` |
| `websockets` (core) | the WebSocket router; see below |
| `maintenance_service` | referenced in `core/services` service map, but the class is NOT in this repo [?] (looked for `class maintenance_service`; only static `database_maintenance(settings)` / `filesystem_maintenance(settings)` hooks exist on classes: `xml_cdr`, `database_transactions`, `fax_queue`, `voicemail`, `users`, `call_recordings`, `session`) |

**Websocket router** [V]
1. `core/websockets/resources/service/websockets.php` creates `websocket_service` (extends `service`), a hand-written RFC6455 server (`handshake()`, `receive_frame()`, `send()`), default port 8080 (`websocket.port`), host `websocket.host` (127.0.0.1 default). Browsers reach it through a reverse proxy [?: nginx conf not read].
2. Auth: the PHP page creates a token via `subscriber::save_token()`: random name+hash from `token` class, stores a PHP file (var_export of services, token name/hash, time, limit, `domain` name/uuid, user, permissions) in the runtime dir with owner-only permission; the browser opens the WS and sends the name/hash; `authenticate_token()` reads the file, compares with `hash_equals`, applies optional time limit, then the file is removed (single-use). Services get privileged `save_service_token` tokens (can broadcast).
3. After authentication the router looks up the service the client subscribed to and asks its class (`websocket_service_interface::create_filter_chain_for($subscriber)`) for a filter: e.g. active_calls: if `call_active_all` or service -> unfiltered; if `call_active_domain` -> `caller_context_filter([domain_name])`; else `extension_filter` for the user's own extensions; permission_filter strips fields per permission (`PERMISSION_MAP`).
4. Subscribers send topic messages; services (clients of the router) answer.
- [V] ESL events come from the service process (class `base_websocket_system_service` + `event_socket`), never from the browser.
**Strengths**: browsers never get an ESL socket; filter chain by permission per subscriber; single-use tokens; services restart independently. **Weaknesses**: PHP `stream_select` single-process router (scaling limited, [I]); token as files in runtime dir; hangup/eavesdrop handlers validate UUID format and permission but do not check that the channel belongs to the caller's domain (I3).
**Lesson** [I]: FS-ENRS Socket.IO plays the router role. Copy the "per-subscriber filter chain built at auth time from permissions + tenant + extension set" and field-level redaction.

### A10. Scheduled jobs, logging, log viewer

- [V] Maintenance by convention: classes expose `database_maintenance(settings)` / `filesystem_maintenance(settings)`; retention days stored as default settings (`xml_cdr` retention, `database_transactions` retention, call_recordings, session files). Runner service not in repo [?].
- [V] Other periodic work: `app/*/resources/jobs/*.php` (e.g., `call_center_agents.php`, `email_queue.php`, `xml_cdr_extension_backfill.php`, `dnd.php`); invoked by services or cron [?: crontab entries not found in php; grep "cron" hit only language files].
- [V] `FP:resources/classes/logging.php` simple file logger (levels, class/func/line backtrace, flush). Services log to syslog (`service.php` L1036).
- [V] Auth failures -> syslog `LOG_AUTH` (check_auth.php); provision failures syslog; user login/failed in `v_user_logs`.
- [V] `FP:app/log_viewer/log_viewer.php` reads `<switch log>/freeswitch.log*` restricted to an approved glob list (`glob(...freeswitch.log*)`), uses `fpassthru` for download.

### A11. HA / scalability

- [V] `hostname` column used for per-server rows: `v_dialplans.hostname`, `v_gateways.hostname`, `v_sip_profiles.sip_profile_hostname`; directory/dialplan lua selects `(hostname = :hostname or hostname is null)`.
- [V] cache fan-out event `fusion::memcache` / `fusion::file` (A5) so every FS node drops the key.
- [V] directory.lua has `fs_path` option (xml_handler setting `fs_path`): proxy INVITE to the FS node where the extension is registered (load-balancing across nodes); registrations table query.
- [V] `app/switch/resources/scripts/app/servers` Lua app exists (not read in detail) [?]; `grep -l "bdr\|replication"` found nothing relevant in PHP/Lua (only language files). No built-in PG replication logic. Shared PG is the assumption.
- [I] Scale model = N FreeSWITCH nodes + one PG + shared cache via ESL events; single web node.

### A12. Diagram

```mermaid
flowchart LR
  Browser -->|HTTPS| Web[PHP pages<br/>require.php + check_auth.php]
  Browser -->|WSS token| WS[websocket router service]
  Web --> PG[(PostgreSQL<br/>v_* tables)]
  Web -->|ESL cache ops + cmds| FS[FreeSWITCH]
  Web -->|file writes legacy| Conf[(conf/ vars.xml, profiles, gateways)]
  FS -->|xml-handler: configuration,dialplan,directory,languages| Lua[xml_handler Lua]
  Lua --> PG
  Lua <--> Cache[(cache: file or memcache)]
  FS -->|events| Svc[services: active_calls, event_guard, operator_panel, ...]
  Svc <--> WS
  Svc --> PG
  FS -->|CDR xml files / POST| CDR[xml_cdr service / import.php] --> PG
  Svc -->|iptables/nft| FW[firewall]
```

### A13. Three execution paths

**Path 1: admin saves an extension, phone registers**
1. Admin posts `app/extensions/extension_edit.php`; page checks `extension_edit`, `token->validate`, `limit.extensions` count (add).
2. `database->save()` runs transaction; permission `extension_add|edit` checked; row in `v_extensions` (+ `v_extension_users`, `v_extension_settings` children); audit row in `v_database_transactions`.
3. `extension` class deletes `directory:<ext>@<user_context>` (and alias) via `cache->delete` (ESL `memcache delete` + `fusion::` event) [V].
4. Phone sends REGISTER to FS (sofia profile). FS has no static user -> `xml-handler` binding runs `index.lua` -> `directory.lua` (cache miss) -> `select ... from v_extensions ... where domain_uuid ... ` -> XML with password -> FS digest auth; result cached.
5. Registration event `sofia::pre_register`/`register` -> `event_guard` can block failures; registrations visible in `app/registrations` (reads ESL/sofia).

**Path 2: call arrives, dialplan fetch**
1. SIP INVITE on `external` profile -> context `public`. FS asks `dialplan` section with `Caller-Context=public`, `Caller-Destination-Number`.
2. `dialplan.lua`: mode setting; key `dialplan:public` (multiple) or per-destination; on miss selects public dialplans (inbound routes from `app/dialplan_inbound`, rows in `v_dialplans` with `dialplan_context` public, `v_destinations` matches) ordered by `dialplan_order`.
3. Inbound route transfers to `${domain_name}` context (e.g. extension/ring group/ivr); FS asks dialplan again with context=domain; query returns `(domain, '${domain_name}', 'global')` XML which includes the global templates (call_direction, caller id, record...).
4. Bridge to user: FS uses `user/<ext>@<domain>` -> directory lookup again for contact/dial-string (cache) ; CDR written to `<log>/xml_cdr/*.xml` at hangup -> `xml_cdr` service imports.

**Path 3: admin opens active calls**
1. Page `app/active_calls/active_calls.php` requires `call_active_view`; PHP generates a websocket token (file in runtime dir) containing permissions + domain; JS (`resources/javascript/websocket_client.js`) opens WSS and sends token.
2. `websocket_service` authenticates, builds filter chain via `active_calls_service::create_filter_chain_for()` (all / domain / own extensions).
3. Browser sends topic "active calls"; the `active_calls` service (already ESL-connected, filters registered for CHANNEL_* events) replies with its in-memory call list, then pushes live events; payload array lets the subscriber filter chain strip foreign domains.
4. Hangup (`call_active_hangup`) and eavesdrop (`call_active_eavesdrop`) actions run `uuid_kill` / `originate ... &eavesdrop(uuid)` over a separate ESL connection (see J).
Legacy page `app/calls_active/` polls with `calls_exec.php` (HTML post, token, referrer check).

**Lesson summary A** [I]: Strong ideas: declarative module manifest, DB-as-truth + Lua XML + cache invalidation event, central write chokepoint with audit, websocket filter-per-subscriber. Pitfalls: manual cache invalidation, hybrid file/Lua config, globals, no migration versioning.

---------------------------------------------------------------------
## I. MULTI-TENANCY
---------------------------------------------------------------------

### I1. Tenant model

**How it works**
1. Tenant = row in `v_domains` (`domain_uuid`, `domain_parent_uuid`, `domain_name`, `domain_enabled`, `domain_description`). A recursive view `view_domains` gives `level`, `domain_uuid_path`, `domain_name_path` (parent/child hierarchy; new feature). [V]
2. `domain_name` doubles as the SIP realm, the FreeSWITCH directory `<domain name=...>`, and the dialplan context name (`user_context = domain_name`; `${domain_name}` placeholders replaced with the real name when default dialplans are imported: `dialplan::import()` replaces `{v_context}` and `${domain_name}`). [V]
3. Almost every table has `domain_uuid` (nullable: null = global/shared row). `settings->domain_uuid` from session or Host header.
4. Web tenant selection: Host header maps to domain (`require.php`); superadmin/admin with `domain_select` can switch via `?domain_uuid=...&domain_change=true`; `domain_all` allows any, otherwise restricted to own subtree via `view_domains.domain_uuid_path` (the check `:user_domain_uuid = any(domain_uuid_path)`). [V] `FP:resources/require.php`.
5. `domains` class: `session()`, `set()` populate `$_SESSION['domains']`, `upgrade()`, `toggle`, `copy`, `delete`, `find_name_by_uuid`. Creating a domain (domain_edit.php) triggers defaults (default dialplans, groups, settings, menus per domain via each app's `app_defaults.php`/`defaults()` hooks). [V partly; I did not read the whole creation flow]
6. Domain delete cascades over every table that has `domain_uuid` (`domains::delete()` iterates schema from app_config). [V] `FP:resources/classes/domains.php` `delete()` (~L457-685) [content skimmed].

**Source**: `FP:core/domains/app_config.php` (v_domains, permissions `domain_view/add/edit/delete/all/select/profile`), `FP:resources/classes/domains.php`, `FP:core/domains/resources/database/views/domains.php`.

### I2. How xml_handler scopes queries by domain

- [V] directory: `where e.domain_uuid = :domain_uuid` (domain resolved from SIP realm via `v_domains` lowercase match); cache key includes `@domain_name`.
- [V] dialplan: context string = tenant (`dialplan_context` = domain_name); query takes `(call_context, '${domain_name}', 'global')`. Scope is by string context, not domain_uuid, so isolation depends on a call staying in its context. Public context is shared by all tenants (inbound routes of all domains live in `public`, matched by destination number).
- [V] public single mode: UNION `domain_uuid is null` public dialplans (global inbound rules), and domain_enabled filter drops disabled tenants.
- [V] extension variables `export_vars="domain_name,domain_uuid"` and `user_context` set on every call from directory XML; downstream Lua scripts read `domain_name`/`domain_uuid` from session variables (e.g., `eavesdrop.lua` finds channel by `presence_id = extension@domain`).

### I3. Settings, gateways, profiles, limits

**Settings**: `v_default_settings` (global) -> `v_domain_settings` (tenant) -> `v_user_settings`; superadmin edits defaults; domain admin edits domain settings (permission names `domain_setting_*`, `default_setting_*`) [V settings class; permission names not individually read].

**Gateways (trunks)** [V]
- `v_gateways.domain_uuid` nullable, `profile` (sofia profile name, default `external`), `hostname`. Gateway XML name = gateway_uuid (global, not tenant-prefixed).
- UI scoping in `FP:app/gateways/gateways.php` / `gateway_edit.php`: list = `domain_uuid = session domain` OR (if `gateway_domain` permission) `domain_uuid is null`; `gateway_all` shows all domains; users without `gateway_domain` cannot change `domain_uuid` (`gateway_edit.php` L152-154 forces session domain). Defaults: ALL gateway permissions only for superadmin (app_config). So by default tenants do NOT manage trunks; platform admin does and may assign to a domain or to everyone.
- Gateway use: outbound routes bridge to `sofia/gateway/<uuid>/...`; `app_config` destination query builds the choice list from `v_gateways where g.domain_uuid = ${domain_uuid}`.
- Weak: nothing at FS level prevents domain B's dialplan from bridging through a gateway UUID of domain A (it is just a string in dialplan XML written by whoever can edit XML) [I].

**SIP profiles**: global (`v_sip_profiles` has no `domain_uuid` per the sofia.conf.lua query; hostname only); all tenants share `internal`/`external` profiles and ports. [V sofia.conf.lua SQL] Per-tenant profile is only possible by manual admin work. `access_controls` (ACL) are global too (acl.conf.lua).

**Domain limits** [V]
- `app/domain_limits` is only a DASHBOARD WIDGET (`resources/dashboard/domain_limits.php` shows used/remaining for extensions, destinations, ...). No enforcement code there.
- Limits live as settings `limit.extensions`, `limit.devices`, `limit.destinations`, `limit.call_center_queues`, `limit.gateways` etc. in default/domain settings; enforced in UI page code on ADD: `app/extensions/extension_edit.php` L183-184 (`$limit_extensions`, count query), `app/call_centers/call_center_queue_edit.php` L145-153; same for devices, destinations. NOT enforced in `database::save()` or by Lua. Calls per extension: `v_extensions.limit_max` / `limit_destination` emitted into directory variables (concurrent call cap per user via FS `limit` app in the global dialplan template `025_call_limit.xml`). No per-tenant concurrent-call cap, rate cap or minutes quota found [?: searched for `limit` in app_config and lua; not exhaustive].

**Reporting per domain**: CDR page scopes `xml_cdr_domain` vs `xml_cdr_all` (`xml_cdr_inc.php` L44-50, 260, 381-387): without `xml_cdr_all` the SQL is limited to session domain_uuid; users without `xml_cdr_domain` see only their own extensions' calls (L198). [V]

**Superadmin cross-domain**: permissions `*_all` (show=all) and `domain_all`, `domain_select`; group `superadmin`. Per-object pattern: `<x>_view`, `<x>_domain` (act on domain-level/global items), `<x>_all` (all domains). [V pattern in gateways, dialplans (`dialplan_all`, `dialplan_domain`), xml_cdr, groups (`group_domain`, `group_all`, `group_global`)].

### I4. Places where isolation is weak [V unless marked]

1. Shared `public` dialplan context for all tenants and global dialplans (`domain_uuid` null, context `global`) merged into every tenant context: one bad global rule affects all (`dialplan.lua` query). A tenant with `dialplan_edit` plus free XML editing (`app/dialplans/dialplan_xml.php` requires `dialplan_edit`) can run any FreeSWITCH application/XML, including `bridge` via other tenants' gateways or `user/ext@otherdomain`; scoping depends on the admin's discipline [I].
2. Shared sofia profiles/ports/ACL (`v_sip_profiles` no domain; `acl.conf.lua`); registration abuse by one tenant hits all (mitigated by `event_guard`, global).
3. Gateway names are bare UUIDs; null-domain gateways visible to any user with `gateway_domain`.
4. Websocket `active_calls` hangup and eavesdrop handlers (`FP:app/active_calls/resources/classes/active_calls_service.php` `on_hangup` ~L486-545, `on_eavesdrop` ~L557-640) validate permission + UUID syntax (and an anti-injection allowlist for eavesdrop) but contain no check that the target channel belongs to the caller's domain; `domain_name` of the request only forms the originate target `user/<contact>@<domain>`. Compare legacy `app/calls_active/calls_exec.php` which DOES limit commands to channels of the current domain (superadmin exempt) via `$channel_in_domain`. So the newer service path is weaker than the legacy path. [V grep: no 'domain' in hangup body lines]. A tenant user with `call_active_hangup` who learns a foreign channel UUID could kill it (UUIDs are random v4; impact low but real) [I].
5. Eavesdrop feature code `*33<ext>` is a per-domain dialplan (`260_eavesdrop.xml`, context `${domain_name}`); `eavesdrop.lua` finds channel by `presence_id = extension@domain_name` so it is domain-scoped; PIN optional (`pin_number={v_pin_number}`) [V].
6. Tenant resolution by Host header: requests to an unknown host get no domain; `domain_name` stored from DB row (hardening comment) [V].
7. Per-page SQL: each page must add `domain_uuid` in WHERE by hand (`where domain_uuid = :domain_uuid` + `or domain_uuid is null`); `database::save()` checks permission names but does not force `domain_uuid` equality for update/delete of an existing UUID [I: I read permission checks and structure, did not trace every update path; verify before relying].
8. Domain rename rewrites files and strings (domain_edit L590-605) - tenant name is both identity and key (cache keys, dialplan contexts, recordings dir), so rename is risky [V].

**Lesson for FS-ENRS (I)** [I]
- Use an immutable `tenant_id` as identity (in FS-ENRS an integer, `tenants.id SERIAL`; corrected 2026-12-24) and a separate mutable `domain_name`/context. FusionPBX uses domain_name for identity; renames are painful.
- Enforce `tenant_id` in one place (repository/DB layer or Postgres row-level security), not in each page. Add RLS or a mandatory scope wrapper; add tests that every query on tenant tables includes tenant.
- Make live-call actions (hangup/eavesdrop/barge/transfer) look up the channel's `domain_uuid` / context before acting (channel var `domain_uuid` is exported in directory XML) - FusionPBX's newer websocket path misses this.
- Separate "platform trunks" from tenant trunks explicitly (owner column + visibility flag) and namespace gateway names with tenant id.
- Do real quota enforcement in the API layer and in Lua (concurrent calls per tenant) - FusionPBX only counts rows in UI.
- Disabled-tenant kill switch evaluated at the XML handler query (copy `domain_enabled` use).

---------------------------------------------------------------------
## J. SECURITY / ADMIN
---------------------------------------------------------------------

### J1. Groups, permissions, levels

**How it works**
1. Tables: `v_groups` (`group_uuid`, `domain_uuid` null=global, `group_name`, `group_protected`, `group_level`, description), `v_group_permissions` (`group_permission_uuid`, `domain_uuid`, `permission_name`, `permission_protected`, `permission_assigned`, `group_name`, `group_uuid`), `v_user_groups` (user -> group, with domain_uuid) . [V `FP:core/groups/app_config.php`]
2. Default groups and levels [V `FP:core/groups/app_defaults.php`, `groups.php::defaults()`]: superadmin 80, admin 50, user 30, agent 20, fax/public 10 (`fax` shown at 20 in `defaults()`; the exact fax/public mapping differs by code path - [?]). Custom groups default to 10.
3. Permission names are declared in each `app_config.php` (`permissions[].name` + default `groups[]`); at upgrade, `core/groups` `permissions` default rows written into `v_group_permissions` with `group_name`. Naming convention `<noun>_<verb>` (`_view/_add/_edit/_delete`) plus scope suffix `_domain` / `_all` / `_global` and special ones (`domain_select`, `call_active_eavesdrop`, `api_key`).
4. Check: `permission_exists($name)` (`FP:resources/functions.php` L481) -> `permissions::new($database,$domain_uuid,$user_uuid)->exists()`. `permissions` loads user groups (`groups::assigned()`), then `select distinct permission_name from v_group_permissions where (domain_uuid = :d or domain_uuid is null) and group_name in (...) and permission_assigned = 'true'`; result cached in `$_SESSION['permissions']` (so permission changes take effect on next login/session refresh [I]).
5. Also `if_group('superadmin')` string checks in code (e.g., `calls_exec.php`, `user_edit.php`).
6. Escalation controls: `group_edit.php` caps new/edited group level at the editor's own `$_SESSION['user']['group_level']`; `user_edit.php` L672 and L1396 only allow assigning groups with level lower than own (or ones the user already belongs to); `user_edit.php` L239-243 only a superadmin may edit a superadmin account; protected groups (`group_protected`) cannot have permissions edited by `core/groups/resources/classes/permission.php` L99-111, 185-195.

**Strengths**: simple RBAC, fine-grained names, per-domain group overrides, level-based escalation guard, protected defaults.
**Weaknesses**: permission names are stringly and scattered; no negative permissions; superadmin = everything including raw XML/command-ish features; permission cache in session; group levels only guard group/user admin screens, not other privileged actions [I].
**Lesson** [I]: copy `<noun>_<verb>[_domain|_all]` naming and "level cap on assignment". FS-ENRS role table should have a numeric level and forbid assigning roles above own level.

### J2. Authentication

- [V] `FP:core/authentication/resources/classes/authentication.php` `validate()`: methods list from setting `authentication.methods` (e.g., database, ldap, totp, email, passkey); runs each plugin in order, every plugin must authorize (multi-factor chain); remember-me short-circuits; passkey-only mode (setting `login.passkey_enabled`, 300 s window).
- [V] Plugins dir: `plugins/database.php`, `ldap.php`, `totp.php`, `email.php`, `passkey.php` (WebAuthn style).
- [V] `database.php` plugin: user lookup by `lower(username)` or email in `v_users` joined to `v_domains`; unique-username mode global vs per-domain (`users_unique` setting); `password_verify` for bcrypt-style hashes; legacy branch compares md5(salt+password) and upgrades to `password_hash` on success (L289-296, L374-375). Only `user_type = default|null` and `user_enabled`.
- [V] Remember-me `FP:resources/classes/remember_me.php`: cookie `selector:validator`; validator stored hashed (`password_hash`) in `v_user_logs.remember_validator`; rotation on use (`rotate_token`); enabled via setting `login.remember_me`.
- [V] CSRF `FP:resources/classes/token.php` `create($key)` generates `name` and `hash` (hmac with random bytes) per page key and stores in session; `validate($key)` uses `hash_equals`; `same_origin()` helper; bounded unvalidated tokens per key. Pages call `$token->validate('/path/page.php')` before POST actions.
- [V] Session: cookie flags configurable (`session.cookie_secure|httponly|samesite`), id rotation every 900 s, UA fingerprint, destroy on mismatch; open-redirect check on redirect_path; log injection stripped from syslog usernames (recent hardening comments in code).
- [V] `app/event_guard` brute-force: see J7.

### J3. API keys

- [V] `v_users.api_key` column (declared in `core/users/app_config.php` ~L261) + permission `api_key` (view/rotate).
- [V] Any page behind `check_auth.php` accepts `$_REQUEST['key']` (query string or POST); if length > 30 the database plugin logs in as that user: `select ... where u.api_key = :api_key` and `hash_equals` (L193-198, 262-285). Session is then created like a normal login.
- Weak: key stored in plain text in DB (compared with `hash_equals` against stored value, not a hash); key in URL query lands in web server/proxy logs; one key = full user permissions, no scopes, no expiry, no per-key audit, [V by absence in `database.php` plugin; I did not search for expiry elsewhere].
- Lesson [I]: store only a hash of API keys, show once, scope + expiry, header-only (never query string), per-key last-used log.

### J4. Machine endpoints authentication

- [V] CDR import `FP:app/xml_cdr/xml_cdr_import.php`: `$no_session = true`; allowed only when request IP is inside setting `cdr.cidr` (if set); no credential check beyond CIDR (the FS config has optional `cred`) [I: whether web server enforces basic auth was not checked]. `$xml_cdr->post()` + `read_files()`.
- [V] Provisioning `FP:app/provision/index.php`: optional HTTP Basic or Digest auth with nonce table (`nonces[...]` expire) per provision settings (`http_auth_type`, `http_auth_username/password`), plus CIDR/ACL; failures to syslog. Device config served by MAC; contains SIP passwords [I].
- [V] Global CIDR gate for all pages: `resources/cidr.php` (`require.php` includes it unless `$no_cidr`).
- [V] Directory xml_handler trusts FS (loopback). Websocket router bound to config host; token files.

### J5. Features that run commands (risk surface)

[V] searched `exec|shell_exec|system(|passthru|popen|proc_open` in app/core: hits include `event_guard_*` (iptables/nft/pf), `core/services` (systemctl), `app/system/resources/classes/*_system_information.php` (read system info), `fax_*`/`email_*` jobs, `*_imports.php`, `waveform.php` (audio tools), `ivr_menu_edit`, `recordings`, `music_on_hold`, `log_viewer`, `app/switch/sounds.php`, `dialplan_xml.php`.
- [V] No generic "command shell / PHP editor" app in this tree: `app/exec`, `app/command` etc. do not exist (`ls app | grep exec` empty). Older versions had them (removed here) [?: not verified by history].
- [V] FreeSWITCH API from UI input:
  - `app/calls_active/calls_exec.php` (hangup/eavesdrop/transfer by uuid) - permission `call_active_view` + action-specific permission, token, HTTP_REFERER check, UUID syntax check, domain check for non-superadmin.
  - `app/call_centers/cmd.php`, `app/devices/cmd.php` (devices: sends `sofia profile ... flush_inbound_reg` / notify check-sync style commands from validated parameters [?: only listed]), `app/conferences_active/conference_exec.php`, `app/fifo_list/fifo_exec.php`, `app/call_center_active/call_center_exec.php`, `app/click_to_call/click_to_call.php` (originate from form fields), `app/basic_operator_panel/exec.php`, `app/access_controls/access_controls_reload.php`.
  - `app/sip_status`, `app/modules` (load/unload module) with permissions `module_edit` etc.; `core/services` start/stop with service permissions. [?: guard names inside not enumerated]
- [V] Raw XML dialplan editor `app/dialplans/dialplan_xml.php` requires `dialplan_edit` (and `dialplan_all`/`dialplan_domain` for scope): a tenant admin with this can author XML that runs any FS application (e.g., `system`, `lua`, `bridge`, `set` ) - effectively remote command execution on the switch for whoever holds `dialplan_edit`. [I from XML editor existence; dialplans default permission group not verified - check `app/dialplans/app_config.php`].
- [V] Active calls websocket eavesdrop builds the originate command from request fields; it applies strict allowlists (UUID regex, contact `[0-9A-Za-z*#+._-]`, CID number `[0-9*#+]`, CID name unicode letters/digits `. _ -`) to prevent injection. Good pattern.
- [V] `event_guard_*` shell calls: IP validated, chain names `escapeshellarg`.

### J6. Secrets and storage

- [V] `config.conf` (file, outside web root by default `/etc/fusionpbx/config.conf`) holds DB credentials and ESL password; `service::set_config_file('/etc/fusionpbx/config.conf')`.
- [V] ESL password default `ClueCon` fallback in `event_socket.php` and `active_calls_service.php` when config missing.
- [V] SIP passwords: `v_extensions.password` plain text (needed for digest) and `v_gateways.password` plain text; also emitted into XML cache and gateway XML files on disk (`save_gateway_xml`). Voicemail passwords `v_voicemails.voicemail_password` plain [?: column not opened]. User passwords hashed (`password_hash`). Remember-me validator hashed. API keys plain.
- [V] Websocket token files are `var_export` PHP files written with owner-only permission (comment L~1000) in runtime dir.

### J7. Audit, brute-force, ACL

- [V] Audit: `v_database_transactions` (A3) and `v_user_logs` (login/logout/failed, `core/user_logs`; `user_logs::add()` called on session rotation and login). Logs are per domain_uuid; retention by maintenance. Optional (app can be absent), superadmin could be uninstalled/disabled? [I - `database_transactions` is toggled by presence of the app dir only; no protection against admin deleting rows via `database_transaction_delete` permission (declared in app_config)].
- [V] `FP:app/event_guard`: service listens for `sofia::pre_register`, `sofia::register_failure` (and `event_guard:unblock` custom event); counts failures per IP using `v_event_guard_logs` [table name inferred - ?]; blocks via `event_guard_iptables|nftables|pf` classes chosen by setting `system.firewall_name`; skips IPs that are allow-listed in access controls, have a recent successful login in `v_user_logs`, or are currently registered (`allow_access_control`, `allow_user_log_success`, `allow_registered`); sanitises event values before logging. 
- [V] `FP:app/access_controls`: `v_access_controls` + `v_access_control_nodes`, served to FreeSWITCH by `configuration/acl.conf.lua`; reload via `access_controls_reload.php` (ESL `reloadacl`); import/export files. Nodes global (not per domain). Extension-level `auth_acl` and `cidr` in directory XML.

### J8. Patterns FS-ENRS should avoid (each backed by a [V] fact)

1. Plain-text API key in DB and accepted via `?key=` query string: `core/authentication/.../database.php` L193-285 and `v_users.api_key`. Store hash, header-only, scoped, expiring.
2. Default ESL password `ClueCon` fallback in code: `resources/classes/event_socket.php` L489, `active_calls_service.php` L520. Fail closed if unset.
3. Web UI paths that let tenant staff author raw dialplan XML (`app/dialplans/dialplan_xml.php`, guard `dialplan_edit`): arbitrary FS apps. FS-ENRS should generate XML only from structured, validated models (IVR designer nodes -> whitelisted actions) and keep raw XML editing platform-admin only with audit.
4. Live-call actions without tenant check in the newer service: `active_calls_service.php` hangup/eavesdrop have permission + UUID syntax only; the older `calls_exec.php` had the domain check. Always check channel ownership.
5. Superadmin bypass via string checks scattered in pages (`if_group('superadmin')` in `calls_exec.php`, `user_edit.php`) instead of a single policy layer; no separate audit of "acting as another domain". FS-ENRS: one `can(user, action, tenant)` function and log tenant-switch events.
6. Tenant identity = mutable domain_name (cache keys, contexts, directories, rename rewrites files `domain_edit.php` L590-605).
7. Dual config sources (disk XML via `save_gateway_xml()` and Lua `sofia.conf.lua`) -> drift and secret sprawl in files.
8. Quotas enforced only in UI page code (`extension_edit.php`, `call_center_queue_edit.php`), not in the write chokepoint. FS-ENRS API/DB must enforce.
9. Global, shared SIP profile, ACL and `public` context across tenants; plan per-tenant limits and dedicated inbound ports/profiles for large tenants.
10. Manual cache invalidation lists (`extension.php`, `dialplan.php`, `switch.php::remove_config_from_cache`).
11. CDR import protected only by CIDR (`xml_cdr_import.php`) - add shared secret/mTLS.
12. Audit optional and post-commit (`database.php` L3367 `file_exists(.../database_transactions/app_config.php)`) - make audit mandatory and in the same DB transaction.
13. Permission cache in session without invalidation on role change - FS-ENRS JWT should carry a role version, check on refresh.

### J9. Patterns worth adopting [I]
- Permission names `<noun>_<verb>` with `_domain`/`_all` scopes and per-module default grants.
- Level-capped role assignment (user can only grant roles below own level).
- Auth plugin chain with MFA (TOTP/email/passkey), remember-me selector/validator, session id rotation, UA fingerprint.
- Per-form CSRF tokens (not needed for SPA+JWT, but the single-use WS token pattern is useful for Socket.IO auth).
- Event guard: block IPs on `sofia::register_failure`/`pre_register`, with allow-lists for registered/known-good IPs and sanitised event data; choose iptables/nft/pf adapter.
- Allowlist regex sanitising before assembling any FreeSWITCH command string (as in eavesdrop handler).
- Retention hooks per module (`database_maintenance(settings)`), default retention as settings.

---------------------------------------------------------------------

## Part 2 — Area B (PBX routing)


Evidence marks: [V] verified in source, [I] my interpretation, [?] not verified. Paths: `FP:` = FusionPBX clone, `EN:` = FS-ENRS worktree (main 9b8c512).
All FusionPBX statements are behaviour descriptions in my own words; no code copied.

---------------------------------------------------------------------
### 0. The big picture in 10 lines
1. [V] FreeSWITCH asks FusionPBX for XML on demand. `FP:app/switch/resources/conf/autoload_configs/lua.conf.xml` sets one xml-handler script (`app.lua xml_handler`) bound to four sections: configuration, dialplan, directory, languages. No dialplan files are written for normal routing.
2. [V] Dialplan = rows in `v_dialplans` (+ optional `v_dialplan_details`). The final XML string of each "extension" is stored in `v_dialplans.dialplan_xml`. At call time Lua concatenates those strings for the context, sorted by `dialplan_order`.
3. [V] Users/phones (SIP auth, per-user variables) come from the `directory` section, built from `v_extensions` (+ voicemail, extension_settings).
4. [V] Trunks (gateways) and SIP profiles come from the `configuration` section `sofia.conf`, built from `v_gateways`, `v_sip_profiles`, `v_sip_profile_settings`, `v_sofia_global_settings`.
5. [V] Everything is cached (memcache module or file) and the PHP UI deletes the cache key on save. Rule: "save row -> rebuild dialplan_xml -> delete cache key".
6. [V] Most "features" are NOT dialplan rows per user. They are a few shared global templates plus per-user variables in the directory (forward, DND, follow-me flag, toll_allow ...) read with `user_data` at call time.
7. [V] Complex runtime logic (ring groups, follow me, call block, failure handling, toll allow, intercept) is Lua that queries PostgreSQL during the call.
8. [V] Order is the whole control flow: low `dialplan_order` runs first; `continue="true"` entries are "pre-processing" (set variables), `continue="false"` entries are terminal routes.
9. [I] The strength is one data model for everything; the weakness is that the same data model is also a raw XML editor (users can edit `dialplan_xml`), and the XML is generated by a 400-line state machine in PHP.
10. [I] FS-ENRS should copy the "data -> generated XML -> cache/reload" discipline and the "thin dialplan stub + Lua/Node runtime for dynamic parts" split, but with typed route tables, not a generic condition/action table.

---------------------------------------------------------------------
### 1. Dialplan data model and generation

#### How it works (flow)
1. Admin saves an app form (extension, ring group, destination, outbound route, time condition ...). The app builds a `dialplans` array (header + `dialplan_details` rows) and `database->save`s it.
2. `dialplan->xml()` is called with `source="details"`, `destination="database"`, `uuid=<dialplan_uuid>`. It joins `v_dialplans` + `v_dialplan_details`, renders the XML, and writes it back to `v_dialplans.dialplan_xml`.
3. The app calls `cache->delete("dialplan:<context>")`.
4. FreeSWITCH needs a context: mod_lua runs `xml_handler` -> `dialplan/dialplan.lua`. It reads the cache key `dialplan:<call_context>`; on miss it selects `dialplan_xml` for the context, ordered by `dialplan_order`, wraps it into `<document><section name="dialplan"><context name=...>`, stores it in cache.
5. FreeSWITCH executes extensions top to bottom per the `continue` / `break` rules.

#### Source
- [V] `FP:app/dialplans/app_config.php` schema. Table `v_dialplans`: `dialplan_uuid, domain_uuid (null = global), app_uuid, hostname, dialplan_context, dialplan_name, dialplan_number, dialplan_destination, dialplan_continue, dialplan_xml, dialplan_order, dialplan_enabled, dialplan_description`. Table `v_dialplan_details`: `dialplan_detail_uuid, dialplan_uuid, dialplan_detail_tag, dialplan_detail_type, dialplan_detail_data, dialplan_detail_break, dialplan_detail_inline, dialplan_detail_group, dialplan_detail_order, dialplan_detail_enabled`. Cache key declared in the same file: `dialplan.${dialplan_context}`.
- [V] Meaning of columns. `dialplan_detail_tag` is one of condition / regex / action / anti-action. `dialplan_detail_type` is the condition field (for condition/regex) or the FreeSWITCH application (for action). `dialplan_detail_data` is the expression or the application data. `dialplan_detail_group` groups one condition with its actions (so an extension can hold several condition blocks); `dialplan_detail_order` orders inside a group; `dialplan_detail_break` and `dialplan_detail_inline` map to the XML attributes of the same name.
- [V] `FP:app/dialplans/resources/classes/dialplan.php`
  - `dialplan::xml()` (line ~627): two sources. `source="dialplans"` re-reads stored XML; `source="details"` renders from details. SQL sort: `dialplan_order`, name, uuid, `detail_group`, then tag priority (condition 0, regex 1, action 2, anti-action 3), then `detail_order`.
  - Renderer rules seen: time-type fields (`hour, minute, minute-of-day, mday, mweek, mon, time-of-day, yday, year, wday, week, date-time`) are merged into ONE `<condition>` as attributes instead of `field/expression`; `$$` in data becomes `$`; in a public-context dialplan the first action of each group is preceded by auto-injected actions that export `call_direction=inbound` and set `domain_uuid` / `domain_name`.
  - `dialplan::import($domains)` (line ~167): globs `app/*/*/resources/switch/conf/dialplan/*.xml` (stock templates), replaces `{v_context}` and `{v_pin_number}`, converts to details rows, inserts once per domain unless the template's `app_uuid` already exists. Template attributes: `name, number, context, continue, global, enabled, order, app_uuid, destination, description`. If `global="true"` the row gets `domain_uuid` null. `${domain_name}` in the context attribute is replaced with the real domain.
  - `dialplan::defaults()` (line ~1052): runs import for all domains, patches a few legacy orders (cidlookup 980->870, call_screen 990->880, local_extension 999->890), then regenerates `dialplan_xml` where it is empty.
  - `dialplan::outbound_routes($destination_number)` (line ~457): reads all rows with `app_uuid = 8c914ec3-9fc0-8ab5-4cda-6c9288bdc9a3` (outbound routes) and matches the number in PHP (used by the UI/click-to-call style callers, not by FreeSWITCH).
  - Also `delete`, `delete_details`, `toggle`, `copy`.
- [V] `FP:app/switch/resources/scripts/app/xml_handler/index.lua`: pulls from FreeSWITCH params `Caller-Context` (becomes `call_context`), `Caller-Destination-Number`, `Hunt-Context` (overrides context), `variable_sip_to_user`, `variable_sip_req_user`, `domain`/`variable_domain_name`.
- [V] `FP:app/switch/resources/scripts/app/xml_handler/resources/scripts/dialplan/dialplan.lua`:
  - Two default settings drive it: `dialplan/destination` (which number field to use: destination_number, sip_to_user or sip_req_user) and `destinations/dialplan_mode` (`multiple` default, or `single`). Both cached (`dialplan:destination`, `dialplan:mode`).
  - Context normalisation: `public`, `public@x` and `x.public` are all treated as the public context.
  - Cache key `dialplan:<call_context>`; in public + single mode the key adds the destination number (`dialplan:public:<number>`).
  - Query for NON-public contexts: rows where `dialplan_context` is the call context OR the literal `${domain_name}` OR `global`, AND (`hostname` = this switch OR null) AND `dialplan_enabled`, order by `dialplan_order`. For public or `@` contexts: exact context match only.
  - Query for public + `single` mode: first finds the `v_destinations` row(s) whose number (with prefix / area code / trunk-prefix / `+` variants) equals the dialed number, takes their `dialplan_uuid`, plus all global public rows (`domain_uuid` null); order by `dialplan_order`. This avoids loading thousands of DID rows per call.
  - If nothing found in single mode, appends a built-in "not-found" extension that logs and sets `call_direction=inbound`.
  - XML result is cached with `expire["dialplan"]`.
- [V] Cache layer: `FP:resources/classes/cache.php` (`get, set, delete, flush`) and Lua `FP:app/switch/resources/scripts/resources/functions/cache.lua`. Backends: `memcache` (FreeSWITCH mod_memcache via ESL `memcache set/delete`, plus a custom event `fusion::memcache` so other switches in a cluster delete too) or `file`. `:` in keys is changed to `.`.

#### Contexts and ordering (concept)
- [V] Context = the domain name for each tenant (extension rows get `user_context` = domain name; template contexts use `${domain_name}`). `public` is the context for calls arriving on the external SIP profile. `global` is a shared pseudo-context included into every domain's context by the SQL above.
- [V] Typical order bands from stock templates (file name prefix = `dialplan_order`): 10-85 pre-processing (user_exists, caller details, call direction, call_block, recording, caller id, hold music, `continue=true`); 200-570 feature codes (`*xx`) which are terminal; 490-520 DND / call forward / follow-me; 890 `local_extension` (bridge to the extension, terminal behaviour via `continue_on_fail`); 895 forward-no-answer; 900 voicemail; 999 public "not-found". Outbound routes default to order 300 (their `call_direction-outbound` helper row uses order 22). Inbound DID routes default to destination_order 100; ring groups use 101.
- [V] Examples: `010_user_exists.xml` copies ~20 per-user directory variables into channel variables (forward_*, follow_me_enabled, do_not_disturb, call_timeout, missed_call_*, toll_allow, call_screen_enabled, user_record, limit_max) using `user_data`. `035_call_direction.xml` sets `call_direction=local` if none is set. `890_local_extension.xml` applies a per-extension call limit, stores call-return / last-dial hashes, sets `continue_on_fail=true`, bridges to `user/<number>@<domain>` and then runs `app.lua failure_handler`.

#### Strengths
- [I] One consistent store; every feature (even time conditions) is a dialplan row, so the admin "Dialplan Manager" can show, reorder, disable and clone anything.
- [I] Cache + targeted invalidation keeps per-call DB cost near zero; single-mode public lookup scales to large DID counts.
- [I] `global`/`${domain_name}` templates mean one feature definition serves all tenants; stock templates are re-importable (idempotent by `app_uuid`).
- [I] Hostname column allows per-switch rows in a multi-node cluster.

#### Weaknesses / risks
- [V] Two sources of truth for the same route: details rows AND `dialplan_xml`. UI edits of raw XML (`dialplan_xml` permission) can diverge from details; `xml()` regenerates from details and overwrites.
- [V] The renderer is a long string state machine (open/close tags tracked in flags); fragile for new constructs. Attribute values go in by string concatenation with ad-hoc sanitising elsewhere (several apps strip `<>"'&` from names).
- [I] Order is a free integer; two features at the same order sort by name/uuid, so behaviour depends on naming. Debugging "which row won" needs a XML viewer (`dialplan_xml.php`).
- [V] Cache invalidation is by key per context; forgetting a delete leaves stale routes for up to the expiry (default expiry set in config; `expire["dialplan"]`).

#### Lesson for FS-ENRS [I]
- Keep ONE source of truth (typed rows) and ONE pure generator. Do not store hand-editable XML next to it.
- Keep explicit, documented order bands (pre-process / security policy / features / local extension / fallback) as constants in code, not user-entered numbers, for system routes.
- Keep a "cache key per context + invalidate on save" mechanism if xml_curl mode is ever used; for file mode, keep the existing atomic write + reloadxml.

---------------------------------------------------------------------
### 2. Inbound: destinations (DIDs) and dialplan_inbound

#### How it works
1. Admin opens Destinations (type `inbound`, `outbound` or `local`) and fills: number (with optional prefix, area code, trunk prefix), context (default `public`), optional caller-ID conditions, one or more actions, plus options (record, hold music, distinctive ring, ringback, accountcode, caller-ID name prefix, fax, emergency flag).
2. `destination_edit.php` converts the number to a regex with `destinations::to_regex` (handles `N`,`X`,`Z` digit shorthand, optional `+`, prefix and trunk prefix variants), builds the dialplan array and the full `dialplan_xml` string, saves `v_destinations` + `v_dialplans` (+ details only when default setting `destinations/dialplan_details` is on).
3. It deletes cache `dialplan:<context>` (multiple mode) or `dialplan:<context>:<number variants>` (single mode).
4. At call time the public context contains that DID extension; condition on the destination field matches, sets `call_direction=inbound`, `domain_uuid`, `domain_name` and runs the chosen action (transfer to extension / IVR / ring group / bridge / voicemail ...).

#### Source
- [V] `FP:app/destinations/app_config.php` -> table `v_destinations`: `destination_uuid, domain_uuid, dialplan_uuid, fax_uuid, user_uuid, group_uuid, provider_uuid, destination_type (inbound/outbound/local), destination_prefix, destination_trunk_prefix, destination_area_code, destination_number, destination_number_regex, destination_caller_id_name, destination_caller_id_number, destination_cid_name_prefix, destination_context, destination_record, destination_hold_music, destination_distinctive_ring, destination_ringback, destination_accountcode, destination_type_voice, destination_type_fax, destination_type_emergency, destination_type_text, destination_conditions, destination_actions, destination_app, destination_data, destination_alternate_app, destination_alternate_data, destination_order, destination_enabled, destination_description, destination_email`. Actions and conditions are stored as serialised lists (`destination_actions`, `destination_conditions`) plus legacy single `destination_app/data`.
- [V] `FP:app/destinations/destination_edit.php`: sets dialplan `app_uuid` = `c03b422e-...` for inbound and `b5242951-...` for local; `dialplan_context` = `destination_context`; `dialplan_order` = `destination_order` (default 100). Caller-ID conditions: for each condition (field `caller_id_number` exact, or `caller_id_number_prefix`) an extra condition block is emitted BEFORE the main one, with `regex all` combining the number match and the caller match, so "calls to DID X from number Y go to action Z" is evaluated first, then the default action. Options render as actions: caller-ID name prefix (`effective_caller_id_name=<prefix>#${caller_id_name}`), recording (path by domain/year/month/day, stereo, `record_session`), hold music export, `sip_h_Alert-Info` export for distinctive ring, ringback / transfer_ringback, accountcode, fax detection (`tone_detect fax 1100` then `execute_on_tone_detect=transfer <fax ext>`). If an action is `bridge` it adds `presence_id`, `hangup_after_bridge`, `continue_on_fail`; if `phrase`, it adds `answer`.
- [V] `FP:app/destinations/resources/classes/destinations.php`: `to_regex`, `valid($app:data)` (whitelist: an action is accepted only if it exists in the list of registered destination targets collected from all apps' `destinations` config), `get/all/select` (feeds the action drop-downs from every app), `get_destinations`, `destination_summary`.
- [V] Registry pattern: each app's `app_config.php` declares `$apps[$x]['destinations'][$y]` with `type, label, sql, where, order_by, field map, select_label`; the Destination UI lists those as selectable targets (e.g. dialplans, bridges). [I] This "targets registry" is a reusable idea.
- [V] `FP:app/dialplan_inbound/dialplan_inbound_add.php`: older/simple "Inbound Route" wizard. Builds a dialplan in context `public` (`app_uuid c03b422e...`, order from `public_order`), two optional conditions, optional actions (accountcode, carrier, `limit hash <domain> inbound <n>`, caller-ID prefix, fax/tone detect, answer) and two target actions; then `dialplan->xml()` and `cache->delete("dialplan:public")`. Also links the new dialplan to an existing destination row.
- [V] `FP:app/switch/resources/scripts/app/is_local/index.lua`: for an outbound dial, checks whether the number is one of OUR inbound destinations (`v_destinations` where type inbound, enabled, any prefix variant) and, if yes, caches the result 3600 s and routes it back into the right context instead of out the trunk (hairpin avoidance).

#### Strengths
- [I] DID -> action list is generic (any registered target), validated against a whitelist; caller-ID conditions give simple "VIP number" routing without hand XML.
- [I] Single mode + per-number cache key is a good scale answer.

#### Weaknesses / risks
- [V] Destination form code is 2400 lines and writes two representations; options like recording are baked into the DID's XML (changes require a re-save of that DID).
- [I] Public context routes have no hard tenant boundary other than the injected `domain_uuid`/`domain_name` actions; the 404 handler is a global fallback.

#### Lesson for FS-ENRS [I]
- Model "Inbound route" as one row: match (number pattern, optional caller condition list), options (record, MOH, accountcode), action list (typed targets: extension, IVR, queue, ring group, voicemail, hangup), order, enabled. Generator renders it.
- Keep a targets registry (what can be picked as a destination) so IVR designer, FS-CC queues, extensions and ENS/ERS numbers all show up in one picker with validation.
- Provide the "is this number ours" hairpin check for outbound calls to own DIDs.

---------------------------------------------------------------------
### 3. Outbound, gateways, SIP profiles

#### How it works: outbound call
1. A registered extension dials a number. SIP profile puts the call into the extension's `user_context` (the domain name).
2. Pre-processing rows run (user_exists sets `user_exists`, `call_direction` etc.).
3. Outbound route rows (order ~300, context = domain) have conditions: `${user_exists}` = false, `${call_direction}` empty (so internal-only calls are not re-routed) and `destination_number` matches the route's regex; an optional `${toll_allow}` regex condition restricts who may use the route.
4. Actions: set `call_direction=outbound`, caller-ID from `outbound_caller_id_*` (or emergency IDs for 911/933 plus `app.lua emergency`), `hangup_after_bridge`, `continue_on_fail=<list of hangup cause codes>`, optional `limit` (`hash <domain> outbound ${limit_max} !USER_BUSY`), optional `pin_number.lua`, then one or up to three `bridge` actions: `sofia/gateway/<gateway_uuid>/<prefix>$1`.
5. If gateway 1 fails with a cause in `continue_on_fail`, FreeSWITCH continues to the next action in the same extension: bridge to gateway 2, then gateway 3 (failover by ordered bridge actions).
6. Result: call leaves via the trunk.

#### Source: outbound routes
- [V] `FP:app/dialplan_outbound/dialplan_outbound_add.php` ("Outbound Route" wizard; app_uuid `8c914ec3-9fc0-8ab5-4cda-6c9288bdc9a3`). Inputs: `dialplan_expression` (one regex per line, with built-in presets such as 7/8/9/10/11 digits, NANP, 011 international, 12-20 digit international, N11 codes, emergency), `prefix_number` (digits prepended on the trunk), `gateway`, `gateway_2`, `gateway_3`, `limit`, `accountcode`, `toll_allow`, `dialplan_order` (default 300), enabled, description.
- [V] Each gateway choice is typed by its string: UUID:name = SIP gateway; `bridge:...` = a saved bridge string; `enum...`; `freetdm...`; `transfer:...`; `xmpp...`. For SIP gateway the dial string is `sofia/gateway/<uuid>/<prefix>$1`. For emergency regex it dials a fixed test number in the "test" case.
- [V] Failover is ordered: bridge for gateway 1, then (if set) gateway 2, then gateway 3, in the same extension. `continue_on_fail` carries a list of Q.850/SIP cause numbers (1,2,3,6,18,21,27,28,31,34,38,41,42,44,58,88,111,403,501,602,607,809). There is no health check or weighting; failover only happens after a failed attempt.
- [V] Gateway ownership check: unless permission `outbound_route_any_gateway`, the posted gateway UUIDs must belong to the current domain (query on `v_gateways`).
- [V] Save flow: `database->save`, `dialplan->xml()` for the route and for the helper `call_direction-outbound` row, `cache->delete("dialplan:<context>")`.
- [V] `FP:app/switch/resources/scripts/resources/functions/route_to_bridge` (used by ring groups / follow me when `external_route = bridge`): evaluates the outbound-route rows in Lua for a given number and returns the bridge string, so features that need to dial external numbers reuse the same outbound routes. Default is `loopback/<number>` which re-enters the dialplan. [?] I did not open the function file itself, only its callers (`app/ring_groups/index.lua`, `app/follow_me/index.lua`).

#### Source: gateways
- [V] `FP:app/gateways/app_config.php` table `v_gateways`: `gateway_uuid, domain_uuid (null = global), gateway (name), username, password, distinct_to, auth_username, realm, from_user, from_domain, proxy, register_proxy, outbound_proxy, expire_seconds, register, register_transport, contact_params, retry_seconds, extension, ping, ping_min, ping_max, contact_in_ping, caller_id_in_from, supress_cng, sip_cid_type, codec_prefs, channels, extension_in_contact, context, profile, hostname, enabled, description`.
- [V] Two delivery paths exist:
  1. DB-served: `FP:app/switch/resources/scripts/app/xml_handler/resources/scripts/configuration/sofia.conf.lua` builds the whole `sofia.conf` (global_settings, profiles, per-profile gateways named by lower-case `gateway_uuid`). Cache key `<hostname>:configuration:sofia.conf`, default expire 3600. Gateways are filtered by `profile`, `enabled`, hostname.
  2. File-based (legacy, only if default setting `switch/sip_profiles` directory is set): `save_gateway_xml()` in `FP:resources/switch.php` writes one `v_<uuid>.xml` per gateway into `<sip_profiles>/<profile>/`, deleting old ones first.
- [V] `FP:app/gateways/gateway_edit.php` on save: validates `profile` against a safe-name pattern, saves, deletes the xml file if disabled, runs `save_gateway_xml()`, deletes cache `<hostname>:configuration:sofia.conf`, then ESL `sofia profile external rescan`.
- [V] `FP:app/gateways/resources/classes/gateways.php`: `start()` runs ESL `sofia profile <profile> startgw <uuid>`; `stop()` runs `killgw`; `delete()` also kills the gateway and rescans each affected profile; `copy()` rescans. A safe-profile check (`is_safe_profile`) guards the profile name inserted into the ESL command.
- [V] Gateway scope: `domain_uuid` null = global trunk usable by all (needs `gateway_all` / `outbound_route_any_gateway`); otherwise domain-owned.

#### Source: SIP profiles and global settings
- [V] `FP:app/sip_profiles/app_config.php`: `v_sip_profiles` (`sip_profile_uuid, sip_profile_name, sip_profile_hostname, sip_profile_enabled, sip_profile_description`), `v_sip_profile_settings` (`sip_profile_setting_name/value/enabled/description`), `v_sip_profile_domains` (`sip_profile_domain_name, alias, parse`).
- [V] `FP:app/sofia_global_settings` -> `v_sofia_global_settings` (`global_setting_name/value/enabled`), emitted as `<global_settings>` in `sofia.conf`.
- [V] `sip_profile_edit.php` deletes cache `<profile hostname>:configuration:sofia.conf` and sets the session flag "reload xml" (user is reminded to apply). Profile-level changes need a profile restart or reload; [?] the exact restart call is in `sip_profile_edit.php`/`sip_status` (I only saw the cache delete and the flag).
- [V] Other `configuration` handlers in the same folder: `acl.conf.lua`, `callcenter.conf.lua`, `conference.conf.lua`, `ivr.conf.lua`, `local_stream.conf.lua`, `translate.conf.lua`. [I] Every mod_xxx config is also DB-driven.

#### Strengths
- [I] Gateway failover with plain ordered bridges is simple and debuggable; the cause list is explicit.
- [I] Gateways in DB with scope (global vs domain) and ESL start/stop/rescan commands cover the life cycle without restarting FreeSWITCH.
- [I] Outbound route presets (NANP, international, N11, emergency) lower admin errors.

#### Weaknesses / risks
- [V] Maximum of three gateways per route in the UI; no priority/weight/percentage; no gateway health in the route decision (ping settings exist in the gateway, but the route does not consult them).
- [V] Dual delivery (files and xml handler) is confusing and can leave stale `v_*.xml` files.
- [I] Outbound route conditions use the same free-form condition table; an admin can create overlapping patterns silently.
- [V] Passwords of gateways are stored in the DB in clear and written into XML.

#### Lesson for FS-ENRS [I]
- FS-ENRS already writes one gateway XML file and does `reloadxml` + `sofia profile external rescan`. Add `startgw`/`killgw` per gateway so a change does not rescan the whole profile, and add a safe-name check on the profile.
- Outbound route = ordered list of (trunk, prefix/strip rule, caller-ID rule, failover cause list). Allow N trunks, not 3. Generate ordered `bridge` actions plus `continue_on_fail` with a documented cause list.
- Add a route "test number" tool (FusionPBX has none) that evaluates patterns in Node and shows which route and trunk would be chosen.

---------------------------------------------------------------------
### 4. Internal: extensions, directory, extension settings

#### How it works: registration / SIP auth
1. Phone sends REGISTER or INVITE to a sofia profile; FreeSWITCH asks the directory section for the user (`purpose`, `action`: sip_auth, user_call, group_call, message-count, reverse-auth-lookup).
2. `directory/directory.lua` picks the action script (`action/domains.lua` for gateways/domains, `message-count.lua`, `group_call.lua`, `reverse-auth-lookup.lua`, `acl.lua`) else the default path.
3. Default path: cache key `directory:<user>@<domain>`. On miss, loads the extension from `v_extensions` by extension or `number_alias`, joins `v_extension_users` (user uuid / contact uuid), `v_extension_settings`, voicemail (`v_voicemails`) and follow-me info, then builds `<user id=... number-alias=...>` XML with params (password, vm-*, MWI-Account, auth-acl, dial-string, max-registrations-per-extension, verto params) and variables.
4. XML cached for `expire["directory"]` under both the extension and the number alias key.
5. When an admin saves an extension (UI, class, or extension setting), the code deletes `directory:<ext>@<user_context>` and the same for the alias.

#### Source
- [V] `FP:app/extensions/app_config.php` table `v_extensions` (key columns): `extension_uuid, domain_uuid, extension, number_alias, password, accountcode, effective_caller_id_name/number, outbound_caller_id_name/number, emergency_caller_id_name/number, directory_first_name/last_name, directory_visible, directory_exten_visible, max_registrations, limit_max, limit_destination, missed_call_app, missed_call_data, user_context, toll_allow, call_timeout, call_group, call_screen_enabled, user_record, hold_music, auth_acl, cidr, sip_force_contact, sip_force_expires, nibble_account, mwi_account, sip_bypass_media, unique_id, dial_string, dial_user, dial_domain, do_not_disturb, forward_all_enabled/destination, forward_busy_enabled/destination, forward_no_answer_enabled/destination, forward_user_not_registered_enabled/destination, follow_me_uuid, follow_me_enabled, enabled, description, absolute_codec_string, force_ping, extension_type, language/dialect/voice`. Link table `v_extension_users` (extension_uuid, user_uuid).
- [V] Directory variables emitted (from `directory.lua`): `domain_uuid, domain_name, extension_uuid, user_uuid, call_timeout, caller_id_name/number (the sip_from values), presence_id, call_group, call_screen_enabled, user_record, hold_music, toll_allow, accountcode, user_context, effective_caller_id_*, outbound_caller_id_*, emergency_caller_id_*, missed_call_app/data, directory_full_name, directory-visible, directory-exten-visible, limit_max` (default 5 when empty). `user_context` is what sofia uses as the dialplan context for that user's calls.
- [I] `forward_*`, `do_not_disturb`, `follow_me_enabled` are read through `user_data` by the `010_user_exists.xml` template, so they live in the same directory entry (and are thus cached; hence feature toggles must flush the directory cache).
- [V] `FP:app/extensions/resources/classes/extension.php`: `exists`, `voicemail()`, `xml()` (legacy file export of directory files into `<extensions>/<context>/v_*.xml` when default setting `switch/extensions` is set), `delete`, `toggle` (both flush the directory cache keys).
- [V] `FP:app/extensions/extension_edit.php` line ~1038: the cache delete. It also changes toll-allow delimiter `,` <-> `:`; and per-field permission gates (`extension_toll`, `extension_call_group`, `extension_user_context`, ...), so each column is individually permissioned.
- [V] `FP:app/extension_settings` (`v_extension_settings`): free name/value pairs, output as additional `<param>` entries in the directory (e.g. per-extension SIP params). Cache delete in `extension_setting_edit.php`.
- [V] `FP:app/switch/resources/scripts/app/xml_handler/resources/scripts/directory/action/group_call.lua` exists for `group_call` (call group dialing, see section 5).

#### Strengths
- [I] One call to `user_data` gives any feature a per-user value without another DB hit; cache makes it cheap.
- [I] `user_context`, `call_group`, `toll_allow`, `limit_max` are plain columns the admin understands.

#### Weaknesses / risks
- [V] Extension password stored and served in clear in directory XML (FreeSWITCH needs it for digest unless using a-1 hash). [I] Acceptable inside a closed switch but a leak risk in cache files.
- [I] Directory cache staleness is the most common bug class: any feature that changes a user variable from Lua (call forward, DND, follow me) must delete the key itself (they do: `call_forward.lua`, `follow_me.lua` delete `directory:<ext>@<domain>` and alias).
- [V] `limit_max` default 5 is hard-coded in `directory.lua` when empty.

#### Lesson for FS-ENRS [I]
- EN has registration reads (`registrationService.js`), but directory is DevOps-owned (EN doc 12 says "directory: No"). If EN ever owns users, copy this model: directory entry = pure projection of an extensions table; flush on every write; keep per-user flags as variables rather than per-user dialplan rows.

---------------------------------------------------------------------
### 5. Features: forwarding, follow-me, DND, ring groups, pickup, park, time, block, restrictions, caller-ID

Legend per feature: D = data rendered into XML rows, L = Lua runtime reading DB, E = ESL command, V = directory variable.

#### 5.1 Call forward (all / busy / no answer / not registered)
- Data: [V] columns on `v_extensions` (`forward_*_enabled/destination`). UI: `FP:app/call_forward/call_forward.php`, class `FP:app/call_forward/resources/classes/call_forward.php`.
- Dialplan: [V] shared global templates `515_call-forward-all.xml` (if `forward_all_enabled` true: for local calls transfer to the destination in the same domain context; for inbound calls set outbound caller-ID to the original caller and transfer), `507_call_forward_not_registered.xml` (checks `sofia_contact` result is "user_not_registered"), `895_call-forward-no-answer.xml`; busy / no-answer / not-registered are also handled by Lua `app/failure_handler/index.lua`.
- Lua runtime: [V] `failure_handler` reads `originate_disposition`, `originate_causes`, `last_bridge_proto_specific_hangup_cause` after the bridge failed and chooses: USER_BUSY (SIP 486) -> forward busy (guards loops with `last_busy_dialed_extension`); NO_ANSWER / ALLOTTED_TIMEOUT / 480 -> forward no answer else missed-call email; USER_NOT_REGISTERED -> forward; SUBSCRIBER_ABSENT or CALL_REJECTED hang up only if the matching profile flag is true. Forward = `transfer <dest> XML <context>`.
- Feature codes: [V] `500_call-forward.xml` maps `*72,*73,*74` to `call_forward.lua` (IVR-like, asks for number, PIN, updates `v_extensions`, flushes directory cache, notifies BLF via `feature_event`).
- [V] Forward-all chain protection: `get_forward_all` in ring-group and follow-me Lua follows forwards at most 5 hops.
- Weakness: [I] forward targets are plain strings transferred into the same context, so a forward to an external number depends on outbound routes and toll_allow of the forwarding user (templates set `toll_allow` for this).

#### 5.2 Follow me
- Data: [V] `v_follow_me` (`follow_me_uuid, cid_name_prefix, cid_number_prefix, follow_me_enabled, follow_me_ignore_busy`) and `v_follow_me_destinations` (`follow_me_destination, follow_me_delay, follow_me_timeout, follow_me_prompt, follow_me_order`); admin class `FP:app/call_forward/resources/classes/follow_me.php`; `v_extensions.follow_me_uuid/follow_me_enabled`.
- Dialplan: [V] `520_follow-me-destinations.xml`: if `follow_me_enabled` true then `app.lua follow_me`. `510_follow-me.xml` (`*21`) toggles via `follow_me.lua` (flips both `v_follow_me.follow_me_enabled` and `v_extensions.follow_me_enabled`, clears DND and forward-all, flushes directory cache).
- Lua runtime: [V] `FP:app/switch/resources/scripts/app/follow_me/index.lua` loads destinations, resolves forward-all per destination, skips internal users in DND, substitutes not-registered forward, handles external numbers through outbound routes (`route_to_bridge` when external_route = bridge, else loopback), builds the bridge dial string with per-leg delay/timeout/confirm prompt, strategy from default setting `follow_me/strategy` (enterprise or simultaneous). Missed-call email handled in the same file.

#### 5.3 Do not disturb
- [V] `490_do-not-disturb.xml`: `*77` toggle, `*78` on, `*79` off, `dnd+<own number>` toggle (for phone buttons) -> `do_not_disturb.lua` (sets `v_extensions.do_not_disturb`, flushes cache, notifies BLF). Check at call time: [V] ring groups and follow-me read `user_data ... do_not_disturb`; [?] where the direct call path honours DND (not seen in the `890_local_extension` template; it may be in `010`/another template or in `app/call_forward/.../do_not_disturb.php`). I did not find a DND check in the local extension template.

#### 5.4 Ring groups
- Data: [V] `v_ring_groups` (`ring_group_uuid, domain_uuid, ring_group_name, ring_group_extension, ring_group_context, ring_group_strategy, ring_group_call_timeout, ring_group_timeout_app/data, ring_group_exit_key, ring_group_greeting, ring_group_caller_id_name/number, ring_group_cid_name_prefix/number_prefix, ring_group_distinctive_ring, ring_group_ringback, ring_group_call_screen_enabled, ring_group_call_forward_enabled, ring_group_follow_me_enabled, ring_group_missed_call_app/data, ring_group_forward_enabled/destination/toll_allow, ring_group_wait_announcement/wait_interval, ring_group_enabled, dialplan_uuid`), `v_ring_group_destinations` (`destination_number, destination_delay, destination_timeout, destination_enabled, destination_prompt`), `v_ring_group_users` (user_uuid, for per-user visibility).
- Dialplan: [V] `FP:app/ring_groups/ring_group_edit.php` writes a tiny stub extension (order 101): condition on the group extension number, optional ring_ready, set `ring_group_uuid`, `record_stereo`, then `lua app.lua ring_groups`. `FP:app/ring_groups/resources/classes/ring_groups.php` (delete/toggle/copy) flushes `dialplan:<ring_group_context>`.
- Lua runtime: [V] `FP:app/switch/resources/scripts/app/ring_groups/index.lua` (~1450 lines): loads the group by uuid; optional group forward; exit key via `bind_digit_action`; wait announcement scheduled with `sched_api` and `wait_announcement.lua`; call screening (records caller name, plays to callee, `confirm.lua`); orders destinations (`random` uses SQL random order; `enterprise` ignores delay in ordering); per member: follow forward-all, skip DND users, check registration with `sofia_contact`, optionally expand follow-me destinations, build per-leg variables (originate_timeout, delay, confirm key/file, caller-ID prefixes, `sip_invite_domain`, toll_allow). Strategies: [V] 5 allowed values `enterprise, sequence, simultaneous, random, rollover` (validated in `ring_group_edit.php`). Behaviour: [V] enterprise converts group-variable brackets to braces (per-leg variables, parallel dial); rollover executes one `bridge` per member in a loop and stops when the group timeout total is reached; others make one `bridge` with all legs (sequence / random are ordered; simultaneous parallel). [I] sequence uses FreeSWITCH's `|` separator, simultaneous `,` (standard bridge syntax; delimiter code not displayed in lines I read).
- Timeout / missed: [V] after the bridge, if `originate_disposition` is one of ALLOTTED_TIMEOUT, NO_ANSWER, NO_USER_RESPONSE, USER_NOT_REGISTERED, NORMAL_TEMPORARY_FAILURE, NO_ROUTE_DESTINATION, USER_BUSY, RECOVERY_ON_TIMER_EXPIRE, failure, CALL_REJECTED then `ring_group_timeout_app/data` is executed (e.g. transfer to voicemail or IVR) and `missed()` sends the missed-call email (template category `missed` in `v_email_templates`).
- `*75` ring-group forward template: [V] `495_ring-group-forward.xml`.
- Weakness: [I] 1450-line Lua with many `user_data` API calls per member; mixing business rules with dial-string building. Strength: [I] members can be changed with no XML rebuild and no cache flush for the dialplan (only stub cached) because the Lua reads the DB each call.

#### 5.5 Pickup / intercept / eavesdrop / paging
- [V] `230_group-intercept.xml` (`*8`): if header `X-intercept_uuid` present just `intercept <uuid>` (cluster proxy case), else answer and `lua intercept_group.lua inbound` (which requires `intercept.lua`, ~390 lines: picks the ringing call in the same call group using the `${domain_name}-last_dial` hash that `890_local_extension` fills, with `call_group` from the directory).
- [V] `290_intercept-ext.xml` (`**<ext>` extension pickup, `intercept.lua`), `290_intercept-ext-polycom.xml` (`*97<ext>`), `260_eavesdrop.xml` (`*33<ext>`), `261_sla_barge.xml` (`*34<ext>`, disabled), `250_page-extension.xml` (`*8<ext>`), `240_page.xml`.
- [V] Data: `v_extensions.call_group`; `settings call_group/name` list is the UI drop-down. State: FreeSWITCH `hash` (in-memory) keyed by domain + group.
- [I] Pickup depends on in-memory `hash` entries, lost on FreeSWITCH restart (acceptable, calls drop anyway).

#### 5.6 Parking
- [V] `470_valet_park.xml` / `470_valet_park_auto.xml` / `474_valet_park_in.xml` / `475_valet_park_out.xml`: `*5900` auto lot, `*5901-*5999` specific lots (regex), uses `valet_park` application, lot name = domain; handles attended transfer REFER so the lot is taken from the referring host. Lua helpers `park.lua`, `app/valet_park/index.lua`, `park_monitor.lua`. Data: none (fixed templates). BLF subscribes by lot.

#### 5.7 Time conditions
- [V] No dedicated table. `FP:app/time_conditions/time_condition_edit.php` creates a normal dialplan (`app_uuid 4b821450-926b-175a-af93-a03c441818b1`, context default = domain, order from form) with details groups: a condition on destination_number, then for each preset/custom group a set of time conditions (`wday, hour, minute-of-day, time-of-day, mday, mon, year, week, mweek, yday, date-time`) with `action` rows for the match and an anti-action / default for no match. Details are rendered by `dialplan::xml()` into one `<condition ... >` with time attributes (see section 1).
- [V] Presets come from default settings category `time_conditions`, subcategory `preset_<region>` (JSON); region from setting `time_conditions/region`. Calendar holiday events (`calendar_event_type = holiday`) are also turned into presets (`calendar_<title>`), converting a single day, a day range or a date-time range into `mday`/`mon`/`year` or `date-time` values.
- [V] Targets are chosen with the destinations registry (same picker as inbound routes).
- [I] Weakness: evaluated in the dialplan with the SWITCH timezone only; no per-tenant timezone beyond `${timezone}` variables [?] (I did not verify a timezone variable set in templates).

#### 5.8 Call block
- [V] Table `v_call_block` (`call_block_uuid, domain_uuid, call_block_direction, extension_uuid (null = domain-wide), call_block_name, call_block_country_code, call_block_number, call_block_count, call_block_action / call_block_app / call_block_data, date_added, call_block_enabled, call_block_description`). Admin UI `FP:app/call_block/call_block.php`.
- [V] Template `040_call_block.xml` (disabled by default): if `call_direction` is inbound or outbound run `app.lua call_block`.
- [V] Lua `FP:app/switch/resources/scripts/app/call_block/index.lua`: matches by caller-ID number with/without country code and `+`, by name, by prefix; supports domain-wide and per-extension rows. Actions: `reject`, `busy`, `hold`, `extension` (transfer to a number), `ivr`, `ring_group`, `voicemail`. Increments `call_block_count`. It falls back to a hard-coded domain UUID when the channel has none [V] (a latent bug/smell).
- [I] Pure runtime lookup; no dialplan rebuild on change (no cache in front, except a read of cache key `call_block:<caller>` that is discarded).

#### 5.9 Call restrictions
- [V] `toll_allow`: free text on the extension (colon-separated list, e.g. `international:mobile`) and `Lua app/toll_allow/index.lua` that classifies the dialed number by country templates (IT, FR, US, RU, ZA ... with types mobile, landline, international, tollfree, sharedcharge, premium, unknown) and hangs up with `OUTGOING_CALL_BARRED` if the type is not allowed. Outbound route wizard also supports a route-level `toll_allow` condition (matches `${toll_allow}` against the extension variable).
- [V] `limit_max` / `limit_destination` on the extension (concurrent calls; `limit hash <domain> <ext>` in `890_local_extension.xml`), `max_registrations`.
- [V] `call_group` (pickup grouping, not a restriction). `domain_limits` app exists [?] (not read).
- [I] Weakness: country templates hard-coded in Lua; coverage for few countries.

#### 5.10 Number translations
- [V] Tables `v_number_translations` (`number_translation_name, number_translation_enabled, number_translation_description`) and `v_number_translation_details` (`number_translation_detail_regex, number_translation_detail_replace, number_translation_detail_order`). Served to `mod_translate` through `configuration/translate.conf.lua` (cache key `configuration:translate.conf`, default expire 3600). Used for normalising numbers on the profile or per context; cmd.php reloads via ESL [?] (file exists; I did not read it).

#### 5.11 Bridges
- [V] `v_bridges` (`bridge_uuid, domain_uuid, bridge_name, bridge_destination, bridge_enabled, bridge_description`): a named reusable bridge string (e.g. `sofia/gateway/<uuid>/1234`, loopback, user). Registered as a destination target (`bridge_destinations`), so inbound routes and ring groups can pick it by name, and outbound routes accept it as a gateway type ("bridge:").

#### 5.12 Emergency
- [V] `app/emergency` is NOT a routing feature. `FP:app/switch/resources/scripts/app/emergency/index.lua` runs when a call matches the 911/933 outbound route (called by `app.lua emergency 1`): sends an email using template category `emergency` and writes a row into `v_emergency_logs`; the UI (`emergency.php`) lists the logs; `emergency_caller_id_*` on the extension supply the caller-ID sent to the carrier. `app/emergency_notify` is a related notifier [?] (header says its order must be lower than the bridge). Also `065_emergency_recent_calls.xml` (`*9411`) plays recent emergency calls.
- [I] So "emergency" in FusionPBX = 911 compliance (ID + audit + email), not an emergency notification system like FS-ENRS ENS/ERS.

#### 5.13 Caller-ID handling
- [V] Per extension: `effective_caller_id_*` (internal), `outbound_caller_id_*` (to trunks), `emergency_caller_id_*`. Directory variables above; outbound route templates set `effective_caller_id_name/number` to the outbound values.
- [V] `destination_caller_id.lua`: picks an owned DID by area code of the dialed number (`v_destinations`) and sets `effective_caller_id_number` (local-presence style).
- [V] `app/caller_id` -> `resources/scripts/database.lua`: reverse lookup of caller name from `v_contacts` / `v_contact_phones` per domain, cached (`app:caller_id:lookup:domain_name:<domain>:<caller>`).
- [V] `cidlookup.lua`: another lookup joining contacts and destinations; usage documented in header as a `set caller_id_name=${luarun cidlookup.lua ...}`; order band 870 for the stock dialplan.
- [V] Templates `080_caller_id.xml` (disabled), `080_default_caller_id.xml`, destination option `destination_cid_name_prefix`.

#### 5.14 Other runtime scripts
- [V] `app/failure_handler/index.lua`: see 5.1.
- [V] `app/is_local/index.lua`: see section 2.
- [V] `app/hangup/index.lua`: runs from `api_hangup_hook` set in `890_local_extension`; reads `missed_call_app/data` from the hangup event and sends the missed-call email when the call was not answered.
- [V] `app/missed_calls/resources` (only resources folder; no index script at that path) [?].
- [V] `app/feature_event/index.lua`: hook for `PHONE_FEATURE_SUBSCRIBE` event (set in `lua.conf.xml` comment) so desk phones show the current state of DND / forward; companion class `FP:app/call_forward/resources/classes/feature_event_notify.php`, Lua `app.feature_event.resources.functions.feature_event_notify`.
- [V] `app/call_control/index.lua`, `app/events` [?] (not read).
- [V] `app/switch/resources/scripts/dial_string.lua`, `directory.lua`, `blf_subscribe.lua`, `confirm.lua` exist (not read).

---------------------------------------------------------------------
### 6. Per feature: data vs Lua vs ESL (summary table)

| Feature | Rows rendered into dialplan XML | Lua runtime (reads DB during call) | ESL commands from the PHP app | Directory vars |
|---|---|---|---|---|
| Stock features (park, intercept, feature codes) | yes, global templates by `import` | helper scripts (`intercept`, `park`) | cache delete via custom event | `call_group` |
| Inbound route / DID | yes (`v_destinations` + `v_dialplans`) | `is_local` hairpin check | cache delete | no |
| Outbound route | yes (condition + ordered bridges) | `route_to_bridge` (for features), `pin_number`, `emergency` | cache delete | `toll_allow`, caller IDs |
| Gateway | no (served by `sofia.conf` handler) | no | `sofia profile <p> rescan/startgw/killgw` | no |
| SIP profile | no | no | cache delete + reload flag | no |
| Extension (user) | no (one shared `local_extension` template) | `failure_handler`, `hangup` | cache delete `directory:...` | all per-user values |
| Call forward / DND / follow-me flags | shared templates | `call_forward`, `do_not_disturb`, `follow_me` toggles; follow-me bridge builder | cache delete; BLF notify | `forward_*`, `do_not_disturb`, `follow_me_enabled` |
| Ring group | tiny stub only | yes, entire logic | cache delete of stub | read via `user_data` |
| Time condition | yes (details with time attributes) | no | cache delete | no |
| Call block | one global template | yes (`call_block`) | none | no |
| Toll restriction | route-level condition | `toll_allow` | none | `toll_allow` |
| Number translation | no (`translate.conf` handler) | no | cache delete (and maybe reload) | no |
| Emergency (911) | in outbound route (special route) | `emergency` (email + log) | none | `emergency_caller_id_*` |

---------------------------------------------------------------------
### 7. Diagrams

#### 7.1 Inbound call (DID -> destination)
```mermaid
flowchart TD
  A[Carrier INVITE to DID] --> B[sofia external profile]
  B --> C[context public]
  C --> D{xml_handler dialplan.lua}
  D -->|cache hit dialplan:public| E[XML from cache]
  D -->|miss| F[select dialplan_xml from v_dialplans, context public, enabled, order by dialplan_order]
  F --> E
  E --> G[global public rows first: caller-details order 10]
  G --> H[DID extension: destination regex match, optional caller-ID conditions first]
  H --> I[set call_direction=inbound, domain_uuid, domain_name, options record/MOH/ringback]
  I --> J{action target}
  J -->|extension| K[transfer ext XML domain context]
  J -->|IVR| L[ivr_menu transfer]
  J -->|ring group| M[transfer to ring group ext -> lua ring_groups]
  J -->|time condition| N[transfer to time condition -> anti-action path]
  J -->|queue / fifo / voicemail / bridge| O[application]
  K --> P[context domain: user_exists, local_extension order 890]
  P --> Q[bridge user/ext@domain -> failure_handler on failure]
  H -.no match.-> R[public not-found order 999 -> respond 404]
```

#### 7.2 Outbound call (extension -> trunk with failover)
```mermaid
flowchart TD
  A[Phone INVITE number] --> B[sofia internal profile, user_context = domain]
  B --> C[directory auth sip_auth, vars: toll_allow, caller IDs, limit_max]
  C --> D[context = domain, rows: domain + global, order ascending]
  D --> E[order 10-85 pre-process: user_exists, call_direction=local, record, caller-id]
  E --> F[feature codes *xx order 200-570 if matched]
  F --> G[outbound route order 300: user_exists false, call_direction empty, destination regex, optional toll_allow cond]
  G --> H[set call_direction=outbound, caller-ID outbound_*, continue_on_fail cause list, limit]
  H --> I[bridge sofia/gateway/GW1/prefix+number]
  I -->|answered| Z[call connected, hangup hook]
  I -->|fail cause in list| J[bridge sofia/gateway/GW2/...]
  J -->|fail| K[bridge sofia/gateway/GW3/...]
  K -->|fail| L[hangup with last cause]
  C -.not found.-> X[999 / not found]
```

---------------------------------------------------------------------
### 8. Config-driven vs app logic (recommendation for FS-ENRS) [I]

Declarative routing config (rows in PostgreSQL, rendered by a pure generator, deployed by the existing DeploymentManager):
- Inbound routes: number pattern, caller conditions, options, target. Typed target registry (extension, IVR, FS-CC queue, ring/call group, voicemail, hangup, ENS/ERS entry).
- Outbound routes: pattern preset, strip/prefix, ordered trunk list, caller-ID rule, cause list for failover, who may use it.
- Internal ranges: extension range -> user/IVR/queue.
- Gateways + trunk credentials; SIP-profile choice. Generated files, with start/kill/rescan.
- Time and holiday schedules as data (shared with FS-CC business hours) rendered as time conditions, with named tenant timezone.
- Restricted/dangerous codes (policy) as a data list with a fixed system order.
- Number translation rules (data -> `translate.conf`).

Runtime logic (Node service or Lua at call time, reading DB, because it changes per call or per second):
- Ring group / member selection, DND/forward evaluation, follow-me dial string, call screening, missed-call handling.
- Failure handler (busy / no answer / unregistered decisions).
- Call block lookup, toll restriction classification, caller-ID reverse lookup.
- ENS/ERS ring logic (already `ersRingService.js`), hairpin check, outbound "route_to_bridge" resolver (shared so features reuse outbound routes).
- Each runtime script must have a small, versioned contract (inputs = channel variables, outputs = transfer/hangup/bridge) and flush rules.

Never hand-written XML:
- Anything an admin routinely changes (routes, gateways, ring groups, schedules, feature toggles). Raw XML only as a super-admin "advanced" row with a marker and no regeneration conflicts, and never mixed into a generated row.
- Per-user flags: store as variables/rows, not as per-user dialplan XML.
- Passwords in XML: avoid by reading secrets at deploy time from the secret store, not from route rows.

Other cautions from FusionPBX [I]:
- Do not let route order be a free typed integer for system rows.
- Add a route simulator and a "which row matched" trace (FusionPBX lacks both).
- Limit failover to a defined cause list and make it visible in the UI.
- Reload rule: file mode = atomic write + `reloadxml`; remote mode (xml_curl) = cache delete per context.

---------------------------------------------------------------------
### 9. Comparison with FS-ENRS routing today

#### 9.1 What the docs say (design, not code)
- [V] `EN: docs/dialplan-management/README.md` states "Design for approval - nothing in this folder is implemented yet unless marked exists".
- [V] `EN: docs/dialplan-management/01-dialplan-architecture.md` proposes: routing model in PostgreSQL + generator + validator + inspector + `DeploymentManager`; FS-ENRS-owned files `enrs_inbound.xml`, `enrs_internal.xml`, `enrs_features.xml`, `enrs_ivr.xml`, policy hook loading `enrs-policy/<context>/*.xml`, outbound via `transfer ... XML enrs_outbound`; principles: data first, own only what we generate, prove it is live, reversible.
- [V] `EN: docs/dialplan-management/12-supported-and-unsupported-routing-features.md`: Now = IVR flows bound to numbers, SIP trunks per tenant, registration status, raw XML edit (super-admin). Planned: R3 spy-code blocking, R4 inbound/outbound routes with failover trunk and internal routing, R5 generated ERS/ENS numbers, R6 xml_curl optional, R8 feature codes, time-of-day, advanced caller-ID. No: LCR, number portability, SIP profile, directory, certificates, modules.
- [V] `EN: docs/architecture/RoutingArchitecture.md`: layered design (destination classifier, number normalizer, routing policy engine "Wave 5", `dialResolver.js`, outbound router, provider layer). `EN: docs/architecture/GatewayArchitecture.md`: `sip_gateways` table, gateway manager owns config to XML.

#### 9.2 What the code really does (EN backend)
- [V] `EN: backend/src/services/dialResolver.js`: picks a gateway by explicit id, by name (with a fallback to a raw gateway name string), or the tenant's `is_default_outbound` gateway; returns `sofia/gateway/<name>/<number>` (mode gateway) or a `user/<ext>` local dial string. Number = mobile else extension from `emergency_contacts`. It is one gateway, no ordered failover, no pattern matching, no prefix rules.
- [V] `EN: backend/src/controllers/gatewayController.js` + `routes/v1/gateways.js`: CRUD on `sip_gateways` (`tenant_id, name, type, host, port, username, password, register, caller_id_in_from, is_default_outbound, is_active, deleted_at, last_deployed_at, last_deployment_status`); enforces one default per tenant; soft delete (migrations `015_sip_gateways.sql`, `045_sip_gateway_sip_domain.sql`, `046_gateway_soft_delete_fix.sql`).
- [V] `EN: backend/src/utils/gatewayXmlGenerator.js` + `services/gatewayDeployment.js`: generates gateway XML (username, password, realm, proxy, register, caller-id-in-from), writes `<FS_SIP_PROFILE_DIR>/external/<name>.xml`, runs ESL `reloadxml` then `sofia profile external rescan`, polls status, updates `last_deployment_status`. Plain file mode only; no `startgw`/`killgw`; XML-escapes values.
- [V] `EN: backend/src/services/deploymentEngine.js` and `platform/configuration/deploy/DeploymentManager.js`, `AtomicWriter.js`, `DeploymentStrategy.js`: generate -> write -> reloadxml -> verify (IVR dialplan files); backup, version and rollback behaviours are in `DeploymentManager` [V by file presence; I did not read every method].
- [V] `EN: backend/src/utils/xmlGenerator.js` + `nodeTypes/registry.js` + `validators/ivrValidator.js`: IVR designer to XML (this is the only generated dialplan content today).
- [V] `EN: backend/platform/configuration/catalogs/dialplanCatalog.js`, `freeswitchSampleCatalog.js`, `gatewayCatalog.js`, `varsCatalog.js`: catalogs used by the configuration provider (read-only inspection of the customer's FreeSWITCH files) [I; contents not fully read].
- [V] `EN: backend/src/services/ersRingService.js`, `campaignEngine.js`, `ensCallWindow.js`: ENS/ERS dialing use `dialResolver` and ESL originate. Migration `035_ens_dialing_rules.sql` puts dialing format rules on `ens_configurations` (mobile/extension formatting), not on a routing table.
- [V] Grep of `backend/src` for `inbound_route`, `outbound_route`, `routing_` finds no routing tables or services beyond the above (matches only in `ensController.js`, `campaignEngine.js`, `reports.js`, migrations 034/035 about ENS dialing policy).
- [V] `EN: backend/src/services/registrationService.js`: reads phone/trunk registration state (read-only).

#### 9.3 Gap table (FusionPBX capability vs FS-ENRS state)
| Capability | FusionPBX | FS-ENRS code today | FS-ENRS docs |
|---|---|---|---|
| Dialplan data model | `v_dialplans/_details` + generator | none (IVR XML generator only) | R4 plan |
| Inbound DID routes | yes | none (IVR bound to number) | R4 |
| Outbound routes + failover | 3 ordered bridges + cause list | single default gateway | R4 |
| Gateway CRUD + deploy | DB + xml handler + ESL start/kill/rescan | CRUD + file + reloadxml + rescan | same |
| Internal extensions | `v_extensions` + directory | none (DevOps) | "No" |
| Forward / DND / follow-me | directory vars + Lua | none | R8 |
| Ring groups | stub + Lua | none (FS-CC queues) | queue = FS-CC |
| Time conditions | dialplan rows + presets | none | R8 |
| Call block, toll allow | Lua | none | policy R3 |
| Cache invalidation | per key | not needed (files) | xml_curl R6 |
| Rollback / versions | none | yes (DeploymentManager) | yes |
| Policy hook / ownership markers | none | designed (not implemented) | R1 |

[I] FS-ENRS is ahead on deployment safety (backup, verify, rollback, ownership) and behind on routing model. The roadmap R4 maps cleanly to FusionPBX's inbound + outbound + internal designs.


## Part 3 — Areas C (IVR / call flow) and E (conference)


Commit studied: FusionPBX 39274834e. Evidence marks: [V] verified, [I] interpretation, [?] not verified.
Paths: `FP:` FusionPBX clone, `EN:` FS-ENRS worktree (main 9b8c512).

---------------------------------------------------------------------------------------------------
## PART C — IVR / CALL FLOW
---------------------------------------------------------------------------------------------------

### C1. FusionPBX IVR menus (`app/ivr_menus`)

**How it works (a call entering an IVR menu, step by step)**
1. Admin saves a menu in `FP:app/ivr_menus/ivr_menu_edit.php`. Rows go to `v_ivr_menus` (+ `v_ivr_menu_options`) and
   ONE dialplan row is built into `v_dialplans.dialplan_xml` (`dialplan_uuid` stored on the menu). [V]
2. The generated dialplan extension (ivr_menu_edit.php ~L414-451) matches `destination_number = ^<ivr_menu_extension>$` and runs, in order:
   `ring_ready`, optional `answer` (default setting `ivr_menu.answer`), `sleep 1000`, `set hangup_after_bridge=true`,
   `set ringback / transfer_ringback` (from `ivr_menu_ringback`, validated by `FP:app/switch/resources/classes/ringbacks.php`),
   optional `sound_prefix / default_language / default_dialect / default_voice` (from `ivr_menu_language|dialect|voice`),
   `set ivr_menu_uuid=<uuid>`. [V]
3. Then one of two engines, chosen by default setting `ivr_menu.application`: [V]
   a. DEFAULT = mod_dptools `ivr` app: optional `caller_id_name = <cid_prefix>#<name>` then `ivr <ivr_menu_uuid>`.
      FreeSWITCH asks its XML-curl handler for configuration `ivr.conf` with `Menu-Name=<uuid>`.
   b. `lua` = `FP:app/switch/resources/scripts/ivr_menu.lua` (a Lua re-implementation of the menu loop).
4. After the menu, the dialplan runs the menu's exit action (`ivr_menu_exit_app` / `ivr_menu_exit_data`, e.g. `transfer 1001 XML default`). [V]
5. XML-curl handler `FP:app/switch/resources/scripts/app/xml_handler/resources/scripts/configuration/ivr.conf.lua` builds `<menus>`
   on demand. It uses a recursive CTE over `ivr_menu_parent_uuid` so the requested menu AND all its sub-menus are emitted in one
   document. Only `ivr_menu_enabled = true` menus and `ivr_menu_option_enabled = true` options are included; options are ordered by
   `ivr_menu_option_order`. Result is cached under key `configuration:ivr.conf:<uuid>` (expire["ivr"]); `ivr_menu_edit.php`
   deletes the cache key of the menu and its ancestors on save (L572-587). [V]
6. mod_ivr plays `greet-long`, waits `timeout` ms for digits (`digit-len` max, `inter-digit-timeout`), matches digits against
   `<entry digits=...>`; digits that are only numbers are literal, `/regex/` entries are regex with `$1`. On match runs the entry action;
   no match -> plays `invalid-sound`, replays `greet-short`; `max-failures` / `max-timeouts` reached -> leaves the menu and the dialplan exit action runs. [V for what XML carries; mod_ivr internals = FreeSWITCH knowledge, [I]]
7. Entry actions stored in `ivr_menu_option_action` + `ivr_menu_option_param`: `menu-exec-app` (param = any dialplan app, e.g. `transfer 2001 XML ctx`),
   `menu-sub` (param = sub-menu uuid), `menu-top`, `menu-back`, `menu-exit`. The admin UI offers these through destination pickers declared in
   `FP:app/ivr_menus/app_config.php` (`destinations` with `select_value['ivr']` = `menu-exec-app:transfer ${destination} XML ${context}`,
   `menu-sub:${uuid}`, and `menu-top` / `menu-back` / `menu-exit` as the "other" list). [V]
8. Direct dial (`ivr_menu_direct_dial`): `ivr.conf.lua` appends 3 regex entries after the options: check `user_exists id $1 <domain>`,
   play "call being transferred" or "invalid entry" via a `${cond(...)}` expression, then `transfer $1 XML <domain>`. The digit range comes from
   default settings `ivr_menu.direct_dial_digits_min/max` (default 2..8); numeric option digits are excluded with a negative look-ahead. [V]
9. Recordings are resolved at XML build: if `recordings.storage_type = base64`, the file is rebuilt on disk from `v_recordings.recording_base64`
   when missing; `http_cache` prefixes `storage_path`; otherwise file under `recordings_dir/<domain>/`. Falls back to the sounds directory. [V]
10. Lua engine (`ivr_menu.lua`, if enabled): `tries` counter; first pass plays greet-long, later passes greet-short with `max_timeouts` attempts;
    uses `session:playAndGetDigits`; matches digits with the FS `regex` API against each option; `menu-exec-app` splits the param into app+data,
    substitutes `$1` / `${domain_name}`; action `phrase` is run and the menu REPEATS (no exit sound); other actions play `ivr_menu_exit_sound`
    then run the app (menu ends); no match -> invalid sound -> menu again until `max_failures`. Direct dial: `user_exists` then `transfer`. [V]
    Note: the Lua engine does NOT implement `menu-sub/top/back` (only `menu-exec-app` and `phrase` are handled; others log "invalid action"). [V]

**Source**
- Tables [V] (`FP:app/ivr_menus/app_config.php`):
  `v_ivr_menus`: ivr_menu_uuid, domain_uuid, dialplan_uuid, ivr_menu_name, ivr_menu_extension, ivr_menu_parent_uuid, ivr_menu_language/dialect/voice,
  ivr_menu_greet_long, ivr_menu_greet_short, ivr_menu_invalid_sound, ivr_menu_exit_sound, ivr_menu_pin_number, ivr_menu_confirm_macro,
  ivr_menu_confirm_key, ivr_menu_tts_engine, ivr_menu_tts_voice, ivr_menu_confirm_attempts, ivr_menu_timeout, ivr_menu_exit_app,
  ivr_menu_exit_data, ivr_menu_inter_digit_timeout, ivr_menu_max_failures, ivr_menu_max_timeouts, ivr_menu_digit_len, ivr_menu_direct_dial,
  ivr_menu_ringback, ivr_menu_cid_prefix, ivr_menu_context, ivr_menu_enabled, ivr_menu_description.
  `v_ivr_menu_options`: ivr_menu_option_uuid, ivr_menu_uuid, ivr_menu_option_digits, ivr_menu_option_action, ivr_menu_option_param,
  ivr_menu_option_order, ivr_menu_option_description, ivr_menu_option_enabled.
- Default settings (`ivr_menu` category): option_add_rows 5, option_edit_rows 1, direct_dial_digits_min 2 / max 8, confirm_attempts 1,
  inter_digit_timeout 2000, max_failures 1, max_timeouts 1, ivr_menus 3 (rows to show), answer true, extension_range 500-599, default_ringback local_stream://default. [V]
- Classes: `FP:app/ivr_menus/resources/classes/ivr_menu.php` (`delete`, `delete_options`, `toggle`, `copy` — copy rewrites the uuids inside the stored `dialplan_xml` with str_replace).
- Legacy: `FP:app/ivr_menus/resources/functions/ivr_menu_xml.php` `save_ivr_menu_xml()` writes one `.xml` file per menu into `conf/ivr_menus/` and sets `reload_xml`. Superseded by the DB-driven handler (old uses `$ivr_menu_options` ... but never defines `$database` inside the function — looks dead). [V legacy path exists; [I] dead code]
- Validation on save: option digits containing `& < > " '` rejected (L370-380); every action target passes `destinations::valid(...,'ivr')`; cid prefix has `$ { }` stripped (injection guard); ringback validated. [V]
- TTS: menu has `ivr_menu_tts_engine/voice` columns, but the UI "speech" feature is an optional `speech` class gated by default setting `speech.enabled` / `speech.engine` (`ivr_menu_edit.php` L68-76); it creates a recording row (`recording_message`, `recording_voice`, `recording_speed`) and writes a wav/mp3 file. The `speech` class is NOT in this clone. [V gating; ? implementation]

**Strengths**
- Menu config = plain rows; FreeSWITCH reads the compiled XML lazily; cache keyed per menu and invalidated on save including parent menus.
- Recursive CTE gives true nesting (any depth) with ordinary DB rows; "menu-sub/top/back/exit" are native mod_ivr verbs, so no custom engine to maintain.
- Destination pickers (one registry in `app_config.php` of each app) make every option a validated target ("where can an IVR go") without hard-coded lists.
- "Where used" views (`view_recording_map`, see C4) show which IVRs/queues use each recording.

**Weaknesses / risks**
- Option param is a free-text dialplan app string (`menu-exec-app` + any app) - powerful but a template injection surface; mitigated only by `destinations::valid` and XML sanitising.
- No draft/publish, no version history: saving edits the live menu (cache clear = immediately live).
- Two engines (mod_ivr vs Lua) with different feature sets (Lua lacks menu-sub/top/back).
- No visual graph; nesting is a parent dropdown, no loop/orphan analysis, no simulation.
- Digit matching: options are first-match in order; mixed literal/regex precedence is the admin's problem.

**Lesson for FS-ENRS [I]**
- Keep our JSON graph + generic executor (better than DB-rows-plus-dialplan-string), but copy FusionPBX's: (a) destination registry (every node that picks a target uses one validated registry), (b) cache-with-explicit-invalidation idea, (c) "where used" view for media, (d) fallbacks documented for storage type.

```mermaid
sequenceDiagram
  participant Caller
  participant FS as FreeSWITCH
  participant DP as Dialplan (v_dialplans.dialplan_xml)
  participant XC as xml_handler ivr.conf.lua
  participant DB as PostgreSQL
  Caller->>FS: INVITE ext 5000
  FS->>DP: match ^5000$ (ivr_menu extension)
  DP->>FS: ring_ready, answer, sleep, set ringback, set ivr_menu_uuid
  DP->>FS: app ivr <uuid>
  FS->>XC: XML-curl configuration ivr.conf Menu-Name=<uuid>
  XC->>DB: recursive CTE v_ivr_menus (+children) + v_ivr_menu_options
  XC-->>FS: <menus> XML (cached)
  FS->>Caller: greet-long, wait digits
  Caller->>FS: DTMF
  alt matches entry
    FS->>FS: menu-exec-app / menu-sub / menu-top / menu-back / menu-exit
  else invalid or timeout
    FS->>Caller: invalid-sound, greet-short (until max-failures / max-timeouts)
  end
  FS->>DP: leave menu -> exit action (ivr_menu_exit_app/data)
```

### C2. Call flows — day/night toggle (`app/call_flows`)

**How it works**
1. `FP:app/call_flows/call_flow_edit.php` (L246-260) builds a dialplan with two conditions: feature code `^*<code>$` (answer, sleep 200,
   `set feature_code=true`, `set call_flow_uuid`, `lua call_flow.lua`) and the extension `^<ext>$` (`set call_flow_uuid`, `lua call_flow.lua`). [V]
2. Normal call to the extension: `FP:app/switch/resources/scripts/call_flow.lua` loads `v_call_flows`; if `call_flow_status` = "true" it runs
   `call_flow_app/data`, else `call_flow_alternate_app/data` (two destinations, day vs night). Optional PIN (`call_flow_pin_number`, 3 tries,
   prompts `voicemail_enter_pass`). [V]
3. Feature code call: toggles status in DB (`UPDATE v_call_flows SET call_flow_status`), turns the BLF lamp via `presence_in.turn_lamp`
   for `<code>@domain` and `flow+<code>@domain`, sets the phone display label (`uuid_display`), plays the status sound (`call_flow_sound` /
   `call_flow_alternate_sound`, or a tone), hangs up. [V]
4. BLF: `call_flow_subscribe.lua` is 4 lines: sets `argv[1]='flow'` and loads `blf_subscribe.lua` (answers SUBSCRIBE events for `flow+` keys).
   `call_flow_monitor.lua` is a service loop re-sending lamp state for every enabled call flow every cycle (self-heals after FS restart; run file under `scripts/run/`). [V]
5. Web toggle: `FP:app/call_flows/resources/classes/call_flows.php` `toggle()` flips enabled and sends a `sendevent PRESENCE_IN` (proto `flow`) so BLFs follow. [V]

**Source**: `v_call_flows`: call_flow_uuid, dialplan_uuid, call_flow_name, call_flow_extension, call_flow_feature_code, call_flow_context, call_flow_status,
call_flow_pin_number, call_flow_label, call_flow_sound, call_flow_app, call_flow_data, call_flow_alternate_label/sound/app/data, call_flow_enabled. [V]

**Strengths**: operator toggles from any phone; BLF lamp shows state; PIN protected; one row, two destinations.
**Weaknesses**: only 2 states; PIN in clear in DB; status is mutable state living in a config table (not in a runtime store); the monitor loop polls DB.
**Lesson for FS-ENRS [I]**: for emergency lines a "manual override" (e.g. "force to alternate message / force to ERS-closed route") is valuable. Implement as a runtime override
on the number (table `ivr_overrides`: number, active_flag, expires_at, set_by) read by the executor at lookup time, with audit trail and optional auto-expiry, not a mutated config row.

### C3. Time conditions (brief) (`app/time_conditions`)
- [V] `FP:app/time_conditions/time_condition_edit.php` generates dialplan conditions (`year`, `mon`, `mday`, `wday`, `time-of-day`, `date-time`) with a matched and a not-matched
  destination (picked via the same destination registry); region presets (`time_conditions.preset_<region>` settings) and calendar-holiday presets from a
  `calendar_event` table (permission `calendar_event_view`) become pre-filled variables. Pure dialplan - no runtime lookup.
- Link to routing: a time condition is a dialplan row that points INTO an IVR, call flow, queue, etc. (and an IVR option can point to a time condition).
- FS-ENRS equivalent: `business_hours` node (`EN:backend/src/nodeTypes/registry.js`, config `schedule_id`, branches open/closed) + `schedule_ref` field + `scheduleUsageSync`.
  [I] FS-ENRS already has the better model (schedules are shared objects with a usage index). Add calendar holiday import and an "evaluate at time T" tester.

### C4. Phrases, recordings, streams, music on hold, tones, TTS, DTMF

| Item | [V] facts |
|---|---|
| Phrases `app/phrases` | `v_phrases` (phrase_uuid, phrase_name, phrase_language, phrase_enabled) + `v_phrase_details` (phrase_detail_group, tag, pattern, function, data, method, type, order). Served to FreeSWITCH as `<phrases>` macros by xml_handler `languages/languages.lua` (joins v_phrases and v_phrase_details). An IVR option action `phrase` plays it and returns to the menu. |
| Recordings `app/recordings` | `v_recordings` (recording_uuid, recording_filename, recording_name, recording_base64, recording_voice/speed/message/description). Default setting `recordings.storage_type = base64` (files restored on demand by the IVR handler / Lua); alternatives `http_cache` and plain files. `recording_max_length 300`, `recording_silence_threshold 200`, `recording_silence_seconds` defaults. `recording_map.php` lists usage through DB view `view_recording_map` (union of ~10 selects: IVR, ring group, queue, fifo, destination, dialplan...). |
| Streams `app/streams` | `v_streams` (stream_name, stream_location, stream_enabled); a stream_map page. |
| Music on hold `app/music_on_hold` | `v_music_on_hold` (name, path, rate, shuffle, channels, interval, timer_name, chime_list/freq/max). Built into `local_stream.conf` by `configuration/local_stream.conf.lua` (cache key `configuration:local_stream.conf`), directory name `<domain>/<name>/<rate>`. |
| Tones `app/tones` | no UI; `FP:resources/classes/tones.php` loads tone name/label lists (DB-driven). |
| TTS / say | Per-menu `ivr_menu_tts_engine/voice` columns exist but the generation feature depends on an optional `speech` class (settings `speech.enabled`, `speech.engine`). Result is a recording file (TTS rendered once at save time). [?] speech class not present. |
| DTMF | No central DTMF settings page found: IVR timeouts/lengths are per-menu columns; phone DTMF (rfc2833 / inband) is a SIP profile / device setting. [?] grep for `dtmf` in app_config files found only devices/active_calls/ivr_menus. |

### C5. Visual call-flow / "destination map" features
- [V] Searched `diagram|flow|destination_summary|call_routing|graph|mermaid|d3`: there is NO visual call-flow graph in this clone.
- [V] Closest features: `FP:app/destinations/destination_summary.php` (per-destination call statistics by date range from CDR), `destination_map.php`,
  `recording_map.php`, `music_on_hold_map.php`, `stream_map.php` ("where is this used" tables; `view_recording_map` in `app/recordings/resources/database/views/recordings.php`).
- [I] Opportunity: FS-ENRS already has a canvas; FusionPBX does not. Reuse the "map = where used" idea for every shared object (audio, schedule, queue, ERS config, sub-flow).

---------------------------------------------------------------------------------------------------
### C6. FS-ENRS IVR designer (first-hand)

**Representation** [V]
- Table `ivr_flows` (flow_uuid, tenant_id, name, graph JSONB draft, is_test_flow, deleted_at, deployment cache columns) and immutable `ivr_flow_versions`
  (ivr_flow_id, version_uuid, version_number, graph JSONB, published_by, published_at, change_notes) — migrations `EN:backend/src/db/migrations/004_sprint_b3_ivr_engine.sql`, `006_ivr_production.sql`;
  `ivr_flow_deployments` (history of deploys); `emergency_numbers.ivr_flow_id` binds a number to a flow.
- Graph = `{ entry_node_id, nodes: { id: {type, ...config, next / branches / true_node / false_node / goto} } }`.
- NOTE [V]: `EN:docs/architecture/IVRArchitecture.md` is OUT OF DATE: it describes per-version generated Lua files, node types `play_audio/get_digits/ens_blast_gate...`, `graph_snapshot`.
  Real code: ONE generic `ivr_executor.lua` fetching the frozen graph at call time; real column is `graph`; real node types below.

**Node types** [V] `EN:backend/src/nodeTypes/registry.js` (single source: label, icon, category, configSchema for generic forms, ports strategy, summaryTemplate, `luaHandler`):
- Audio: `play`, `say`. Input: `gather` (digits/menu: min/max digits, timeout, terminators, inter_digit_timeout, prompt source audio/TTS, retry_mode, max_attempts,
  per-failure prompts no_input / invalid_length / invalid_option / max_attempts_exceeded, allow_barge_in, branches map), `condition` (true/false).
- Logic: `business_hours` (schedule_id; open/closed). Flow: `goto`, `hangup`, `transfer`, `queue_eligibility`, `queue_wait`.
- Emergency: `ens`, `ens_playback`, `ens_blast_record`, `ers`, `ers_ring_all`, `ers_overflow_check`, `ers_overflow_wait`.
- Recording: `record_message`, `set_variable`. Integrations: `webhook`, `rest_api`.
- Templates `EN:backend/src/controllers/ivrTemplates.js` (ens_blast_caller, ens_playback_callback, ens_basic, ers_basic, ivr_simple, ...).
- Frontend: `EN:frontend/src/pages/ivr/IvrBuilder.jsx`, `IvrList.jsx`, `hooks/useIvrGraph.js`, `hooks/useNodeTypes.js`, canvas `components/ivr/canvas/*` (FlowCanvas, FlowNode, FlowEdge, autoLayout, edgeRouting, nodePorts),
  panels (`NodePalette`, `PropertyPanel`, `MenuInspector` + `menuModel.js` with `simulateEntry`, `ExitsTab`, `ValidationErrorPanel`, `VersionDrawer`, `BindNumbersModal`), `toolbar/BuilderToolbar.jsx`.

**Validation** [V] `EN:backend/src/utils/ivrGraphValidator.js` `validateGraph(graph, tenantId, {alreadyPublished})` + Zod `EN:backend/src/validators/ivrValidator.js` + `ivrProtectedVars.js`:
- Pass 1 Zod per node ("node <id>.<field>: msg"); Pass 2 integrity: dangling node refs (error), "can never reach an end of call" (error), unreachable nodes (warning),
  connection warnings per node type (ERS, record, business hours, ENS playback branches), mixed legacy/new ERS nodes (warning);
  Pass 2e tenant-scoped DB checks (ens/ers configuration id, media audio_file_id); security rules at publish: inline-transfer, protected variable names, API-call forms inside `${...}`
  (`API_EXPANSION_RE`) — warnings for already published versions (so redeploy is not blocked), errors for new publishes. Save = structural only; publish = full ("dependencyErrors").

**Versioning / publish / deploy** [V] `EN:backend/src/controllers/ivrController.js`
- Draft in `ivr_flows.graph`; `draft_hash = md5(graph::text)`. `updateFlow` takes `expected_draft_hash`; mismatch -> 409 (`draftConflictError`), replay detected by `incoming_hash` (KF-28/KF-31 comments: lock order, stale-tab protection).
- `publishFlow`: early 409 on stale hash, full validation, re-lock row, re-read graph, insert next `version_number` with `change_notes`, `syncScheduleUsage('ivr_publish')`.
- `listVersions` / `getVersion`; UI `VersionDrawer` "restore" copies an old version into the draft (republish needed). No server-side diff, no explicit "rollback to version N" that re-points live (live = MAX(version_number)).
- Runtime lookup `EN:backend/src/controllers/internal/ivrInternalController.js` `ivrLookup`: number -> `emergency_numbers` (tenant-scoped) -> bound flow -> latest version (`MAX(version_number)`) -> frozen graph JSON.
- Deploy `EN:backend/src/services/deploymentEngine.js`: validate graph, validate audio, write `ivr_executor.lua` (generated by `utils/luaGenerator.js` `generateIvrExecutorLua`) to FS script dir, generate `enrs_ivr.xml` (`utils/xmlGenerator.js` `generateDialplanXml`: one extension per number, `set enrs_flow_uuid`, `lua ivr_executor.lua`; test-mode caller-id override),
  write under a mutex, `reloadxml` over ESL, verify the deploy really loaded (does not trust "+OK"), record `ivr_flow_deployments`; `redeployAll`.

**Execution** [V] `EN:backend/src/utils/luaGenerator.js` (the emitted Lua):
1. Dialplan sets `enrs_flow_uuid`, runs `ivr_executor.lua`. 2. Executor GETs `/ivr/lookup?number=` (3 s timeout) via curl `io.popen`; failure -> `enter_failsafe` (global vars `ENRS_FAILSAFE_PROMPT`, `ENRS_FAILSAFE_EXT`).
3. Loop `while cur_id and steps < MAX_STEPS(100) and session:ready()`: look up node, `EXEC[node.type]` (dispatch generated from the registry), `pcall`, next id. 4. Broken (node missing / unknown type / error / MAX_STEPS) -> hangup, or failsafe if `ENRS_FAILSAFE_ON_FLOW_ERROR=true`.
5. Helpers: variable interpolation with protected vars, Piper-first TTS with FS TTS fallback, `render_with_fallback` for missing variables, audio resolution; integration nodes call `/internal/*` APIs (`ivr/queue-eligibility`, `ivr/rest-call`, `ivr/recording/register`, ENS, ERS).
Tests: Fengari-based Lua harness `EN:backend/src/__tests__/lua/executorHarness.js` runs the real generated executor with mocked session/HTTP (`EN:docs/ivr/lua-harness.md`).

```mermaid
sequenceDiagram
  participant Caller
  participant FS as FreeSWITCH
  participant Lua as ivr_executor.lua (generic)
  participant API as ENRS backend /internal
  participant DB as PostgreSQL
  Caller->>FS: INVITE emergency number
  FS->>FS: dialplan enrs_ivr.xml: set enrs_flow_uuid
  FS->>Lua: lua ivr_executor.lua
  Lua->>API: GET /ivr/lookup?number (3s)
  API->>DB: emergency_numbers -> ivr_flows -> MAX(version) graph
  API-->>Lua: frozen graph JSON
  alt lookup fails
    Lua->>FS: failsafe prompt + transfer ENRS_FAILSAFE_EXT
  end
  loop until end node (max 100 steps)
    Lua->>Lua: EXEC[node.type](session,node) -> next id
    opt integration node
      Lua->>API: queue-eligibility / rest-call / ENS / ERS
    end
  end
  Lua->>FS: transfer / ERS conference / hangup
```

### C7. Compare and recommendations [I]
| Topic | FusionPBX | FS-ENRS now | Gap |
|---|---|---|---|
| Representation | rows + dialplan XML + ivr.conf | JSON graph, generic executor | FS-ENRS better |
| Nesting / reuse | parent menu CTE, menu-sub | no sub-flow node (goto within one graph only) | add sub-flows |
| Draft / publish | none | draft hash + immutable versions | FS-ENRS better |
| Rollback | none | UI restore into draft only | add live pointer |
| Diff | none | none | add |
| Simulation | none | `simulateEntry` (menu only) + Lua harness (dev only) | productise |
| Where-used | recording_map view | `scheduleUsageSync` for schedules | generalise |
| Override toggle | call_flows | none | add override |

Recommendations (build on the existing registry/canvas/validator, no rewrite):
1. **Sub-flows (reusable components).** New node type `subflow` in the registry (`flow_uuid`, optional `version: pinned|latest`, input variable map, exits = named return ports). Publish-time resolve: embed the referenced sub-flow's frozen graph into the parent version snapshot (or store a `dependencies` list with version ids) so a parent version is self-contained and executor stays one graph, call-stack depth capped (e.g. 5) and shared MAX_STEPS. Validator: cycle detection across flows, tenant check, missing exit warnings. Library flows: "Business hours gate", "PIN check (3 tries)", "Language select", "Failsafe". Replace copy-paste of templates in `ivrTemplates.js` with library entries.
2. **Validation upgrades.** Add lints: menu with no timeout/invalid exit, gather branches vs min/max digits mismatch, duplicate/overlapping digit options, dead audio references (already DB-checked), unreachable-with-error for emergency numbers, max depth path to end, "no failsafe on this path". Return `{nodeId, code, severity, message}` objects (today partly strings) so the canvas can highlight nodes.
3. **Versioning.** Add `ivr_flow_versions.graph_hash` and `ivr_flows.live_version_id` (explicit pointer, set by deploy) instead of `MAX(version_number)`; rollback = move pointer + redeploy, audited in `ivr_flow_deployments`. Keep immutability.
4. **Diff.** Server-side graph diff between two versions (nodes added/removed/changed by id, edge changes, config key diffs) and a canvas overlay (green/red/amber). Cheap because graph is JSON with stable node ids.
5. **Simulation.** Reuse the Fengari harness idea in-process on the server (or a pure-JS interpreter built from the same registry metadata) behind `POST /ivr/flows/:id/simulate` with scripted digits, schedule state, queue state, and show the path on the canvas ("test call" panel). Keep the Lua harness as the CI parity check so the interpreter and Lua cannot drift.
6. **Safe deployment.** Pre-deploy: validate, audio exists, dry-run simulate golden scenarios; staged: bind version to a test number first (`is_test_flow` exists); canary percentage optional; post-deploy verification call (originate to loopback) before marking live; auto-rollback if verification fails. Keep the mutex and "do not trust +OK" checks.
7. **Runtime override** (from C2) and **where-used** maps for audio, schedules, ERS/ENS configs and sub-flows (block delete if used).
8. Fix known gaps: refresh `IVRArchitecture.md` (outdated, see C6) and `EN:docs/10-ivr-node-reference.md` to the real registry.

---------------------------------------------------------------------------------------------------
## PART E — CONFERENCE
---------------------------------------------------------------------------------------------------

### E1. FusionPBX: simple conferences (`app/conferences`)
**How it works**
1. `FP:app/conferences/conference_edit.php` (L321-329) builds a dialplan: `^<conference_extension>$` -> `answer`, `set conference_uuid`, `set conference_extension`,
   then `conference <ext>@<domain>@<profile>[+pin][+flags]` (pin/flags appended from `conference_pin_number` / `conference_flags`). [V]
2. Tables [V]: `v_conferences` (conference_uuid, dialplan_uuid, conference_name, conference_extension, conference_pin_number, conference_profile, conference_email_address, conference_account_code, conference_flags, conference_order, conference_description, conference_context, conference_enabled) and `v_conference_users` (conference_uuid, user_uuid).
3. FreeSWITCH mod_conference handles PIN prompt (profile `pin` param) and everything else. No application script. `app/conferences/resources/transfer.lua` is a helper for transferring.
**Weakness**: PIN single, stored in clear; no moderator/participant split; no sessions/recording logic in DB.

### E2. FusionPBX: Conference Center (`app/conference_centers`)
**How it works (call flow in `FP:app/switch/resources/scripts/app/conference_center/index.lua`)**
1. Dialplan (`conference_center_edit.php` L193-204): `^(<ext>)(\d{N})$` sets `destination_number` + `pin_number` (dial-with-PIN) then `lua app.lua conference_center`; and a second condition for the plain extension. `conference_center_pin_length` is N. [V]
2. Script answers, loads settings (`conference_center.session_enabled`, `account_code_enabled`), reads `v_conference_centers` by extension (`conference_center_greeting` else `conf-pin.wav`). [V]
3. Cluster hop: queries the switch DB table `channels` for an existing conference channel with the same `dest`; if on another host `bridge sofia/internal/<dest>@<domain>;fs_path=sip:<host>` (multi-server conferences). [V]
4. If `session_enabled`: sets a hangup hook that writes `v_conference_sessions` / `v_conference_session_details` (see below). [V]
5. PIN: up to 3 tries via `playAndGetDigits` (unless `pin_number` came from dial-with-PIN), bad PIN plays `conf-bad-pin`. Room lookup: `v_conference_rooms WHERE conference_center_uuid=? AND (moderator_pin=? OR participant_pin=?) AND enabled`. Member type = moderator if pin equals moderator_pin else participant. Room settings loaded: record, profile, max_members, wait_mod, moderator_endconf, announce_name/count/recording, mute, sounds, email_address, account_code. [V]
6. Optional account code prompt (`account_code_enabled`) stored on the room. [V]
7. Checks: conference exists (`conference <room>@<domain> xml_list`), locked flag in that XML, `max_members` (`get count`; if full plays `conf-locked` and rejects). [V]
8. Announce name (`announce_name`): records caller saying name to a file, replayed to the room on join (`conference ... play`) plus "has entered"; announce_count says number of members. [V]
9. Flags built per member: participants get `wait-mod` (if room wait_mod) and `mute` (if room mute); moderators get `moderator` and `endconf` (if moderator_endconf). If wait_mod and conference not yet existing, participants are put in the `wait-mod` profile. `sounds=false` sets enter/exit sounds to none. [V]
10. Recording: path `recordings/<domain>/archive/YYYY/Mon/DD/<conference_session_uuid>.<ext>`; `sched_api +3 ... start_recording.lua` starts `conference <room> record <path>` once (only when the file does not exist); with wait_mod the recording starts only when the moderator joins. At hangup when the conference is empty: end_epoch update, optional wav->mp3 sox conversion. [V]
11. Finally `conference <room_uuid>@<domain>@<profile>+flags{...}`. Profile defaults to `default`. Room name = `conference_room_uuid` (not the human name), hence the active UI must map uuid -> display name. [V]
12. After conference: optional email to `email_address` with template `email_body.tpl` that includes the MODERATOR PIN and session link. [V security note]
Helper Lua: `resources/scripts/mute.lua`, `unmute.lua`, `raise_hand.lua` (sets channel var `hand_raised`, used by the active UI), `start_recording.lua`.

**Tables** [V] (`FP:app/conference_centers/app_config.php`): `v_conference_centers` (conference_center_uuid, dialplan_uuid, name, extension, pin_length, greeting, description, enabled); `v_conference_rooms` (conference_room_uuid, conference_center_uuid, conference_room_name, profile, moderator_pin, participant_pin, max_members, start_datetime, stop_datetime, wait_mod, moderator_endconf, announce_name, announce_count, announce_recording, sounds, mute, created, created_by, email_address, account_code, enabled, description); `v_conference_room_users` (room <-> user_uuid); `v_conference_sessions` (conference_session_uuid, meeting_uuid, profile, recording, start_epoch, end_epoch); `v_conference_session_details` (conference_session_detail_uuid, conference_session_uuid, meeting_uuid, username, caller_id_name/number, uuid (channel), moderator, network_addr, start_epoch, end_epoch).
**CDR linkage** [I]: `v_conference_session_details.uuid` = call channel UUID, which also keys `v_xml_cdr.xml_cdr_uuid` => joinable; `v_conference_sessions.recording` points at the file; pages `conference_sessions.php`, `conference_session_details.php`, `download.php`, `waveform.php` for playback/download. [V pages exist; join key [I]]
Room scheduling: `start_datetime` / `stop_datetime`, permission `conference_room_schedule`. [V columns; ? enforcement in the Lua flow — the index.lua query does not filter on them]

**Strengths**: one dialplan route per center, many rooms by PIN (no per-room dialplan); moderator/participant by PIN; per-room options map 1:1 to FreeSWITCH flags; sessions + per-member details for auditing; cluster bridging; wait-for-moderator and end-on-moderator-leave.
**Weaknesses / risks**: PINs plain text, one PIN query across moderator OR participant (collision => ambiguous role: moderator PIN equal to another room's participant PIN in same center); moderator PIN emailed; no brute-force lockout beyond 3 tries per call (no rate limit on repeated calls); schedule columns not enforced in runtime script; hangup hook DB writes can be lost if FS crashes; recording naming by session uuid only.

### E3. Profiles and controls (`app/conference_profiles`, `app/conference_controls`)
- [V] Tables `v_conference_profiles` (profile_name, profile_enabled, profile_description) + `v_conference_profile_params` (profile_param_name/value/enabled/description); `v_conference_controls` (control_name, control_enabled) + `v_conference_control_details` (control_digits, control_action, control_data, control_enabled).
- [V] `FP:.../xml_handler/resources/scripts/configuration/conference.conf.lua` emits `<caller-controls><group name=...><control digits action data/>` and `<profiles><profile name=...><param name value/>` from those tables on every request (no cache in this script; no domain filter: profiles/controls are global/system-wide).
- [V] First install: `FP:app/conference_profiles/app_defaults.php` imports the stock `conference.conf` XML into the tables when `v_conference_profiles` is empty; same for controls. So admins edit profiles as data; a profile references a control group via a param (`caller-controls` / `moderator-controls`). [V that param rows are generic; `caller-controls` linkage [I]]
- [I] This is the pattern to copy: conference profiles + DTMF control groups as DB rows, served by xml-curl. FS-ENRS only stores `conference_profile` as a free-text name (see E5).

### E4. Live control (`app/conferences_active`, `app/active_conferences`)
- Legacy `FP:app/conferences_active/*` (`conference_exec.php`, `conference_interactive*.php`): HTTP polling; the exec page validates the conference name (domain ownership check, regex to prevent command injection), appends the domain and runs through ESL API: up/down, energy, volume_in/out, record/norecord (path `recordings/<domain>/archive/Y/M/d`), kick, kick all, mute / unmute (single or `non_moderator`), deaf/undeaf, lock/unlock. [V]
- New `FP:app/active_conferences/resources/classes/active_conferences_service.php` (class `active_conferences_service extends base_websocket_system_service`, runs as a daemon `resources/service/active_conferences.php` with debian/freebsd units) — websocket push, no polling. [V]
  - ESL: `event plain all` + filters: `API-Command = conference`, `HEARTBEAT`, `Event-Subclass = conference::maintenance` (`register_event_socket_filters`, `const switch_events`). [V]
  - Events handled (`on_conference_maintenance`): start/stop_talking, add_member, del_member, mute/unmute/deaf/undeaf_member, floor_change, conference_create/destroy, lock/unlock, kick_member, play_file(_done), gain_level, volume_level, energy_level, execute_app. Each is enriched (display name from DB/cache `lookup_conference_display_name`, `has_video`, `has_floor` from headers `video`/`floor`, hand-raised variable) and broadcast to subscribers (`subscribe_all`, `subscribe_room`, topic `room`). [V]
  - Commands (`execute_conference_action`): lock/unlock, mute/unmute (+ clears `hand_raised`), mute_all/unmute_all (`non_moderator`), deaf/undeaf, kick (`uuid_kill`), kick_all, energy, volume_in, volume_out (get then set). Each action has a permission via `permission_map` (`conference_interactive_lock|mute|deaf|kick|energy|volume|gain`) checked per websocket message, plus `event_type_permission_filter.php` filters which events a subscriber may see; domain filter on the conference list (`request_in_progress`). [V]
  - Gaps: start/stop recording not in the websocket action list (still via the legacy exec page); no per-member transfer/moderator promote; video = display only (icons + floor flag), no layout control. [V]
- JS client `resources/javascript/active_conferences.js`, `websocket_client.js` (token-authenticated). [V]

**Strengths**: event-driven UI, per-action RBAC, tenant (domain) filtering, hand-raise, floor/video indicators, name enrichment.
**Weaknesses**: separate daemon + websocket stack to operate; conference state is rebuilt from events (missed event = drift; there is `request_in_progress` snapshot via `xml_list`); room name = uuid for center rooms (needs lookup); no audit of control actions in this service [? not seen].

```mermaid
stateDiagram-v2
  [*] --> Dialed: caller dials center ext (or ext+PIN)
  Dialed --> PinPrompt: answer, greeting
  PinPrompt --> Rejected: 3 bad PINs
  PinPrompt --> RoleKnown: PIN matches moderator_pin / participant_pin
  RoleKnown --> Locked: room locked or max_members reached
  Locked --> [*]: conf-locked + reject
  RoleKnown --> Waiting: participant, wait_mod, no moderator yet (wait-mod profile)
  Waiting --> InConference: moderator joins
  RoleKnown --> InConference: announce name, flags moderator/mute/endconf
  InConference --> Recording: record=true (start once, sched +3s)
  InConference --> Controlled: DTMF caller-controls / live UI (mute, kick, lock, volume)
  InConference --> Ended: last member leaves OR moderator leaves with endconf
  Recording --> Ended
  Ended --> Logged: v_conference_sessions end_epoch + details, mp3 convert, optional email
  Logged --> [*]
```

### E5. FS-ENRS ERS conferences (first-hand)
**How it works** [V]
1. Number dials `Lua-scripts/ers_conference_bridge.lua` (dialplan `lua ers_conference_bridge.lua`). GET `/internal/ers/lookup?number=` returns the full ERS config: slot (1 primary, 2 secondary, >max = queued), responders per tier, retry settings, gateway, recording flags, `conference_profile`.
2. Room name: `EN:backend/src/services/conferenceManager.js` `resolveConferenceRoom(config, slot)`: STATIC (= `primary_bridge_number` / `secondary_bridge_number` or `ers_cfg<id>_<tier>`) or DYNAMIC (`ers<cfg>_p|s_<epoch hex>`); `getConferenceProfile` validates profile name by regex else `default`; `getConferenceString` = `room@profile`.
3. Lua POSTs `/internal/ers/incidents` (ACTIVE or QUEUED; `ers_incidents.conference_room`). QUEUED: announcement + hold music, poll `/incidents/<uuid>/status` every 3 s until promoted.
4. ACTIVE: optional `record_session` of the caller leg (before join); invite responders per tier with `freeswitch.bgapi originate {...call_timeout=30,...}<gw>/<number> &conference(room@profile)` (non-blocking) with retries; caller `session:execute("conference", ...)` blocks until hangup; then POST `/incidents/<uuid>/complete` with recording path.
5. Backend `conferenceManager.js` `handleConferenceCreated` / `handleFirstParticipant` -> `maybeAutoRecord` / `startAutoRecording` (conference-level recording by ESL on create or first participant per config); `eslService.js` keeps an in-memory `conferenceRegistry` Map from `conference::maintenance` events (add/del-member, mute, floor-change, talk, volume, energy, record, lock, destroy ...) and xml_list sync; Socket.IO pushes to the monitoring UI (`EN:docs/17-conference-guide.md`).
6. Control API `EN:backend/src/routes/v1/monitoring.js` (`/conferences/:room/...`): lock/unlock, record start/stop, play, say (TTS), invite, terminate, per-member mute/unmute/kick/deaf/undeaf/volume/energy/floor/transfer/promote moderator; guarded by `adminOrSuper`, `requireConferenceAccess`, `auditConferenceAction` (`EN:backend/src/middleware/conferenceAccess.js`), tenant ownership via `EN:backend/src/services/conferenceOwnership.js` `findConferenceOwners` (room -> `ers_incidents.conference_room` -> tenant; no incident = SUPER_ADMIN only, fail closed).
**Strengths**: incident-centred (every conference tied to an incident, tenant ownership, audit), full per-member control API incl. transfer/promote/floor/say, queueing/overflow, ESL registry, tests.
**Weaknesses / risks** [V/I]: registry is per-process (doc warns about PM2 cluster); no generic, user-created conference rooms or PIN-protected meeting rooms (only ERS-driven bridge); profile is a free-text name — profiles and caller-controls are not managed in-app (depends on hand-edited FS `conference.conf`); no moderator/participant role model for callers (responders are dialled in, not PIN-authenticated); no conference session / participant history tables like `v_conference_sessions/details` (only the incident record + member events); video not handled; `ers_connect` legacy node bypasses incident creation (per IVRArchitecture.md).

### E6. Recommendation: enterprise conference module for FS-ENRS [I]
Goal: reuse what exists (ESL registry, control API, incident ownership, auditing) and add the FusionPBX conference-center ideas as a tenant-scoped module, not a copy.
1. **Data model** (new migration, tenant_id on every table): `conference_rooms` (name, extension/dial-in numbers, profile_id, moderator_pin_hash, participant_pin_hash [store hashed], max_members, wait_for_moderator, end_on_moderator_leave, mute_on_entry, announce_name, announce_count, record_mode(off|auto|on_demand), enter/exit sounds, schedule start/stop enforced, enabled); `conference_profiles` + `conference_profile_params` + `conference_control_groups` + `..._details` (FusionPBX pattern) served by a new `conference.conf` xml-curl or generated file with validation (whitelist of allowed params); `conference_sessions` and `conference_session_members` (room, FS conference uuid, start/end, recording file, member channel uuid, role, caller id, join/leave, mute history); link to CDR by channel uuid; ERS incident keeps `conference_room` + a FK to session.
2. **Runtime**: a generic `conference_room.lua` (or an IVR node `conference_join`) doing: lookup (API call like `ivrLookup`), PIN prompt with attempt limits + per-caller-id lockout counter in backend, role by PIN, hashed compare in the backend (Lua only sends digits, gets role + flags), wait-for-moderator, max-members, announce name, recording start-once logic. Make PIN uniqueness a DB constraint (moderator PIN != participant PIN, unique per room set) to avoid FusionPBX's ambiguity.
3. **IVR integration**: new registry node `conference_join` (room_ref, pin_mode, role) so IVR designer flows can drop callers into rooms; sub-flow "meeting PIN" reusable.
4. **Live control**: keep the existing monitoring API; add (a) server-side registry in Redis or rebuild from `xml_list` on a timer so multi-worker is safe, (b) hand-raise (`hand_raised` channel var pattern), (c) per-action RBAC (FusionPBX `conference_interactive_*` style) with finer roles (moderator-only mute, supervisor-only kick), (d) audit already exists - extend with before/after. Per-event visibility filtering by tenant (already via ownership).
5. **Recording**: standard path `<recordings>/<tenant>/conference/YYYY/MM/DD/<session uuid>.wav`, DB row, waveform/download, retention policy, optional wav->mp3, consent announcement (legal for emergency + enterprise), never email PINs (send a link/token instead).
6. **Video** [?]: FusionPBX only shows `video`/`floor` flags; no layout control. Treat video as a later phase; reserve `canvas`/layout params in profile table.
7. **Security**: PIN hashing, rate limits, profile param whitelist (no arbitrary `exec` actions in control groups unless super-admin), tenant-prefixed room names (`t<tenant>_<room>`) in FreeSWITCH so rooms cannot collide across tenants.
8. **Phasing**: (1) profiles/controls as data + session history tables; (2) generic rooms + PIN flow; (3) IVR node + scheduling; (4) recording library UI; (5) multi-node (FusionPBX's `channels` hop idea) only if FS-ENRS goes multi-switch.

---------------------------------------------------------------------------------------------------

## Part 4 — Area D (contact centre, compared with FS-CC)


Commit studied: FP 39274834e (master). FS-CC main bb9445b3. Marks: [V] verified, [I] interpretation, [?] not verified.
Paths: `FP:` = FusionPBX clone, `CC:` = FS-CC source (`Projects/FS-CC/source`).
Audit read first: `FS-ENGINEERING/feature-briefs/fscc-product-audit-2026-12/00-SUMMARY.md` (+ skim of C and E). FS-CC facts below were re-checked in code.

Headline: FusionPBX is a thin admin shell over mod_callcenter. It keeps config in PostgreSQL, hands it to FreeSWITCH two ways (XML handler and ESL commands), shows live state by polling `callcenter_config` over ESL, and has NO contact-centre reporting of its own (no SLA, no queue or agent report, no wrap-up codes, no callbacks, no QM). FS-CC is far ahead on everything above the mod_callcenter line. FusionPBX is only useful to us for a few plumbing ideas (section 9).

---------------------------------------------------------------------
### 1. Data model (queues, agents, tiers)

**How it works**
1. Admin edits a queue, agent or tier in the web UI. Rows go to PostgreSQL through the FusionPBX `database->save()` array API.
2. Live FreeSWITCH config is produced by `callcenter.conf` XML handler (Lua) reading those tables; ESL `callcenter_config` calls patch the running module for immediate effect.
3. mod_callcenter keeps its own runtime state (members, agent status/state, tier state, counters) in its own DB, not in the FusionPBX tables (section 3).

**Source - tables**
- [V] `FP:app/call_centers/app_config.php` defines `v_call_center_queues`, `v_call_center_agents`, `v_call_center_tiers` (schema auto-created from this array).
- `v_call_center_queues` columns [V]: `call_center_queue_uuid`, `domain_uuid`, `dialplan_uuid` (FK to the generated dialplan), `queue_name`, `queue_extension`, `queue_greeting`, `queue_language/dialect/voice` (sound prefix), `queue_strategy`, `queue_moh_sound`, `queue_record_template` (non-empty = recording on), `queue_limit` (max callers, via dialplan `limit`), `queue_time_base_score` (system|queue), `queue_time_base_score_sec` (-> `cc_base_score` var), `queue_max_wait_time`, `queue_max_wait_time_with_no_agent`, `queue_max_wait_time_with_no_agent_time_reached`, `queue_timeout_action` (a dialplan app:data string, e.g. transfer to voicemail), `queue_tier_rules_apply`, `queue_tier_rule_wait_second`, `queue_tier_rule_wait_multiply_level`, `queue_tier_rule_no_agent_no_wait`, `queue_discard_abandoned_after`, `queue_abandoned_resume_allowed`, `queue_cid_prefix`, `queue_outbound_caller_id_name/number`, `queue_announce_position`, `queue_announce_sound`, `queue_announce_frequency`, `queue_cc_exit_keys`, `queue_email_address`, `queue_context`, `queue_description`.
- `v_call_center_agents` [V]: `call_center_agent_uuid`, `domain_uuid`, `user_uuid` (link to a portal user), `agent_name`, `agent_type` (callback | uuid-standby, pattern-checked in the form), `agent_call_timeout`, `agent_id` + `agent_password` (the phone PIN login), `agent_contact` (e.g. `user/1001@domain`), `agent_status`, `agent_logout`, `agent_max_no_answer`, `agent_wrap_up_time`, `agent_reject_delay_time`, `agent_busy_delay_time`, `agent_no_answer_delay_time`, `agent_record` (bool).
- `v_call_center_tiers` [V]: `call_center_tier_uuid`, `domain_uuid`, `call_center_queue_uuid`, `call_center_agent_uuid`, `agent_name`/`queue_name` (legacy text, back-filled to uuids by `FP:app/call_centers/app_defaults.php`), `tier_level`, `tier_position`.
- Default settings [V] (`app_config.php`, category `call_center`): `queue_login` (static | dynamic), `refresh` (live view poll, default 1500 ms), `agent_contact_method` (user | loopback), `export_vars` (e.g. hold_music), `record_name` (recording file template), `announce_sound_xml` (false), `extension_range` (400-499), plus `limit/call_center_queues` per domain.
- Key naming [V]: FreeSWITCH queue = `<queue_extension>@<domain_name>`; FreeSWITCH agent name = the agent UUID (not the human name); human name goes into `label`.

**Strengths**: simple three-table model; uuid-named agents avoid rename problems; domain-scoped; a queue owns its generated dialplan row (`dialplan_uuid`).
**Weaknesses / risks**
- [V] Several queue fields are stored but have no consumer I could find: `queue_announce_position`, `queue_outbound_caller_id_*`, `queue_email_address` (grep outside the edit page, app_config, languages found nothing). [I] dead settings in the UI.
- [V] `queue_max_wait_time` is emitted only under an `if (queue_max_wait_time_with_no_agent ~= nil)` test (copy/paste slip in `callcenter.conf.lua`). [I] cosmetic risk; shows how little test coverage this layer has.
- [V] Agent `agent_status` in DB is the admin default, not live truth: the PIN login script never writes it back (see 4). Live truth is only in mod_callcenter.

**Lesson for FS-ENRS** [I]: FS-ENRS is not a contact centre, so copy nothing wholesale. If ENRS ever needs a "queue of responders" (e.g. escalation list), reuse the idea of a tier = (level, position) per agent per queue and uuid-named agents, and keep live status out of the config table.

---------------------------------------------------------------------
### 2. How a save becomes live FreeSWITCH config

**How it works (queue save)** - `FP:app/call_centers/call_center_queue_edit.php`
1. POST validated (permissions `call_center_queue_add/edit`, domain ownership checked, `$` `{` `}` stripped from cid prefix to stop `${...}` expansion - security commit 871512d3e).
2. Builds the queue's dialplan XML string in PHP (answer, set `sound_prefix`, `call_center_queue_uuid`, `queue_extension`, `cc_export_vars`, `hangup_after_bridge`, optional `limit`, `cc_base_score`, greeting `playback`, `effective_caller_id_name` prefix, `cc_exit_keys`, then the `callcenter` app with `ext@domain`, then the timeout action) and saves it to `v_dialplans` (app_uuid 95788e50-...), order 230. A second generator `call_center::dialplan()` in `FP:app/call_centers/resources/classes/call_center.php` builds the same flow as dialplan_details rows (used by copy).
3. Saves the queue row and tier rows in one `database->save()`; tiers marked for removal go through `call_center::delete_tiers()`.
4. Sets `$_SESSION["reload_xml"] = true` (header.php later runs `reloadxml` when an admin with `dialplan_edit` loads a page) and clears caches `dialplan:<domain>`, `<hostname>:configuration:callcenter.conf`, `configuration:callcenter.conf`.
5. Calls `save_call_center_xml()` (`FP:resources/switch.php`) - legacy: only writes a static callcenter.conf.xml file when the switch setting `call_center` is set; with the XML handler normally this is a no-op. [V] guarded by `$settings->get('switch','call_center')`.
6. If the form added one agent row: ESL `callcenter_config tier add <ext>@<domain> <agent_uuid> <level> <position>`, then `tier set level`, then `tier set position` (200 us sleeps). [V] The third command omits the agent argument (`tier set position <queue> <position>`) - looks like a bug; [I] position changes of existing tiers may not apply live until reload.
7. Editing an existing queue does NOT push parameters to the running module. mod_callcenter reads queue parameters from config when the queue is loaded. [V] the "Reload" button on the queue page calls `FP:app/call_centers/cmd.php?cmd=reload` which sends `reloadxml` then `callcenter_config queue reload <ext>@<domain>` (token-checked; cmd must be load|unload|reload). Start/Stop buttons are commented out. [I] so a changed strategy or max-wait is live only after the admin presses Reload; the UI does not tell them.

**How it works (agent save)** - `FP:app/call_centers/call_center_agent_edit.php`
1. Sanitises contact/type/status (strips `$`, `'`, CR/LF/TAB because the value goes into an ESL command), digits-only for numeric fields.
2. Saves `v_call_center_agents`, mirrors `agent_status` into `v_users.user_status` when a user is linked.
3. Wraps the contact string with `call_timeout`, `sip_invite_domain` and, for gateway contacts, press-1-to-accept confirm vars.
4. Clears `configuration:callcenter.conf` cache, then ESL: `agent add <uuid> '<type>'`, `agent set contact`, `status`, `reject_delay_time`, `busy_delay_time`, `no_answer_delay_time`, `max_no_answer`, `wrap_up_time`. So agent edits are live immediately (no reload button needed).

**How it works (XML handler)** - `FP:app/switch/resources/scripts/app/xml_handler/resources/scripts/configuration/callcenter.conf.lua`
1. FreeSWITCH asks for `callcenter.conf`; Lua first looks in a cache (key `<hostname>:configuration:callcenter.conf`). Cache hit = return stored XML.
2. Miss: `<settings>` gets `odbc-dsn` = global `dsn_callcenter` if set, else global `dsn` (the main PostgreSQL DSN); `cc-instance-id` = hostname. [V] (the sqlite `dbname` line is commented out.)
3. Queues: one SQL joining `v_call_center_queues` and `v_domains`. Emits `<queue name="ext@domain" label="name@domain">` with params strategy, moh-sound (via `format_ringback`), record-template (only a whitelist of `{var}` tokens turned into `${var}`: strftime, uuid, record_ext, caller_id_number, caller_destination, sip_from_user/to_user/req_user), time-base-score, max-wait-time(+no-agent, +time-reached), tier-rules-apply, tier-rule-wait-second, tier-rule-wait-multiply-level, tier-rule-no-agent-no-wait, discard-abandoned-after, abandoned-resume-allowed, announce-sound (only if default setting `announce_sound_xml` is true), announce-frequency.
4. Agents: one SQL over `v_call_center_agents` + domain; builds the contact string with `call_timeout`, domain vars, `sip_h_caller_destination`, and when `agent_record` is true an `execute_on_pre_bridge='record_session ...'` snippet; emits `<agent name=uuid label type contact status no-answer-delay-time max-no-answer wrap-up-time reject-delay-time busy-delay-time>`.
5. Tiers: emitted only when `queue_login` is NOT `dynamic`. In dynamic mode no tiers are in XML; agents join/leave queues at runtime via `tier add/del` (see 4).
6. Result cached with `expire["callcenter"]`.

**Persisted vs not** [V]/[I]
- Config of record = FusionPBX PostgreSQL tables. XML handler regenerates the whole document from them on a cache miss, so a FreeSWITCH restart or `reload mod_callcenter` always converges to the DB (for queues/agents/tiers).
- mod_callcenter stores agent/tier/member runtime state in its own tables (`agents`, `tiers`, `members`) in the `odbc-dsn` DB (here the same PostgreSQL as FusionPBX by default, or `dsn_callcenter` if separate). [V] only for the dsn param; table names are mod_callcenter's own [I from FreeSWITCH knowledge, not read here].
- With a shared DSN, FusionPBX web code and mod_callcenter live in one database but different tables (`v_call_center_*` vs mod_callcenter's). [I] no foreign key between them: the link is only the agent UUID string and queue `ext@domain` string.

**Sync issues** [I]
- Live agent status/state exists only inside mod_callcenter; FusionPBX `agent_status` goes stale (the operator panel writes it back, the PIN script does not).
- Editing queue params needs a manual Reload; editing tiers of an existing queue uses a buggy ESL line; deleting a queue sends `queue unload` (`call_center::delete_queues`), deleting agents sends async `agent del` (`delete_agents`), deleting a tier sends `tier del` (`delete_tiers`).
- No drift detection and no result checking: every `event_socket::api()` response is ignored (the `$response` variable is never inspected in the edit pages). A failed ESL call is silent.
- Cache keys differ (`configuration:callcenter.conf` vs `<hostname>:...`) and both are deleted in places and only one in others (agent edit deletes only the non-hostname key). [V] [I] stale XML possible on the next reload.

**Every `callcenter_config` call and its trigger** [V]
| Command | File / function | Trigger |
|---|---|---|
| `agent add/set contact/status/reject_delay_time/busy_delay_time/no_answer_delay_time/max_no_answer/wrap_up_time` | `call_center_agent_edit.php` | agent save |
| `agent del <uuid>` (async) | `call_center::delete_agents` | agent delete |
| `agent set status <uuid> '<s>'`, `agent set state <uuid> 'Waiting'` | `call_center_agent_status.php` | supervisor changes status on the agents page |
| `agent set status` | `resources/dashboard/call_center_agents.php`; `basic_operator_panel/index.php`; `operator_panel_service.php` action `agent_status`; `do_not_disturb` class and `do_not_disturb.lua`; `core/users/user_edit.php`, `user_profile.php` (user status); `blf_subscribe.lua`; `agent_status/index.lua` (via `sched_api +5`) | dashboard widget, user status change, phone feature code |
| `agent get status`, `agent list [uuid]` | `agent_status/index.lua`, status page, widget, presence job | read |
| `tier add <ext>@<domain> <agent> <level> <pos>` / `tier set level/position` | queue edit; status page (level 1 pos 1); dashboard widget | add agent to queue / dynamic login |
| `tier del` | `call_center_queue_edit.php` (delete tier), `call_center::delete_tiers`, status page, widget | remove agent / logout from queue |
| `tier list` | status page, widget | read |
| `queue list agents|tiers|members <q>` | `call_center_active_inc.php`, `operator_panel_service::run_queue_agent_list_command` | live view polling |
| `queue unload <q>` | `delete_queues` | queue delete |
| `queue reload <q>` (+`reloadxml`) | `cmd.php` | Reload button |

**Lesson for FS-ENRS** [I]: FS-CC already does better (generate-and-merge file, backup, atomic write, reload-if-empty, drift check, result checking; see section 10). From FusionPBX keep only the idea of a feature switch for "tiers in XML vs dynamic login" (`queue_login` static/dynamic) if ENRS ever needs agent-self-service queue membership.

---------------------------------------------------------------------
### 3. Strategies, priorities, waiting behaviour

**How it works**
1. Strategy picker in `call_center_queue_edit.php` offers exactly 9 values [V]: ring-all, longest-idle-agent (default), round-robin, top-down, agent-with-least-talk-time, agent-with-fewest-calls, sequentially-by-agent-order, sequentially-by-next-agent-order, random. (This is mod_callcenter's full list.)
2. Priority model = mod_callcenter's: tiers (level 1 first; with `tier_rules_apply` + `tier_rule_wait_second` a caller waits that long before the next level is tried; `tier_rule_wait_multiply_level` multiplies by level; `tier_rule_no_agent_no_wait` skips the wait when no agent at the level). Caller priority = `cc_base_score` (set from `queue_time_base_score_sec`) + time waited; `queue_time_base_score` system|queue picks whose clock counts. [V] fields; [I] semantics from mod_callcenter.
3. Wait experience: greeting file (`queue_greeting`, recording or phrase/say/tone), MOH (`queue_moh_sound`, from recordings/streams/tones picker), `announce-sound` + `announce-frequency` (periodic message, off unless `announce_sound_xml` default setting is true), `cc_exit_keys` (press key to leave queue, falls through to timeout action).
4. A helper hook [V] `FP:app/switch/resources/scripts/app/call_center/resources/scripts/announce_break.lua`: on `callcenter::info` `bridge-agent-start` it runs `uuid_break` on the member so a playing announcement stops when the agent answers (needs a manual lua.conf hook).
5. Limits: `queue_limit` (dialplan `limit hash` -> congestion cause), `queue_max_wait_time` (0 = unlimited), `queue_max_wait_time_with_no_agent` (default 90) and `..._time_reached` (default 30): caller leaves when nobody is logged in.
6. Overflow = `queue_timeout_action`: one dialplan action (transfer/voicemail/ring group/IVR/hangup) run after the `callcenter` app returns, for any exit (timeout, no agent, exit key). [V] no retries, no per-reason branching, no "keep my place".
7. Abandoned: `queue_discard_abandoned_after` (default 900 s) and `queue_abandoned_resume_allowed` are mod_callcenter params: let a hung-up caller who calls back within N seconds resume their place. [V] fields; [I] semantics.
8. Position announcement: field `queue_announce_position` exists but nothing consumes it [V by grep]. No estimated wait.

**Strengths**: full mod_callcenter parameter set exposed with sensible defaults; dialplan generated per queue.
**Weaknesses**: single timeout action for all reasons; no hours/holiday gating; position announce is a dead setting; announce-sound only works if a global default is flipped.

**Lesson** [I]: FS-CC already exceeds this (section 10). Nothing to adopt except keeping the `announce_break` trick: when a queue plays a periodic announcement over MOH, stop it on `bridge-agent-start`. FS-CC's position announcer plays over MOH with `uuid_displace` (`CC:backend/services/positionAnnouncer.js`); check it also breaks playback when the agent bridges. [?] not checked in FS-CC.

---------------------------------------------------------------------
### 4. Agent login / logout and states

**How it works (phone, feature codes)**
1. Dialplans in `FP:app/dialplans/resources/switch/conf/dialplan/`: `200_agent_status.xml` = `*22` (login/logout toggle; `*22<id>` or `agent+<id>` for a named agent), `210_agent_status_id.xml` = `*23` (asks for ID and PIN), `215_agent_status_break.xml` = `*24` (break toggle). All are `global="true"` so they work from any context. [V]
2. `FP:app/switch/resources/scripts/app/agent_status/index.lua`: answers; reads agent id (from `sip_from_user` or digits) and PIN (digits, 3-20) unless `agent_authorized=true`; SQL `select * from v_call_center_agents where domain_uuid and (agent_id = x or agent_name = x)` plus `agent_password = pin` when not pre-authorised. [V] PIN stored and compared in plain text.
3. Gets current state with `callcenter_config agent get status <uuid>`. Rule [V]: no action var: if currently "Available" then logout else login; action `break`: toggle "On Break" <-> Available; explicit login/logout supported.
4. Applies it with `sched_api +5 none callcenter_config agent set status <uuid> '<Available|Logged Out|On Break>'` (5 s delay so the confirmation prompt plays first), updates `v_users.user_status`, fires `PRESENCE_IN` events (proto `agent`) to light/clear BLF lamps for `agent+name@domain` and `agent_id@domain`, plays a prompt, shows the status on the phone display with `uuid_display`.
5. Status values [V]: Available, Available (On Demand), On Break, Logged Out; the admin pages and operator panel also accept "Do Not Disturb" (which sets Logged Out in mod_callcenter and a DND flag on the extension).

**How it works (web)**
- `FP:app/call_centers/call_center_agent_status.php` (permission `call_center_agent_view`): table of agents x queues with a status dropdown; static mode = one status per agent; dynamic mode (`queue_login=dynamic`) = per-queue login: Available => `tier add <queue> <agent> 1 1`, Logged Out => `tier del`. Reads state with `agent list`, `tier list`, `queue list agents <q>`. Fires BLF presence through class `call_center_notify`.
- Dashboard widget `FP:app/call_centers/resources/dashboard/call_center_agents.php` (widget group `agent`): a logged-in agent sees their own queues and sets status per queue (saves `agent_status` to the agent row, `agent set status`, tier add/del). 
- Cron job `FP:app/call_centers/resources/jobs/call_center_agents.php` (documented as a per-minute cron): reads `agent list`, re-sends `PRESENCE_IN` so BLF lamps recover after a restart. [V] It builds the event for the `agent_id` variant by overwriting the first event string (the name-based event is never sent) - looks like a bug.
- Operator panel (`FP:app/operator_panel/resources/classes/operator_panel_service.php`, action `agent_status`, permission `operator_panel_manage`): supervisor sets status over websocket; resolves agent by name inside the subscriber domain, then `agent set status <uuid>` and updates `v_call_center_agents.agent_status`. `basic_operator_panel/index.php` does the same for the logged-in user's own status.

**Strengths**: login from any phone with feature codes + PIN; BLF lamp feedback; works with no web session.
**Weaknesses / risks**
- [V] Break has no reason codes; status is one global value per agent (comment in the widget: "only one agent status not one per queue"), so per-queue availability is faked with tier add/del.
- [V] No break time limits, no history table for status changes: statuses are not logged anywhere in FusionPBX (mod_callcenter keeps only `last_status_change`). [I] so no login hours, no break time reports.
- [V] Plain-text agent PIN.
- [I] Sync gap: PIN script and widget set status without updating `agent_status`/with different rules.

**Lesson** [I]: FS-CC has a full state machine with sessions, state events and break codes (`CC:backend/services/agentSessionService.js`, tables `agent_sessions`, `agent_state_events`, `break_codes`). One FusionPBX idea worth a note: a desk-phone feature code for login / break (`*22`, `*24`) for agents who do not use the browser desk; FS-CC agents are WebRTC only, so skip unless a customer uses hard phones.

---------------------------------------------------------------------
### 5. Real-time view and supervision (listen / whisper / barge)

**How it works - Call Center Active** (`FP:app/call_center_active/`)
1. Queue list `call_center_queue.php` (permission `call_center_active_view`) -> `call_center_active.php?queue_name=<uuid>`.
2. The page loads `call_center_active_inc.php` by plain AJAX and replaces the div every `call_center/refresh` setting (default 1500 ms; <=120 = seconds, >=500 = ms). [V] Polling, no websocket, no push.
3. Each poll runs three ESL commands: `callcenter_config queue list tiers <q>`, `queue list agents <q>`, `queue list members <q>`; agent names mapped from `v_call_center_agents` cached in the PHP session.
4. Agent table columns [V]: name, extension (parsed from contact), status, state, time since status change, time since last bridge end, missed (`no_answer_count`), answered (`calls_answered`), tier state, level, position. "Wrap Up Time" is a UI-computed pseudo state: if `now - last_bridge_end < wrap_up_time` the state label is overwritten. Filter by status (available / not available / on break / logged out) done in JS from `data-agent-status`.
5. Member table: time in queue, caller name/number, state (Waiting / Trying / Answered / Abandoned), serving agent; counters waiting / trying / answered above it.
6. Buttons (permission `call_center_active_options`) call `call_center_exec.php` (token + permission + domain-of-channel check via `uuid_getvar domain_name` / presence_id / cc_queue):
   - `eavesdrop`: `originate {...}user/<my ext>@domain &eavesdrop(<uuid>)` - rings the supervisor's own phone, then listens.
   - `uuid_transfer <uuid> -bleg <my ext> XML <domain>` ("transfer" a member's other leg to me) and `uuid_pickup` (take the call).
   - `bridge`: click-to-call an agent from the supervisor's extension.
7. Whisper/barge: not in this page. [V] `operator_panel_service.php` actions `whisper` and `barge` (permissions `active_call_whisper`, `active_call_barge`; `eavesdrop` = `operator_panel_eavesdrop`) send `bgapi originate {...}user/<ext>@domain &eavesdrop(<uuid> whisper|barge)`; refuses when the supervisor's extension is already on that call. Also star-code `*33<ext>` -> `eavesdrop.lua` (optional PIN `pin_number`, finds the channel by `presence_id` in the `channels` table, `eavesdrop` app). FreeSWITCH's own eavesdrop DTMF keys (the mode keys) are not documented in this code. [?]
8. Operator panel push path [V]: `operator_panel_service` (a systemd-style PHP websocket service) subscribes to FreeSWITCH events incl. `callcenter::maintenance` [V; note the real mod_callcenter subclass is `callcenter::info` - `callcenter::maintenance` is the subclass name used here; FS-CC subscribes to `callcenter::info`, `CC:backend/services/eslService.js:120`], and broadcasts topic `agent_stats` every `agent_stats_interval` (default 10 s per file header) after polling `callcenter_config queue list agents <q>` per queue on its own short-lived ESL socket with a timeout. Payload: agent_name, status, state, calls_answered, talk_time, last_bridge_start, queue. So the "push" is a timer poll fan-out, not event-driven. [I]
9. Dashboard widget `call_center_agents` is for agents' own status only, not queue stats. [V] No queue-level realtime widget (waiting count, longest wait) in this clone; `call_center_wallboard` is referenced by permission `call_center_wallboard` and a button in queue edit, but the app folder is absent here. [V]

**Strengths**: simple, works with stock FreeSWITCH; per-call domain check before eavesdrop/transfer; whisper/barge exist in the operator panel with permission names.
**Weaknesses**: 1.5 s polling x 3 ESL commands per viewer is heavy; "Wrap Up" state is cosmetic; agent state "Trying/Offering/Active Inbound" logic is string-matched; no per-queue SLA/longest-wait/occupancy numbers; no alerts; no force-logout/force-hangup per agent from this page; no audit of who listened to what (grep for audit found none in `call_center_exec.php`). [V]

**Lesson** [I]: FS-CC Live Operations (LO-1..LO-6, `CC:backend/controllers/monitorController.js`) is clearly better: eavesdrop on the agent leg so key 2 never reaches the customer, DTMF mode switch with `uuid_recv_dtmf`, supervisor_actions audit table. Nothing to adopt. One safety detail to compare: FusionPBX refuses whisper/barge when the supervisor's extension is already on the call; check FS-CC does the same [?].

---------------------------------------------------------------------
### 6. CDR, missed/abandoned, recording, reports

**How it works (CDR)**
1. xml_cdr (`FP:app/xml_cdr/resources/classes/xml_cdr.php`) parses the FreeSWITCH CDR XML and stores these call-centre columns in `v_xml_cdr` [V app_config.php]: `cc_side` (member | agent), `cc_member_uuid`, `cc_member_session_uuid`, `cc_queue`, `cc_queue_joined_epoch`, `cc_queue_answered_epoch`, `cc_queue_terminated_epoch`, `cc_queue_canceled_epoch`, `cc_cancel_reason`, `cc_cause`, `cc_agent`, `cc_agent_uuid`, `cc_agent_type`, `cc_agent_bridged`, plus `call_center_queue_uuid` (from the dialplan var, else resolved from `cc_queue` extension).
2. Missed-call rule [V]: `cc_side = agent` leg => never "missed"; `cc_side = member` with `cc_cause = cancel` => `missed_call = true`, status `missed`; agent leg with billsec 0 => status `no_answer`. So an abandoned queue caller is shown as "missed".
3. UI: CDR list filter by queue (`call_center_queue_uuid`, permission `xml_cdr_search_call_center_queues`/`xml_cdr_call_center_queues`), by side (`xml_cdr_cc_side`); agent legs hidden unless `xml_cdr_cc_agent_leg`. [V]
4. Statistics page `xml_cdr_statistics_inc.php`: hourly volume / answered / missed / ASR / ALOC per hour window, excludes agent legs from "answered". [V] Not queue-specific, no wait times, no SLA, no abandon rate, no per-agent table. `xml_cdr_report.php` is a CSV-style report that includes `cc_side`. [V]
5. Missed-calls Lua (`missed_call` var in ring_groups, follow_me, voicemail, failure_handler, hangup) is for extension/ring-group misses, not queues. [V]
6. No wrap-up/disposition table, no callback table, no QM tables. [V] (searched `callback`: only DISA callback scripts and websocket callbacks; no call-centre callbacks.)

**Recording of queue calls** [V]: (a) queue-level: `queue_record_template` = recordings dir + domain + `archive/` + `call_center/record_name` default setting; mod_callcenter records the member leg. (b) agent-level: `agent_record` true => `record_session` on pre-bridge added to the agent contact in the XML handler. (c) `app/call_recordings` lists files. No consent announcement, no legal hold, no retention job tied to queues. [?] general recording retention was not studied here.

**Waveform page**: `FP:app/call_centers/waveform.php` is an audio helper for greeting/MOH preview (not a report).

**Lesson** [I]: the column list is a handy checklist of what mod_callcenter puts in CDR. FS-CC does not use CDR XML for reports; it builds `calls`/`agent_history` from ESL events (section 10), so confirm FS-CC also stores `cc_cancel_reason` (NO_AGENT_TIMEOUT / TIMEOUT / exit key) for reporting why a caller left. [?] not found in `calls` columns I read.

---------------------------------------------------------------------
### 7. FIFO alternative (mod_fifo)

- `FP:app/fifo` (`v_fifo`, `v_fifo_members`): FIFO name/extension, `fifo_agent_queue`/`fifo_agent_status` (star codes for member login/logout), `fifo_strategy` (longest_idle_agent -> `waiting_longer`, simultaneous -> `more_ppl`), `fifo_timeout_seconds`, `fifo_exit_key/action`, `fifo_music`; members with `member_contact`, `member_call_timeout`, `member_simultaneous`, `member_wrap_up_time`, `member_enabled`. Dialplan generated in `fifo_edit.php`. [V]
- `FP:app/fifo_list`: `fifo list` over ESL -> XML report, interactive page and `fifo_exec.php`. [V]
- Also `*800<ext>` queue-an-extension dialplan (`290_number_queue.xml`, `extension_queue.lua`; disabled `560_extension_queue.xml`): a per-extension FIFO so callers wait for a busy colleague. [V]
- [I] mod_fifo is a simpler "one queue, members log in with a star code" tool: no tiers, no abandoned handling, no stats. Fine for small teams; irrelevant for ENRS.

---------------------------------------------------------------------
### 8. Recent evolution (git log -- app/call_centers, newest first) [V]
Mostly security hardening (871512d3e cid prefix `${}` sanitising; 64c40b9be tier domain check; 101410f1e + d06dc39f9 + d45dc5903 agents/waveform input validation, domain checks; 1f380c2b2 token on the queue command script), then convenience: 5a36c1bcc write announce_sound only when `announce_sound_xml`; 180046824 queue limit (`queue_limit`); 56aee8a1d agent removal checkboxes + cache clear; 89e95fb03 cache delete; e75732c7a queue record; 26b98cfdf `announce_break.lua`; dashboard widget standardisation. [I] No new contact-centre capability in recent history - the module is in maintenance mode; operator panel is where new work happens (websocket service).

Permission names worth noting [V `FP:app/call_centers/app_config.php`]: `call_center_queue_view/add/edit/delete`, `call_center_agent_*`, `call_center_tier_*`, `call_center_log_*`, `call_center_all` (see all domains), `call_center_queue_context`, `call_center_destinations`, `call_center_announce_sound/frequency/position`, `call_center_outbound_caller_id_*`, `call_center_email_address`; `call_center_active_view/options`; group "agent" gets only `call_center_queue_view` by default. [I] field-level permissions are a nice pattern for hiding advanced queue options from basic admins.

---------------------------------------------------------------------
### 9. Comparison table: FusionPBX vs FS-CC

FS-CC facts verified in `CC:` (main bb9445b3). Legend: FP = FusionPBX.

| Capability | FusionPBX (how) | FS-CC (how, file) | Who is better and why | Missing in both | Adopt / design differently |
|---|---|---|---|---|---|
| Queue/agent/tier admin | PHP forms over 3 tables; dialplan row generated per queue (`call_center_queue_edit.php`) | Admin API `CC:backend/routes/queues.js` + `controllers/queuesController.js`, tables `queues`, `agents`, `agent_tiers`; ~40 options in `CC:services/queueOptions.js` (QUEUE_OPTIONS list with validation, ranges) | FS-CC: validated option registry, audit of changes (`queueChanges`), tier level 1-10 / position 1-100 validation | Skills/proficiency routing (mod_callcenter has none) | Keep FS-CC. Possible small idea: field-level permissions for advanced options |
| Writing callcenter config | XML handler Lua builds `callcenter.conf` from DB on each cache miss; DSN = main DB; plus ESL patch commands | `CC:utils/queueXml.js` `generateCallcenterXml` -> `safeWriteCallcenterXml` (merge with customer entries, backup, temp+rename, atomic) -> `reloadxml` -> `applyPortalQueuesLive` (queue load, reload only when empty, unload removed); config dir discovery `resolveConfDir` | FS-CC: safe file ownership marker, backups, no clobbering of other queues; FP: always in sync because XML is generated live | Hot reload of a queue that has callers waiting (both defer) | Keep FS-CC. FP's XML-handler approach would remove the file/mount problem but needs FreeSWITCH to reach the app DB (mod_xml_curl or Lua) - a bigger design change, not justified |
| Pushing runtime state | ESL `callcenter_config agent add/set`, `tier add` on save; results ignored | `CC:services/eslService.js` `cc.*` helpers (lines ~265-317) and `pushToFreeSWITCH()` at startup (queue load, agent add/set x8, tier add) after `waitForModCallcenter` | FS-CC: waits for the module, checks "-ERR", re-syncs on every ESL (re)connect | - | Keep |
| Drift detection | none | `queueDrift` / `checkQueueDrift` compare DB vs `callcenter_config queue list`; `GET /api/queues/drift` | FS-CC clearly | - | Keep |
| ESL events | ENRS-like only in operator panel (`callcenter::maintenance` subscription) | `callcenter::info` handler `handleCallcenterEvent`: agent-status-change, agent-state-change, member-queue-start, member-abandoned, bridge-agent-start/end, agent-offering, agent-no-answer, member-queue-end -> tables `calls`, `agent_history`, `agent_state_log`, `queue_stats_hourly` | FS-CC: event-sourced history it owns; FP has no history | Event replay if backend was down (FS-CC reconciles via `syncActiveCalls`, reaper every 30 s) | Keep |
| Agent login/logout | Feature codes `*22/*23/*24` + PIN (`agent_status/index.lua`), web status page, widget | Browser desk: agent PIN login `POST /api/agent/login`, `POST /api/agent/status` (`agentDeskController.agentSetStatus`), VALID statuses, phone-offline guard (409 PHONE_OFFLINE) | FS-CC for WebRTC desk; FP better for hard phones/BLF | Hard-phone feature codes in FS-CC | Optional later: DTMF feature code for hard-phone agents (not on roadmap). Audit S5: sign-out during a call hangs up customer - fix is already in plan F-1 |
| Break codes / reasons | none (On Break only) | `break_codes` table, agent-selectable codes, snapshot on `agent_state_events.break_code`, system code PHONE_OFFLINE | FS-CC | Break time limits (audit: advisory) | Keep |
| Sessions / time in state | none (only `last_status_change` live) | `agent_sessions`, `agent_state_events`, advisory-lock transitions (`agentSessionService.js`), reconcile on startup | FS-CC | Wrap-up as real state (audit N6) | Keep |
| Live queue view | AJAX poll 1.5 s x 3 ESL commands per viewer (`call_center_active_inc.php`) | Live Operations command centre, socket push + REST (audit: accepted quality bar) | FS-CC | Per-agent socket rooms (audit S3), queue-card query limits (S7) | Do not copy polling |
| Supervisor monitor | `eavesdrop` originate (call_center_active), whisper/barge in operator panel, `*33` + PIN | `CC:controllers/monitorController.js`: originate to supervisor + `&eavesdrop(<agent leg>)`, DTMF mode via `uuid_recv_dtmf` (listen 0 / whisper 2 / barge 3), stop with `uuid_kill`, `supervisor_actions` audit | FS-CC: eavesdrops agent leg (safe whisper), audited, mode switch live | - | Verify FS-CC refuses a supervisor already on the call [?] (FP has this check) |
| Force hangup / transfer | `uuid_transfer -bleg` / pickup buttons | `callControlController.forceHangup` (`uuid_kill`), Live Ops LO-6 | Similar; FS-CC audited | Force transfer to queue | - |
| Wrap-up | `agent_wrap_up_time` (mod_callcenter state); UI shows "Wrap Up Time" computed | `agents.wrap_up_time` pushed to mod_callcenter; `disposition_codes`, `queue_disposition_codes`, `call_wrapups`, desk `POST /calls/:uuid/wrapup`, "Ready now" | FS-CC for outcomes; FP none | Real server-side wrap-up state, outbound outcomes (audit N6) | Keep plan BP-B |
| Strategies | 9 mod_callcenter strategies in dropdown | `queues.strategy` (9 per audit summary) | Tie | Skills, caller priority/VIP | Design RT-1 as a routing layer in front or tier tricks; do not copy anything from FP |
| Waiting behaviour | greeting, MOH, announce-sound (off by default), exit keys, position field unused | MOH, announce, position announcer service (`positionAnnouncer.js`, uuid_displace over MOH, TTS files), recording notice `cc_consent.lua` | FS-CC | Estimated wait time; stop announce on bridge (FP `announce_break.lua`) | Check the break-on-bridge in FS-CC position announcer [?] |
| Business hours | none in call centre (use time_conditions app) | `schedules`, `schedule_hours`, `schedule_closures`, `queue_schedule`; `hoursFileService` writes per-queue files read by `freeswitch/scripts/cc_hours.lua` (fails open) | FS-CC | - | Keep |
| Overflow / max wait action | single `queue_timeout_action` dialplan step | `queue_overflow` table; `overflowFileService` -> `cc_overflow.lua` (retries, announce, final: hangup/voicemail/transfer/queue/callback; reasons NO_AGENT_TIMEOUT / TIMEOUT) | FS-CC | Overflow on queue size / EWT threshold | Keep |
| Callbacks | none | `queue_callback_settings`, `callbacks`, `callback_attempts`; agent preview dial, retries, calling hours (`callbackService.js`); IVR/overflow can add a caller callback via CUSTOM event `fscc::overflow` | FS-CC | Keep-place (virtual hold) callback with auto dial (audit M8 S6, live-call change) | Keep |
| Abandoned handling | `discard_abandoned_after`, `abandoned_resume_allowed` params only | Same two params in QUEUE_OPTIONS + `calls.abandoned`, abandoned split into agent vs queue (`metricsSql.abandonedAgent/Queue`) | FS-CC for reporting | - | Keep |
| Recording | queue `record_template`, agent `record_session` | `call_recordings`, `recording_enabled` per queue, consent notice, legal hold, retention job `recordingCleanup.js` (keep days, 02:00, advisory lock), storage provider | FS-CC | PCI pause, encryption at rest, per-queue retention (audit) | Keep |
| QM scoring | none | `qm_forms`, `qm_form_versions`, `qm_form_queues`, `qm_evaluations`, `qm_answers`, `qm_disputes`; `qmScore.js` | FS-CC | Calibration | Keep |
| Reports / SLA | generic hourly ASR/ALOC; CDR filter by queue; no SLA | `reports.js`: queue-performance, agent-performance, agent-daily, ivr-paths, call-reasons, call-volume, cdr, export, agent-sessions, agent-activity, break-history, call-history; one SLA formula `slaPct` = answered within target / (answered + all abandoned) (`metricsSql.js`), `queues.sla_seconds` | FS-CC (but audit: "offered" counted 3 ways, fake zeros, caps) | Interval reports, scheduled/saved reports (audit R-1) | Keep R-1 plan; use FP CDR column list only as a checklist |
| Realtime to browser | operator-panel websocket, timer-poll of `queue list agents` | socket.io `ccEvents` (`agent:status`, `call:enqueued`, ...) | FS-CC (event-driven), but audit S3 (every agent gets all events) | Per-agent rooms | Fix S3 in F-1 |
| Multi-tenancy | domain_uuid on every row, per-domain ESL checks | single-tenant by owner decision; roles admin/supervisor only | Not comparable | - | Never add tenants/SUPER_ADMIN/OPERATOR/VIEWER to FS-CC (owner decision) |
| Permissions | ~25 call_center_* permissions incl. field-level | 2 roles, 8 supervisor permissions + optional queue scope | FP finer grained; FS-CC simpler | Queue scope for live views (audit S4) | Consider per-field hiding only if admin UI grows |
| Fifo/simple queue | `fifo` + `*800` | none | FP offers a simpler option | - | Not needed |

---------------------------------------------------------------------
### 10. FS-CC key facts re-verified in code (read-only)

- [V] `CC:backend/utils/queueXml.js`: `generateCallcenterXml()` builds root `<configuration name="callcenter.conf">` with `<queues>` (queue name = DB `queues.name`, params from `queueParamLines`), tiers as children of each queue, and `<agents>` (status written as Logged Out; max-no-answer, wrap-up-time, reject/busy/no-answer delay). `safeWriteCallcenterXml` merges, backs up (mode 0600), temp file + rename. `writeAndReloadXml` then `reloadxml` and `applyPortalQueuesLive`. Triggered by `POST /api/queues/export-xml` (admin only, `routes/queues.js:34`) - the audit notes this "Apply to FreeSWITCH" action is not yet audited (S8).
- [V] `CC:backend/services/eslService.js`: ESL subscribes to `CHANNEL_CREATE CHANNEL_ANSWER CHANNEL_EXECUTE DTMF CHANNEL_HANGUP_COMPLETE RECORD_STOP CUSTOM callcenter::info fscc::overflow` (line 120). The `cc` object wraps every `callcenter_config` verb (agent add/del/set status/state/param, queue load/reload/unload/count/list, tier add/del/set state/level/position). `queueSetParam` exists but mod_callcenter 1.10.12 has no queue set API, so parameters only change via XML (comment lines 520-523).
- [V] Startup: `runStartupSequence` -> `waitForModCallcenter` -> `pushToFreeSWITCH` -> `syncActiveCalls` -> `syncAgentStates` -> `agentSession.reconcileOnStartup` -> reaper every 30 s.
- [V] Agent states: valid statuses Available / On Break / Logged Out (no "On Demand" by design), break codes with `agent_selectable`, `PHONE_OFFLINE` system code, 409 when going Available with offline phone.
- [V] SLA: single formula in `metricsSql.slaPct`; ASA and talk time intentionally differ between controllers (audit BP-D/E).
- [V] Callbacks are agent-driven preview dialling, not automatic keep-place callbacks.
- [V] Not found in FS-CC (agrees with audit): skills routing, caller priority, estimated wait, automatic callback, PCI pause.

---------------------------------------------------------------------
### 11. Mermaid: call flows

#### FusionPBX
```mermaid
sequenceDiagram
  participant C as Caller
  participant FS as FreeSWITCH dialplan
  participant MC as mod_callcenter
  participant DB as PostgreSQL (v_call_center_* and mod_callcenter tables)
  participant A as Agent phone
  participant CDR as v_xml_cdr
  participant UI as Web UI (call_center_active)
  C->>FS: dial queue extension (dialplan generated by queue_edit)
  FS->>FS: answer, limit, sound_prefix, greeting, cc_base_score, cc_exit_keys
  FS->>MC: callcenter app ext@domain
  MC->>DB: queue params via XML handler (callcenter.conf.lua), runtime members/agents/tiers
  loop strategy + tiers
    MC->>A: originate agent contact (call_timeout, optional confirm)
    alt answers
      A-->>MC: answer -> bridge, optional record_session
    else no answer
      MC->>MC: agent no-answer delay, max-no-answer -> status
    end
  end
  alt max wait / no agent / exit key
    MC-->>FS: return
    FS->>C: queue_timeout_action (transfer, voicemail, hangup)
  end
  MC->>MC: wrap_up_time then agent Waiting again
  FS->>CDR: CDR XML with cc_* vars (member leg + agent leg)
  UI->>MC: poll callcenter_config queue list tiers/agents/members every 1.5 s
```

#### FS-CC equivalent
```mermaid
sequenceDiagram
  participant C as Caller
  participant FS as FreeSWITCH dialplan
  participant L as cc_hours.lua / cc_consent.lua / cc_overflow.lua
  participant MC as mod_callcenter
  participant BE as FS-CC backend (ESL)
  participant PG as PostgreSQL (queues, agents, calls, agent_history ...)
  participant A as Agent desk (WebRTC)
  participant UI as Live Operations / Reports
  C->>FS: dial queue / IVR route
  FS->>L: hours check (fail open), recording notice
  FS->>MC: callcenter app (queue from callcenter.conf.xml)
  MC-->>BE: CUSTOM callcenter::info member-queue-start
  BE->>PG: INSERT calls (waiting)
  MC->>A: agent-offering
  BE->>PG: agent_history ring_start
  alt answers
    MC-->>BE: bridge-agent-start
    BE->>PG: calls answered, agent_history talk_start
  else no answer
    MC-->>BE: agent-no-answer
    BE->>PG: missed=true, agent status On Break
  end
  alt caller leaves or max wait
    MC-->>BE: member-abandoned / member-queue-end
    FS->>L: cc_cancel_reason -> overflow rule (retry, voicemail, transfer, queue, callback)
  end
  BE->>PG: wait/talk seconds, queue_stats_hourly
  A->>BE: wrap-up outcome (call_wrapups), Ready now
  BE-->>UI: socket events (ccEvents) + REST for reports
```

---------------------------------------------------------------------
### 12. Lessons for FS-ENRS (summary) [I]
1. FusionPBX contact-centre is a thin config shell; do not model ENRS on it. FS-CC (not ENRS) already owns this domain and is ahead.
2. Idea worth borrowing for any ENRS ESL-driven config: always check the `-ERR` response of every ESL write, and show the result to the admin (FusionPBX ignores it, FS-CC checks).
3. "Config in DB, runtime state in the module" split: keep status out of config tables; FS-CC syncs back with `syncAgentStates`.
4. Stop a looping announcement the moment the agent answers (`announce_break.lua` idea) - applies to ENRS announcement-over-wait features too.
5. Field-level permissions are a cheap way to hide advanced options.
6. Avoid: plain-text PINs, polling ESL per viewer, silent cache-key mismatches, dead settings in forms.


## Part 5 — Areas F (WebRTC / softphone), G (provisioning), H (CDR, recordings, reporting)


Commit studied: FusionPBX 39274834 (5.7.2-12). Read-only study. Marks: [V] verified, [I] interpretation, [?] not verified.
Prefixes: FP: = FusionPBX, CC: = FS-CC main, EN: = FS-ENRS research worktree.

---------------------------------------------------------------------------
## F. WebRTC / softphone
---------------------------------------------------------------------------

### F1. Is there a browser phone in FusionPBX core?

**Answer: no.** [V] A tree-wide search for webrtc / verto / sip.js / jssip returns no browser-phone UI, no JS SIP library and no phone page.
Hits are only: `FP:app/switch/resources/conf/autoload_configs/verto.conf.xml`, `FP:app/modules/resources/classes/modules.php` (module catalogue labels for mod_verto and a media-streaming module),
`FP:app/switch/resources/scripts/app/follow_me/index.lua`, `FP:app/switch/resources/scripts/app/ring_groups/index.lua`, a Polycom VVX template file name, and ace/sortable JS libraries.
[V] There is a click-to-call app (`FP:app/click_to_call`) that originates a call to the user's *registered phone* via ESL; it is not a browser phone.
[I] FusionPBX relies on third-party clients (the project's separate Verto/WebRTC clients, Zoiper, Acrobits, Linphone templates under `FP:resources/templates/provision/{zoiper,acrobits,groundwire,linphone,sipnetic}`) for softphones.

#### How it works (what FusionPBX provides for WebRTC)
1. SIP-over-WebSocket is a FreeSWITCH feature (mod_sofia). FusionPBX only ships the *switch config*. [V] `FP:app/switch/resources/conf/sip_profiles/internal.xml.noload` has `ws-binding` (:5066) and `wss-binding` (:7443), both shipped with `enabled="false"`. Comment says a `wss.pem` is needed in the certs dir or one is created.
2. The sip_profiles app imports these XML params into the DB at install: [V] `FP:app/sip_profiles/app_defaults.php` loops over the XML and writes `v_sip_profile_settings` (`sip_profile_setting_name`, value, enabled). So an admin turns WSS on by enabling a setting row in the UI and reloading the profile.
3. Other WebRTC-relevant profile params present in the same file: `ext-rtp-ip` / `ext-sip-ip` (default `$${external_rtp_ip}` / `$${external_sip_ip}`; comment lists ip, `stun:host`, `host:dns`, `auto`, `auto-nat`), `rtp-ip`, TLS block (`tls`, `tls-bind-params`, `tls-sip-port` 5061, `tls-cert-dir`, `tls-version` from `$${sip_tls_version}`, `tls-verify-policy` none, `tls-verify-date` false), `apply-inbound-acl` = providers, `media_timeout` 300, `inbound-bypass-media` (disabled), `rtcp-audio-interval-msec` (disabled).
   Global vars in `FP:app/switch/resources/conf/vars.xml`: `internal_ssl_enable=false`, `internal_ssl_dir=$${conf_dir}/tls`, `external_ssl_enable=false`.
4. [V] No `dtls` / `srtp` / `rtp_secure_media` switch-side default exists in the dialplan or profiles apart from `FP:app/dialplans/resources/switch/conf/dialplan/370_is_secure.xml` (a check "secure only if TLS and SRTP"). SRTP appears only as *phone template settings* (`yealink_srtp_encryption`, `polycom_srtp_enable|offer|require`, `grandstream_srtp`, `flyingvoice_srtp_encryption` default settings in each vendor `app_config.php`). WebRTC endpoints negotiate DTLS-SRTP by themselves in FreeSWITCH; FusionPBX adds no policy around it.
5. [V] No TURN anywhere. STUN appears only as: the profile `ext-rtp-ip` comment, and phone-template settings (`stun_server`, `stun_port` in `FP:app/provision/app_config.php`; `fanvil_stun_server`, `grandstream_stun_server` default `stun.counterpath.com`), and a read-only display in `FP:app/sip_status/sip_status.php` (`stun-enabled`, `ext-rtp-ip`).
6. [V] Verto: `FP:app/switch/resources/conf/autoload_configs/verto.conf.xml` defines a profile "mine" (bind 8081, secure 8082, `secure-combined` wss.pem, `userauth` true, context `public`, `apply-candidate-acl` = `wan.auto`, `local-network` = `localnet.auto`, opus/vp8 codecs, `debug` 10). It is a stock FreeSWITCH sample, not wired to FusionPBX UI. The directory generator `FP:app/switch/resources/scripts/app/xml_handler/resources/scripts/directory/directory.lua` emits per-user `verto-context`, `verto-dialplan`, `jsonrpc-allowed-methods`=verto, `jsonrpc-allowed-event-channels` (demo, conference, presence). `follow_me/index.lua` appends `verto_contact` to the dial string when the variable `verto_enabled` is true.
   [V] The same directory generator emits `max-registrations-per-extension` per extension (from `v_extensions`) and `auth-acl`.

#### F2. `core/websockets` is NOT a SIP transport
[V] `FP:core/websockets/resources/classes/websocket_server.php` (class websocket_server, listens on `127.0.0.1:8080` by default; config key `websocket.port`), `subscriber.php` (per-client token check `is_valid_token`, permission list, token issued in a web session, optional token time limit), `permission_filter.php` (per-event-field permission gating), `websocket_client.php`, `base_websocket_system_service.php` (system services connect as clients with `ws://host:port`).
[V] Its users: `active_calls_service.php`, `active_conferences_service.php`, `operator_panel_service.php`, `system_dashboard_service.php`. It pushes FreeSWITCH events (via ESL) to the admin UI, filtered by the viewer's permissions and domain.
[I] It is a UI live-event channel (like our Socket.IO), not a phone. Design idea worth keeping: server-side per-event permission filter + session token bound to the subscriber, so a browser can never subscribe to events outside its domain/permissions.

#### Strengths
- All switch knobs for WSS exist and are editable from the UI as DB-backed profile settings.
- Per-extension `max-registrations-per-extension` and `auth-acl` in the directory (limit registrations, restrict by network).
- Websocket event channel has a real permission filter.

#### Weaknesses / risks
- No product-level browser phone, no TURN, no certificate management UI for wss.pem, no ICE config, no per-agent WebRTC enablement, no registrar HA story. WSS ships disabled; TLS `tls-verify-policy` none, `tls-verify-date` false by default.
- Verto sample is shipped with `debug` 10 and a hard-coded cert path.

#### Lesson for FS-ENRS [I]
FusionPBX gives us nothing to copy for a browser phone; FS-CC already exceeds it. Copy only: DB-backed profile settings for WSS/TLS, per-extension registration cap, event permission filter.

---

### F3. FS-CC Agent Desktop production softphone (comparison)

#### How it works (flow)
1. [V] Eligibility is decided by the server, not the browser: `CC:agent-desktop/src/features/softphone/adapters/configAdapter.js` `getSoftphoneEligibility()` / `serverAllowsWebrtc()` read `/me.webrtc_allowed`; gateway agents (`contact` contains `sofia/gateway/`) are not eligible; build kill-switch `VITE_WEBRTC_ENABLED`.
2. [V] Agent signs in with extension password typed at login (memory only). `buildCredentials()` takes extension and SIP domain from the server's **relay ticket**, never from the user or the build. No direct FreeSWITCH WSS URL exists in the client.
3. [V] Browser opens `wss://<fs-cc>/…?ticket=…` to the FS-CC backend relay `CC:backend/services/sipRelayService.js`; ticket is single-use, 256-bit, in memory, bound to agent + extension (`CC:backend/services/relayTicketStore.js`: `consume()`, max live tickets per agent, `revokeAgent()`, per-agent ticket rate limit 10/min).
4. [V] Relay checks Origin against `config.cors.origin`, rate-limits upgrades per IP (`X-Real-IP` from FS-CP nginx), caps frames (`maxPayload` 64 KiB), validates each SIP frame (`CC:backend/services/sipFrame.js`: must carry the ticket-bound extension), tracks up to 64 dialogs per connection, counts credential refusals (403 or repeated 401/407 non-stale) via `isCredentialRefusal()` and locks after N failures (close 4429). Opens an upstream WSS to FreeSWITCH `SIP_RELAY_UPSTREAM_URL` (config `CC:backend/config/index.js`: `relayUpstreamUrl`, `relayCaFile`, `relayTlsInsecure` forbidden in production, `relayMaxConnections` default 500, max 10000).
5. [V] Close codes: 4400 bad frame, 4403 forbidden, 4409 replaced (newest sign-in wins, **one relay session per agent**), 4429 auth limit, 4502/4504 upstream closed/failed.
6. [V] Library: **SIP.js 0.21.2** (`CC:agent-desktop/package.json`, `sip.js` 0.21.2). Engine is a verbatim copy of the FS-WebRTC PoC engine (`CC:agent-desktop/src/features/softphone/SOURCE.md`: commit 23ab1ce, "Local changes: None"), TypeScript, in `engine/src/{sip,services,audio,config,types,utils}`.
7. [V] `engine/src/sip/sip-client.ts` `SipClient`: UserAgent + Registerer, WSS `connectionTimeout` 10 s, `keepAliveInterval` 30 s (CRLF keep-alive), `noAnswerTimeout` 60 s, `registerExpires` 300 s (configAdapter `buildAppConfig`), `iceGatheringTimeout` 1000 ms, `earlyMedia: true` on outbound Inviter, logs redact the ticket URL (`redactUrl`).
8. [V] ICE: `iceServers: []` in both `configAdapter.buildAppConfig()` and `engine/src/config/config.ts` (comment: LAN-only lab, nothing leaves the network). **No STUN, no TURN configured.** Media is DTLS-SRTP browser to FreeSWITCH RTP ports directly (UDP 16384-32768), never through FS-CC: `CC:docs/WEBRTC_CP3C_SECURITY_REVIEW.md` line ~43. The doc also states no FreeSWITCH config change was needed beyond existing `ws-binding`/`wss-binding`.
9. [V] Call control in `engine/src/services/phone-service.ts` (`PhoneService`, 976 lines):
   - dial / answer / reject / hangup; `toggleMute()`.
   - Hold: `toggleHold()` sends a hold re-INVITE (`sendHoldReInvite`) and mutes tracks (`applyHoldMedia`).
   - DTMF: `sendDtmf()` (RFC 2833 / INFO fallback; log says "sent via ...").
   - Blind transfer: `transfer()` SIP REFER, follows NOTIFY sipfrag progress; failure keeps the customer on the call.
   - Attended (consult) transfer: `startConsult()` (customer on hold, second line), `swapCalls()`, `cancelConsult()`, `completeConsult()` (REFER with Replaces from the consult session).
   - Conference: `mergeConference()` REFERs both legs to a conference room number from `conferenceRoomFor(extension)` (30xx range), then agent joins; helper `referAndWait()`.
   - Devices: `refreshDevices()`, `selectInput()`, `selectOutput()` (audio output via setSinkId in `engine/src/audio/devices.ts`), `onDeviceChange`, `audioConstraints()` (echoCancellation, noiseSuppression, autoGainControl on), `describeMediaError()` plain-language mic errors; `unlockAudio()` for browser autoplay block; ringtone in `audio/ringtone.ts`.
10. [V] Reconnect/recovery: `engine/src/services/reconnect.ts` `ReconnectScheduler` + `backoffDelay()` (base 2 s, cap 30 s, 0-20% jitter, one pending retry, `now()` on browser `online` event). `PhoneService` fetches a **new single-use ticket per reconnect** via `ticketProvider`; reconnects on the *same* UserAgent so live call dialogs survive; fatal ticket error never cuts a live call; after WS reconnect it re-REGISTERs and reports registered from `onAccept` (bug fix noted in comment, lab 2026-11-24). Wrong password (`AUTH_FAILURE_CODES`) = no auto retry; other registration failures retry after 15 s.
11. [V] Multiple tabs: `phoneSingleton.js` = one PhoneService per page; across tabs/computers the **relay enforces one session per agent** (4409 REPLACED; losing tab stops, shows message, does not reconnect, so two desks never fight). No BroadcastChannel/Web Locks coordination between tabs [V grep: none].
12. [V] Browser support: no explicit support matrix or feature check found in the engine (uses `navigator.mediaDevices`, `RTCPeerConnection`; `describeMediaError` covers NotAllowed/NotFound). [?] Looked for `isSupported`/browser-version checks; none found.
13. [V] Tests: 12 engine/adaptor test files under `softphone/engine/tests/unit` and `softphone/__tests__` (reconnect, relay-reconnect, register-after-reconnect, transfer, release-fallback, validation, presence, stopIfIdle...).

#### Strengths (CC)
Ticket-based relay (no FS WSS exposure, no password in URL), strict origin/rate/frame checks, one-session-per-agent, good reconnect semantics, full transfer/conference set, plain-language errors.

#### Weaknesses / risks (CC)
- `iceServers` empty: agents behind symmetric NAT/corporate firewalls or on mobile networks will have one-way or no audio; no TURN fallback. Fine on LAN, not for remote agents.
- Relay ticket store and one-session-per-agent are in-memory, single backend instance (file comment says so); horizontal scaling needs shared store.
- Media UDP range must be open to the internet for remote agents.
- Conference room numbers 30xx derived from extension: collision risk if two agents map to the same room [I, not verified].
- Engine is a frozen copy (any change must go via FS-WebRTC first); keeps two repos in lock-step.

#### Lesson / [I] production architecture recommendation (for FS-ENRS or shared)
1. **WSS edge**: terminate browser WSS at a reverse proxy (nginx/HAProxy) or at the FS-CC style relay; FreeSWITCH WSS (7443) reachable only from the relay/edge subnet. Keep the ticket pattern (single-use, short-lived, bound to user+extension) and per-agent session cap.
2. **TURN**: deploy coturn (UDP 3478 + TLS 5349 and 443 fallback) with time-limited HMAC credentials issued by the same ticket endpoint; put the list into `iceServers` per session instead of build-time; keep STUN public-less (own coturn) for offline/air-gapped sites. Add `ext-rtp-ip` and a bounded RTP range on FreeSWITCH and `apply-candidate-acl` equivalents (for Verto) so only reachable candidates are advertised.
3. **Certificates**: a real CA-issued cert (internal CA for offline sites) for the WSS host, one name for both the web UI and WSS, automated renewal; FreeSWITCH-to-relay upstream uses a pinned CA (as CC `relayCaFile`), never `tls-verify-policy none` in production.
4. **NAT**: media DTLS-SRTP direct to FS public IP when remote agents exist; otherwise through TURN. Document needed ports (WSS 443, UDP RTP range, TURN).
5. **Registrar scale**: FreeSWITCH registrations live in the sofia profile DB (sqlite by default, switchable to ODBC/PG for shared state) with `max-registrations-per-extension`; for many agents run several FreeSWITCH nodes behind SIP-aware routing (kamailio/opensips) or relays sharding by extension; registration expiry 300 s as CC does.
6. **Failover**: client-side reconnect with fresh ticket (CC already does); ticket store in Redis for multiple backends; relay health endpoint + upstream pool; on FS failover the browser re-REGISTERs automatically.
7. **Policy**: server-decided eligibility per agent (CC pattern), codec opus first, SRTP mandatory for WebRTC profile.

---------------------------------------------------------------------------
## G. Provisioning (phones)
---------------------------------------------------------------------------

### G1. How a phone fetches its config

#### How it works
1. Phone requests an HTTP(S) URL (server rewrite rules map vendor-specific paths to one entry point). [V] `FP:app/provision/index.php` is the single entry point; session disabled (`$no_session`), `FP:app/provision/resources/classes/provision.php` `provision::resolve_from_path()` infers mac/file/ext from the request path with vendor patterns (`{$mac}.cfg`, `{$mac}.boot`, `{$mac}-registration.cfg`, `{$mac}-directory.xml`, `{$mac}_extern.xml`, `{$mac}-smartblf.cfg` ...).
2. Device address (MAC) is taken from, in order: request parameters (`mac`), URL path, Cisco `name=SEP...`, Escene user-id file, or **User-Agent** parsing for Yealink, Mitel/Aastra, Audiocodes, Fanvil, Flyingvoice, Grandstream, HTek, Panasonic, Snom (index.php lines ~140-205). Normalised to lower-case hex with non-hex removed.
3. Lookup: `select ... from v_devices d, v_domains n where device_address = :device_address and d.domain_uuid = n.domain_uuid` (optionally also filtered by domain name when global default setting `provision/http_domain_filter` is set). Result gives `device_uuid`, `domain_uuid`, `device_user_uuid`, `device_vendor`, `device_template`.
4. Optional remote validation: if `$_SERVER['auth_server']` is set, index.php posts mac+secret to that URL and 404s on "false".
5. Vendor fallback `device::get_vendor($mac)` (`FP:app/devices/resources/classes/device.php`, OUI table by MAC prefix) and `device::get_vendor_by_agent($agent)`.
6. Gates in order: `provision/enabled` (default setting) else 404; unknown device and `auto_insert_enabled` false -> 404; **CIDR allow list** (`provision/cidr`, uses `check_cidr`) else 404 + syslog; **HTTP auth** digest or basic (`http_auth_enabled` default true, `http_auth_type`, `http_auth_username`, `http_auth_password` stored as default settings; digest nonces kept in a file store with TTL, single-use, atomic rename; basic uses `hash_equals`); optional **password query parameter** (`provision/password`) compared with `hash_equals`, failures logged to syslog LOG_AUTH for fail2ban.
7. Render: `new provision([...])->render()` (provision.php `render()`). Steps: sanitise file name (strip `..`, slashes), load `provision` settings array, read `v_devices` row (`device_enabled` false -> 404, update `device_provisioned_date/method/ip/agent` at most every 30 s), resolve template (device template; else template of another phone of same model; else user-agent -> template map for "1-hit" auto provisioning; auto-insert creates a `v_devices` row), merge **profile settings then device settings** (`v_device_profile_settings`, `v_device_settings` in category provision) into the variable array, build lines, keys, contacts, time zone/DST variables, then template engine renders the file.
8. Template engine: `FP:resources/classes/template.php` `template` supports `smarty` (default), `raintpl`, `twig` chosen by default setting `provision/template_engine`; variables are `assign()`ed. Templates live in `FP:resources/templates/provision/<vendor>/<model>/` (e.g. `yealink/t46s/{$mac}.cfg`, `y000000000066.cfg`, `directory.xml`, `favorite_setting.xml`, `{$mac}.boot`); the template directory can be overridden by a `domain_name` sub-directory or by `provision/path` / `template_dir` (checked in `provision::__construct`, probes `/usr/share/fusionpbx/templates/provision` and `/etc/fusionpbx/...`). Vendors present: 2n, aastra, acrobits, algo, atcom, avaya, cisco, digium, escene, fanvil, flyingvoice, grandstream, groundwire, htek, linksys, linphone, mitel, obihai, panasonic, poly, polycom, sangoma, sipnetic, snom, spectralink, swissvoice, telekonnectors, vtech, yealink, yeastar, zoiper.
9. Response: content type and headers set by file type, supports HTTP range requests; device log tail at end of index.php.
10. Alternative push mode: `provision::write()` writes rendered files to disk for each device (replaces `{$mac}` in file names; deletes MAC-named files of disabled devices), used when phones fetch from a plain web/TFTP directory (`provision/path`, may be several separated by `;`).

#### Source (files / tables)
`FP:app/provision/index.php`, `FP:app/provision/resources/classes/provision.php` (`render()`, `write()`, `resolve_from_path()`, `format_address()`, `device_exists()`, contact helpers), `FP:app/provision/resources/functions/device_by.php`, `FP:app/provision/app_config.php` (default settings listed below), `FP:app/devices/resources/classes/device.php`, `FP:resources/classes/template.php`, `FP:resources/templates/provision/**`.
Provision default settings [V] (`FP:app/provision/app_config.php`): enabled, auto_insert_enabled, http_auth_type/username/password/enabled, password_http_auth_length, cidr, admin_name, admin_password, path, voicemail_number, outbound_proxy_primary/secondary, server_address_primary/secondary, line_label, line_display_name, line_sip_port, line_sip_transport, line_register_expires, daylight_savings_* (auto + start/stop month/day/weekday/time), http_domain_filter, contact_users/groups/extensions (+filter_by), number_as_presence_id, dns/ntp servers, snom_call_waiting, nway_conference, vtech vlan, stun_server/stun_port, user_name, user_password, acrobits_code.
Per-vendor settings are default settings in `FP:app/<vendor>/app_config.php` (e.g. yealink has 237 default-setting entries, polycom 116) read into the template variables.

### G2. Data model (`FP:app/devices/app_config.php`)
- `v_devices`: `device_uuid`, `domain_uuid`, `device_profile_uuid`, `device_address` (MAC; legacy `device_mac_address`), `device_label`, `device_vendor`, `device_model`, `device_firmware_version`, `device_enabled`, `device_template`, `device_user_uuid`, `device_username`, `device_password`, `device_uuid_alternate`, `device_time_zone`, `device_description`, `device_provisioned_date/method/ip/agent`, `hardware_device_uuid`, `device_location`, `device_serial_number`, `device_provision_enable`.
- `v_device_lines`: `device_line_uuid`, `device_uuid`, `line_number`, `server_address(_primary/_secondary)`, `outbound_proxy(_primary/_secondary)`, `label`, `display_name`, `user_id`, `auth_id`, **`password`**, `sip_port`, `sip_transport`, `register_expires`, `shared_line`, `enabled`.
- `v_device_keys`: `device_key_uuid`, `device_uuid` or `device_profile_uuid`, `device_key_id`, `device_key_category` (line, memory, expansion-1..6...), `device_key_vendor`, `device_key_type`, `device_key_subtype`, `device_key_line`, `device_key_value`, `device_key_extension`, `device_key_protected`, `device_key_label`, `device_key_icon`.
- `v_device_settings` (per-device provision overrides), `v_device_profiles` (`device_profile_uuid`, name, enabled), `v_device_profile_keys` (keys shared by profile), `v_device_profile_settings`.
- `v_device_vendors` (`device_vendor_uuid`, `name`, `enabled`) and `v_device_vendor_functions` (`label`, `type`, `name`, `subtype`, `value`, `enabled`) plus `v_device_vendor_function_groups`: **the vendor's key-function catalogue** (what a "BLF", "speed dial", "line", "park" key means per vendor and the string to write). Restore/import pages: `device_vendor_restore.php`, `device_imports.php`, export `device_export` permission, `device_download.php`.
- Extension link: lines link by `user_id` / `auth_id` / `password` (the extension's SIP credentials copied into the line row); keys can reference `device_key_extension`; `provision.php` also reads `v_extensions` (caller-id names) to substitute `${caller_id_name}`, `${extension}`, `${user}` into key labels/values (lines ~1021-1030, ~1267-1300).
- BLF / speed dial keys: key rows of type BLF/speeddial; templates loop `{foreach $keys['line']}`, `$keys["memory"]`, `$keys["expansion-N"]` (e.g. `yealink/t46s/{$mac}.cfg` lines 555-690). Profile keys are merged first, device keys override them.
- Contacts / directory: `provision.php` builds a contacts array from users, groups, extensions (settings `contact_*`), rendered into vendor directory templates (`directory.xml`).
- Firmware: no download/upgrade manager. [V] Yealink: default settings `yealink_firmware_url` (base URL, default placeholder `https://server.domain.local/app/yealink/resources/firmware`) and `yealink_firmware_<model>` (file name); `FP:app/yealink/resources/firmware/README.md` lists recommended ROMs; the ROM is served by the web server and the phone is told the URL through the template. `v_devices.device_firmware_version` is a free field.

### G3. Resync, reboot and registration status
1. [V] `FP:app/devices/cmd.php` (permission `device_key_add|edit`, CSRF token): validates `user` against `v_extensions` of the session domain, asks FreeSWITCH `sofia_contact */<ext>@<domain>` over ESL (`event_socket::api`) to find the profiles the user is registered on, then for `check_sync` runs a Lua job `lua app.lua event_notify <profile> check_sync <user>@<domain> <vendor>`; `unregister` runs `sofia profile <p> flush_inbound_reg <user> reboot`. Redirect target is restricted to a same-origin relative path.
2. [V] `FP:app/switch/resources/scripts/app/event_notify/index.lua` builds a SIP NOTIFY event (headers profile, user, host, content-type) with a **vendor-specific `event-string`** (`check-sync`, `check-sync;reboot=true`, `reboot=true` ...) per vendor (aastra, algo, cisco, cisco-spa, digium, ...). Same Lua is used for the reboot action.
3. [V] `FP:app/registrations/resources/classes/registrations.php`: `get($profile)` loads enabled `v_sip_profiles`, validates the name with a strict regex, sends ESL `sofia xmlstatus profile '<name>' reg`, parses the XML with network access disabled, and extracts user, `network-ip`, `network-port`, `status`, `ping-status`, user agent, expiry and a derived `lan-ip` (from call-id / contact `real=` heuristics, incl. a Gigaset quirk). Actions: `unregister()`, `provision()` (check_sync), `reboot()`; `switch_api()` runs them per record. `count()` for dashboard. Page refresh via `registration_reload.php`.
4. [V] BLF/feature lamps: `FP:app/switch/resources/scripts/blf_subscribe.lua` (BasicEventService) answers SUBSCRIBE for virtual presence resources (voicemail MWI `protocols.voicemail`, call flow `protocols.flow` lamp via `presence_in.turn_lamp`, DND, call forward) by DB lookup (`v_voicemail_messages`, `v_call_flows`, `v_extensions.do_not_disturb`, `forward_all_enabled`). `call_flow_subscribe.lua` and `voicemail/resources/functions/blf_notify.lua` are related lamp updaters. Regular extension BLF relies on FreeSWITCH presence (mod_sofia + dialog events).
5. [V] Lua app `FP:app/switch/resources/scripts/app/provision/index.lua` exists (provisioning from the switch side); [?] not read in detail.

### G4. Security observations (FusionPBX provisioning)
- [V] SIP credentials are in clear in templates: `v_device_lines.password` and `v_devices.device_password` are plain columns assigned to templates (`$lines[n]['password']`, `user_password`). [?] Whether the column is encrypted at rest: not seen; assumed plain.
- [V] Auth is optional per setting: HTTP auth defaults to enabled but username/password default settings are empty/disabled; CIDR default empty; `provision/password` default empty. So a fresh install with `provision/enabled` true can serve a device's credentials to anyone who knows or guesses its MAC unless the admin configures auth. MACs are guessable (vendor OUI + 24 bits).
- [V] `auto_insert_enabled` creates devices from unknown MACs (rogue enrolment risk); gated by the same settings.
- [V] Debug mode writes the MAC to `/tmp/provisioning_log.txt` (fixed world-visible path) and prints template path in the HTTP response when `provision/debug` is on.
- [V] Positive: path traversal strip on file name, `hash_equals` compares, single-use digest nonces, syslog for fail2ban, template choice limited to the template directory, provisioning timestamp/IP/agent recorded.
- [V] Template engines (Smarty/Twig/RainTPL) render admin-edited variables; no sandbox policy seen. Admin-authored templates are effectively trusted code. [?] Smarty security policy not looked for beyond `template.php`.
- [I] Risk summary: credentials in config files, MAC-as-identity, shared HTTP auth password across devices, no per-device secret, no one-time/expiring provisioning token.

#### Strengths (FusionPBX)
Large vendor/template library; profile + device layering; vendor function catalogue in DB (data-driven keys); auto-insert + user-agent template guess gives near zero-touch; resync via NOTIFY per vendor; registration view from `sofia xmlstatus`; provisioning audit fields.

#### Weaknesses / risks
Plain credentials, optional auth, huge `provision.php` (1765 lines) with vendor `if` branches mixed in core, three template engines, firmware only by URL, no per-device secret.

#### Lesson for FS-ENRS (G) [I] extensible provisioning design
FS-ENRS is emergency/IVR first; phones are secondary, so keep it small:
1. **Vendor plug-in contract**: one folder per vendor with a manifest (id, OUI list, User-Agent regex, file-name patterns, content type, NOTIFY event-string for check-sync/reboot, key-function catalogue, settings schema). Core code only reads the manifest; no vendor `if` branches in core.
2. **Data model**: `devices`, `device_lines` (references an extension id, never copies the password), `device_keys`, `device_profiles` (+keys, settings), `vendor_functions` as seed data. Credentials fetched at render time from the extension store.
3. **Template sandbox**: use a logic-less engine (Mustache/Handlebars with a whitelist of variables, no helpers that touch the file system or run code); render in-process with a timeout and output size limit; templates versioned and edited only by platform admins; escape per format (XML/INI).
4. **Secrets handling**: per-device random provisioning token (in the URL path or as HTTP digest user) instead of shared HTTP password; SIP password stored encrypted (envelope/key from env/secret store) or per-device SIP credential distinct from the extension password; tokens revocable and rotated on re-provision; always HTTPS/TLS with a pinned internal CA where phones allow; log without secrets.
5. **Zero-touch**: support vendor redirect services (Yealink RPS, Poly ZTP, Grandstream GDMS) and DHCP option 66/160; auto-claim flow: unknown MAC lands in a "pending devices" list, admin approves (not auto-insert), then it gets a token.
6. **Resync**: send NOTIFY via ESL using the vendor manifest event-string; record last_provisioned_at/ip/agent as FusionPBX does.
7. **Firmware**: store firmware files with SHA-256 and per-model target version in the vendor manifest, template emits URL; rollout in rings.
8. **Registration status**: a small service that polls `sofia xmlstatus profile <p> reg` (or listens to `sofia::register/unregister` ESL events, better) and caches per extension; avoid page-time ESL calls.

---------------------------------------------------------------------------
## H. CDR, recordings, reporting
---------------------------------------------------------------------------

### H1. How CDRs arrive and are stored

#### How it works
1. [V] FreeSWITCH `mod_xml_cdr` config `FP:app/switch/resources/conf/autoload_configs/xml_cdr.conf.xml`: `log-dir` (blank = `logs/xml_cdr`), `log-b-leg` false, `prefix-a-leg` true (`a_<uuid>.cdr.xml`), `encode` true, retries/delay; the HTTP `url` and `cred` params are commented out by default, `auth-scheme` optional. So the default path is **file spool on disk**; HTTP POST is optional and enabled by editing the config.
2. [V] Two importers: (a) HTTP POST to `FP:app/xml_cdr/xml_cdr_import.php` which calls `xml_cdr->post()` then `read_files()`; (b) a background **service** `FP:app/xml_cdr/resources/service/xml_cdr.php` + `FP:app/xml_cdr/resources/classes/xml_cdr_service.php` (`run()`, `process_files()`, `process_file()`), which watches the spool directory with PHP inotify (events close-write/moved-to) and falls back to polling; unreadable files move to `failed/xml`, `failed/size`, `failed/sql`. `xml_cdr::read_files()` also rejects files >= 3,000,000 bytes or empty (moved to failed).
3. [V] Auth of the HTTP import (`xml_cdr::post()`): default setting `cdr/http_enabled` (default false) must be true; credentials are read from the same `xml_cdr.conf.xml` (`cred` param) and compared with `PHP_AUTH_USER/PW`; failures logged to syslog; additional **CIDR allow-list** `cdr/cidr` checked at the top of `xml_cdr_import.php` (skipped for CLI). XML parsing disables entity loading.
4. [V] Parse: `xml_cdr::xml_array($key, $leg, $xml_string)` (about 880 lines) flattens the CDR (variables, callflow, app log) into the columns, derives direction, extension, domain (`get_domain_map()`), `call_flow` summary (`call_flow_summary()`), call-center fields (`cc_*`), `missed_call`, recording path/name/length (`validate_recording_path()` uses realpath and confirms the file lies inside the recordings root, logs a warning otherwise), then `save()` writes. Optional storage mode default `cdr/storage` = `db` (setting `format` default `json`, i.e. the full CDR is also kept as JSON in `v_xml_cdr_json`; XML text columns exist `xml`).
5. [V] Per-extension linkage: `add_extensions()` / `load_extension_map()` / `backfill_extensions()` write `v_xml_cdr_extensions` (xml_cdr_uuid, extension_uuid, start/end/duration) so a call is visible to every extension that was involved (ring group, transfers), not only the first.
6. [V] Archive: default settings `archive_database*` + `xml_cdr_archive.php` for moving old CDR to another DB.

#### Source (tables) [V `FP:app/xml_cdr/app_config.php`]
- `v_xml_cdr` key columns: `xml_cdr_uuid`, `domain_uuid`, `domain_name`, `extension_uuid`, `provider_uuid`, `sip_call_id`, `accountcode`, `direction`, `context`, `caller_id_name/number`, `caller_destination`, `source_number`, `destination_number`, `start_epoch/stamp`, `answer_epoch/stamp`, `end_epoch/stamp`, `duration`, `mduration`, `billsec`, `billmsec`, `hold_accum_seconds`, `bridge_uuid`, `read/write_codec`, `read/write_rate`, `remote_media_ip`, `network_addr`, `record_path`, `record_name`, `record_length`, `record_transcription`, `leg`, `originating_leg_uuid`, `pdd_ms`, `rtp_audio_in_mos`, `last_app`, `last_arg`, `voicemail_message`, `missed_call`, **call center**: `call_center_queue_uuid`, `cc_side`, `cc_member_uuid`, `cc_queue_joined_epoch`, `cc_queue`, `cc_member_session_uuid`, `cc_agent_uuid`, `cc_agent`, `cc_agent_type`, `cc_agent_bridged`, `cc_queue_answered_epoch`, `cc_queue_terminated_epoch`, `cc_queue_canceled_epoch`, `cc_cancel_reason`, `cc_cause`, `waitsec`; `conference_name/uuid/member_id`, `digits_dialed`, `pin_number`, `status`, `call_disposition`, `hangup_cause`, `hangup_cause_q850`, `sip_hangup_disposition`, `ring_group_uuid`, `ivr_menu_uuid`, `processed`, `call_flow`, `xml`, `json`, audit fields.
- Satellite tables: `v_xml_cdr_extensions`, `v_xml_cdr_json`, `v_xml_cdr_flow`, `v_xml_cdr_logs` (call log text), `v_xml_cdr_transcripts` (`transcript_json`, `transcript_summary`).

### H2. UI, search, statistics, export, permissions
- [V] Pages: `xml_cdr.php` (list), `xml_cdr_inc.php` (the query builder shared by list/export), `xml_cdr_search.php` (advanced search), `xml_cdr_details.php`, `xml_cdr_statistics.php` (+`_inc`, `_csv`), `xml_cdr_extension_summary.php` (per-extension summary; `xml_cdr->user_summary()` in the class), `xml_cdr_report.php` / `report.php`, `xml_cdr_log.php`, `xml_cdr_export.php`, `download.php`, `waveform.php`.
- [V] Search permissions are field by field: `xml_cdr_search_direction|status|extension|caller_id|start_range|duration|caller_destination|destination|wait|tta|hangup_cause|recording|cdr_uuid|order|advanced|call_center_queues|ring_groups|ivr_menus`. Column visibility is also permission-gated: `xml_cdr_direction|extension|caller_id_name|caller_id_number|destination|recording|start|wait|tta|duration|pdd|mos|status|hangup_cause|account_code|codecs|custom_fields`.
- [V] Scope rules (`xml_cdr_inc.php`): permission `xml_cdr_all` = every domain; `xml_cdr_domain` = whole current domain; otherwise only CDRs of the extensions assigned to the user (`$_SESSION['user']['extension']` -> `assigned_extension_uuids`, joined through `v_xml_cdr_extensions` / `extension_uuid`). Optional `xml_cdr_extension` filter for supervisors.
- [V] Export: `xml_cdr_export.php`, permissions `xml_cdr_export`, `xml_cdr_export_csv`, `xml_cdr_export_pdf`. Statistics: permission `xml_cdr_statistics`, window default `cdr/stat_hours_limit` 24 h; list limit `cdr/limit` default 800; `summary_style`, `column_overflow` UI settings; dashboard widgets (missed calls, recent calls) with colour settings.
- [V] Detail permissions: `xml_cdr_details`, `xml_cdr_b_leg`, `xml_cdr_json_view`, `xml_cdr_flow_view`, `xml_cdr_log_view`, `xml_cdr_transcript_view`, `xml_cdr_channel_data`, `xml_cdr_variables`, `xml_cdr_application_log`, `xml_cdr_lose_race`, `xml_cdr_enterprise_leg`, `xml_cdr_cc_agent_leg`.

### H3. Retention / maintenance
- [V] `xml_cdr::database_maintenance(settings)` (called by the maintenance service) deletes by age per domain, using domain settings category `cdr`: `database_retention_days` (v_xml_cdr), and optional `extension_database_retention_days`, `flow_database_retention_days`, `json_database_retention_days`, `logs_database_retention_days` (each defaults to the main value); every run logged through `maintenance_service::log_write`. Empty value = keep forever.
- [V] Call recordings: default setting `filesystem_retention_days` = 90 (in `FP:app/call_recordings/app_config.php`), plus `transcribe_min_length`, `record_extension` mp3, `record_name` pattern (year/month/day/time/caller/uuid), `transcribe_enabled`, `summary_enabled`, `email_address`, `email_template` transcription, `summary_model_prompt`, `summary_model_name`.
- [?] Legal hold: grep for hold-style columns found none in FusionPBX xml_cdr / recordings.

### H4. Recordings (three different things)
1. **Call recordings** (`FP:app/call_recordings`): has **no table of its own**. [V] `resources/database/views/call_recordings.php` defines a view over `v_xml_cdr` where `record_name` and `record_path` are not null and `hangup_cause <> 'LOSE_RACE'`, left-joined to `v_xml_cdr_transcripts` (`call_recording_transcription`, length = `duration`, date = `start_stamp`). Class `call_recordings` (`delete()`, `transcribe_queue()`, `transcribe($records)`): puts recordings in a `transcribe_queue` when settings `transcribe/enabled` and `transcribe/engine` are set (and `call_recording_transcription is null`), stores the result in `v_xml_cdr_transcripts`, optionally summarises with a language model (`language_model/enabled`, `call_recordings/summary_enabled`, prompt + model names configurable) and emails the transcript (template category `transcription`).
2. **Dialplan-driven recording files**: the file lives on disk under the switch recordings dir (`record_path` + `record_name` columns on the CDR); the link is by those two columns, not by a foreign key. Playback/download is `xml_cdr::download()` (permission `xml_cdr_view`, `xml_cdr_recording_play|download`; without `xml_cdr_all` the lookup is restricted to the user's `domain_uuid`; realpath check keeps the file inside the recordings root; HTTP Range support via `range_download()`). `waveform.php` renders a waveform.
3. **App recordings** (`FP:app/recordings`, table `v_recordings`: `recording_uuid`, `domain_uuid`, `recording_filename`, `recording_name`, `recording_voice`, `recording_speed`, `recording_message`, `recording_description`, `recording_base64`) are *prompts* (IVR announcements, TTS), not call recordings. `recording_base64` lets the DB hold the audio (setting `storage_type` base64 | files).
4. **Voicemail** (`FP:app/voicemails`): `storage_type` default setting = `base64` (message audio inside `v_voicemail_messages.message_base64`; also `voicemail_name_base64`, `message_intro_base64`); transcription column `message_transcription`; per-box fields `voicemail_transcription_enabled`, `voicemail_transcription_prompt_enabled`, `voicemail_transcription_prompt` (placeholder for raw STT text); permissions `voicemail_message_transcribe`, `voicemail_transcription_enabled`; class `voicemail` + export/import pages; MWI lamp updates by `blf_notify.lua`.

#### Strengths (FusionPBX H)
Very rich CDR schema incl. call-center and conference columns; multi-extension visibility via `v_xml_cdr_extensions`; two resilient ingest paths (spool + service with failed dirs); fine-grained per-field permissions; domain-level retention knobs per table; transcription + summarisation pipeline; path-traversal guard on recording download.

#### Weaknesses / risks
Giant `xml_array()` parser; JSON/XML blobs duplicate data and grow the table (retention only if configured); recordings linked by path (no checksum, no legal hold, no hash); voicemail audio in DB base64 by default; HTTP import credential read from the switch config file; retention default is empty (keeps forever); statistics default to 24 h window (reports are page queries, no pre-aggregates).

### H5. Comparison with FS-CC and FS-ENRS

FS-CC evidence [V]: `CC:backend/routes/recordings.js` (POST `/:callUuid/ticket`, PUT `/:callUuid/hold`, GET `/:callUuid/stream` and `/download` via short-lived ticket); `CC:backend/services/recordingStorage.js` (provider interface, `local` only, `s3` reserved, files under `FS_RECORDING_DIR/cc`, key like `cc/<uuid>.wav`, path guard); `CC:backend/services/recordingCleanup.js` (hourly check, runs once a day after 02:00, PG advisory lock, `system_settings.recording_keep_days` default 90, 0 = forever, `legal_hold=false` only, batch 500, audit line RECORDINGS_PURGED, last run in `recording_last_cleanup`); `CC:backend/db/migrations/024_call_recording.sql` (`call_recordings` with `sha256`, `legal_hold`, `deleted_at`, `delete_reason`); reports: `CC:backend/routes/reports.js` (queue-performance, agent-performance, agent-daily, ivr-paths, call-reasons, call-volume, export, cdr, agent-sessions, agent-activity, agent-state-events, break-history, call-history), `calls.js` `/recent`; services `agentReportService.js`, `metricsService.js`, `metricsSql.js`, `qmService.js`.
FS-ENRS evidence [V]: `EN:docs/14-recording-guide.md` (recordings by context with storage path and trigger; `recording_type`, generated `recording_file`; download `GET /api/v1/recordings/:id/download` with attachment header; delete is soft only, physical file is **not** removed; retention hours per config are **advisory**, `ers_configurations.recording_retention_hours` 48 h, `ens_configurations.recording_retention_hours` 24 h, no automatic deletion). `EN:docs/18-reporting-guide.md` (ERS incident summary/detail with participants, responders, recording; ENS broadcast + campaign reports; campaign summary/destinations; aggregate reports; dashboard; data integrity notes).
[?] FS-ENRS has no `*record*` / `*report*` file in `backend/src/services` (the file-name search returned none; report SQL appears to live in routes/controllers or other services such as `ensOutcomes.js`, `ersRingService.js`); a real route/controller read was not done in this task.

| Capability | FusionPBX | FS-CC | FS-ENRS | Gap | Recommendation |
|---|---|---|---|---|---|
| CDR ingest | mod_xml_cdr file spool + inotify service, optional HTTP POST with credentials + CIDR; failed dirs | ESL events into DB (not read in this task) [?] | ESL/event driven incident records (EN docs) | ENRS has no raw per-leg CDR table equivalent | Keep event-driven, but add a normalised `call_legs` table with FS uuid, hangup cause, Q.850, direction, timestamps, so reports stop depending on feature tables |
| CDR schema | one wide `v_xml_cdr` + satellites (extensions, json, flow, logs, transcripts) | `call_history` / reports views | incident/campaign tables | No per-call timeline table | Add small `call_events` (leg, event, ts) instead of storing raw XML/JSON blobs |
| Hangup / disposition | `hangup_cause`, `hangup_cause_q850`, `sip_hangup_disposition`, `call_disposition`, `missed_call` | call reasons report | delivery outcomes (ENS) | Q.850 / SIP code not retained everywhere [?] | Persist cause + Q.850 + SIP status on every leg |
| Search | per-field permissioned filters (direction, status, hangup, MOS, queue, ring group, IVR, recording, uuid) | call-history filters | list filters by campaign/incident | Filter breadth on ENRS | Add saved filters; gate columns by RBAC |
| Visibility scope | `xml_cdr_all` / `xml_cdr_domain` / assigned extensions via `v_xml_cdr_extensions` | tenant + supervisor/agent scope | tenant scope | Multi-extension involvement | Keep tenant scope; add "involved parties" join table |
| Statistics | `xml_cdr_statistics`, extension summary, 24 h default window, dashboard widgets | queue/agent/daily/IVR-path/volume reports, QM | ERS/ENS summaries, dashboard | Mostly equal; no SLA metrics in FP | Pre-aggregate per hour/day for large tenants |
| Export | CSV + PDF permissioned | `/reports/export` | export via report endpoints [?] | PDF for incident reports | Offer CSV + PDF; audit every export |
| Recording link | `record_path` + `record_name` columns on CDR; no hash | `call_recordings` row, `sha256`, key via storage provider | `recording_path`, generated `recording_file`, per-type directory | ENRS has no hash | Add `sha256`, size, duration, storage provider key |
| Storage backends | local disk (voicemail base64 in DB) | provider interface, `local` now, `s3` planned | local disk | No object storage | Reuse CC provider interface for ENRS; S3-compatible (MinIO) for HA |
| Playback / download | permission + realpath guard + range | short-lived ticket, stream + download | auth'd download endpoint with attachment | Tickets only in CC | Use CC ticket pattern (no JWT in URL) |
| Retention | DB days per table per domain; recordings `filesystem_retention_days` 90 | `recording_keep_days` 90 nightly purge, advisory lock, audit line | advisory hours, **no deletion** | ENRS never deletes (storage grows; policy not enforced) | Port CC cleanup service to ENRS with per-type policy (ENS short, ERS legal) and audit |
| Legal hold | none found | `legal_hold` column, skipped by cleanup, PUT `/hold` | none | ENRS needs it for incidents | Add `legal_hold` + reason + who/when; incidents under investigation auto-hold |
| Delete | hard delete rows (`delete()` permission) | soft delete (`deleted_at`, `delete_reason`) + file purge | soft delete only, file stays | Orphan files in ENRS | Soft delete then purge job deletes file |
| Transcription | `v_xml_cdr_transcripts`, queue, LLM summary, email; voicemail `message_transcription` | QM scoring (`qmService.js`) [?] transcription not checked | none [?] | AI transcript/summary absent | Add optional STT queue per recording, store transcript in a separate table with the same RBAC |
| Voicemail | audio base64 in DB by default | n/a | n/a | n/a | Do not store audio in DB |
| Audit of access | syslog on import; user logs | `writeAudit` (e.g. RECORDINGS_PURGED) | audit log [?] | Recording access audit | Log every play/download/export with user, reason |

#### Lesson for FS-ENRS (H) [I]
1. Keep the FusionPBX idea of a *spool-then-import* ingest only if events can be lost; with ESL, add an at-least-once guard: persist `CHANNEL_HANGUP_COMPLETE` raw event to a durable queue/table before processing and reprocess failures into a `failed` state (FusionPBX `failed/xml|size|sql` directories as precedent).
2. Do not copy the wide table + JSON/XML blobs; use a slim leg table + event table + optional compressed raw JSON with its own shorter retention (FusionPBX has separate retention per satellite table, a good idea).
3. Adopt FS-CC recording stack for ENRS: storage provider, sha256, legal hold, nightly purge with advisory lock, audit line, access tickets. This closes ENRS's biggest gap (advisory-only retention, files never deleted).
4. Permission matrix at field level for CDR/recordings (view, play, download, export, transcript) as in FusionPBX; map onto existing RBAC roles.
5. Transcription as an optional async pipeline (queue + separate transcript table + summary), not inline.

---------------------------------------------------------------------------

## Part 6 — Official documentation cross-check


### A. FusionPBX docs (docs.fusionpbx.com/en/latest/)
Caveat: advanced/default_settings.html truncated; only verbatim part used (password_length 15).
1. Install: minimal Debian 12; installer adds FusionPBX, FreeSWITCH package, iptables, Fail2ban, NGINX, PHP-FPM, PostgreSQL. PostgreSQL = FusionPBX DB; FreeSWITCH uses SQLite. DB password in /etc/fusionpbx/config.php. Cache: Default Settings > Cache method file|memcache, /var/cache/fusionpbx. Upgrade: Advanced > Upgrade (source, schema, app defaults, permission defaults, menu defaults) or CLI core/upgrade/upgrade.php (--schema --defaults --permissions --services); switch scripts auto-update unless switch>scripts_update=false. Branches stable (5.x) + master.
2. Domains = tenants; login user@domain; domain switcher when >1 domain. Default Settings (global) → Domain Settings → User Settings override. Limit category caps per-domain counts (users, extensions, devices, gateways, ring groups, IVR, queues). Security: password_length 15, password_strength 4, session_rotate true.
3. Groups superadmin (global), admin (domain), users (+ agent, public). Group Manager sets permissions; "Restore Default" after upgrades; duplicate domain groups with global names break permissions. LDAP/TOTP/2FA not in docs TOC.
4. Feature codes: *22 agent_status, *23 agent_status_id, *72/*73/*74 forward, *77/*78/*79 DND, *21 follow-me, *870 redial, *5901-*5999 valet park, *724 page, *3472 disa, *9196 echo, *411 directory. Inbound routes in public context; build via Destinations. Outbound: gateway + regex + order; PIN via pin_number.lua. Gateways: register, transport, proxy, realm, profile, context, codecs, ping. SIP profiles: internal 5060/5061 (registration or ACL), external 5080/5081. Access controls = CIDR lists, reloadacl. Ring group strategies: simultaneous, sequence, enterprise, rollover, random. Call forward/DND sync to Yealink/Polycom/Cisco/Grandstream (needs PHONE_FEATURE_SUBSCRIBE hook in lua.conf.xml). Call block inbound/outbound, exact match, reject/busy/transfer/voicemail.
5. Call center strategies (UI): ring all, longest idle, round robin, top down, ring progressively, least talk time, fewest calls, sequentially by agent order, sequentially by next agent order, random. Tier rule wait default 30 s; discard abandoned default 900 s. Agent: type callback|uuid-standby, contact, status, no-answer delay, max no-answer, wrap-up, reject/busy delay. Login *22 (phone or web); agent[authorized]=true removes PIN. Active Call Center: status, eavesdrop, transfer, click-to-call. No wallboard.
7. Provisioning disabled by default; enable only with http_auth_username/password; optional CIDR. Vendors Yealink, Polycom, Cisco, Fanvil, Grandstream, Htek, Zoiper, SNOM, Avaya. Device profiles = shared key sets.
8. CDR: mod_xml_cdr HTTP default, or cron xml_cdr_import.php, or xml_cdr systemd service. Defaults storage db, format json. Stats: ASR, ALOC, missed, calls/min. Recordings /var/lib/freeswitch/recordings/{domain}/archive/Y/M/D; manual cleanup only in docs. Voicemail-to-email; transcription 5.3+ (openai/google/azure/custom).
9. HA/replication/clustering/scaling: NOT documented. Backup: cron.daily pg_dump + tarballs, 2–4 days retention, recordings excluded.
10. Security: iptables/nftables/PF, Fail2ban jails freeswitch-ip/auth-challenge-ip, Event Guard (registration events → iptables/PF, allow-list = access control nodes), mod_xml_rpc off, Let's Encrypt, single entry point /var/www/fusionpbx/public (5.6). WebRTC Phone app uses SIP.js to wss://<domain>:7443 (wss-binding on internal profile), needs mod_rtc, mod_opus, valid cert, wss.pem.
11. Licence: not stated in docs; CLA refers to project's open-source licence. Repo file headers say MPL 1.1 (verified in clone). No trademark statement found.
URLs read (37): index, getting_started/quick_install, advanced/{upgrade,version_upgrade,domains,default_settings,group_manager,access_controls,databases,sip_profiles}, accounts/{users,gateways,devices}, dialplan/{dialplan_manager,inbound_routes,outbound_routes}, applications/{provision,ring_group,ivr,call_routing,call_block,call_center,conference,conference_center,call_recordings,call_detail_record,voicemail,voicemail_transcription,phone}, status/{cdr_statistics,event_guard,active_call_center}, getting_started/{backup,security}, firewall/fail2ban, contributing, contributing/sign_the_cla (all under https://docs.fusionpbx.com/en/latest/).

### B. FreeSWITCH official docs (developer.signalwire.com/freeswitch/)
1. mod_callcenter (applications/call-queues/, Ch.22): strategies longest-idle-agent (default), round-robin, top-down, agent-with-least-talk-time, agent-with-fewest-calls, sequentially-by-agent-order, ring-all, ring-progressively. Tier rules apply/wait-second/wait-multiply-level/no-agent-no-wait (default conflict in docs: check source). Agent statuses Available, Available (On Demand), On Break, Logged Out; states Waiting, Receiving, In a queue call, Idle, Reserved; tier states Ready, No Answer, Offering, Active Inbound, Standby. Agent types callback, uuid-standby. Timers max-wait-time, max-wait-time-with-no-agent(+time-reached), discard-abandoned-after (60), abandoned-resume-allowed. API `callcenter_config agent|tier|queue …` (+JSON API), `callcenter_break`. Persistence SQLite default, odbc-dsn, cc-instance-id; XML agents/tiers re-applied on restart (overwrites runtime) — docs say unsuitable for multi-node shared DB. callcenter::info CC-Action values and cc_* variables NOT in pages read.
2. mod_conference (applications/conferencing/, Ch.20): room@profile; profiles default/wideband/ultrawideband/cdquality/video-mcu-stereo/sla; params rate, interval, energy-level, comfort-noise, moh-sound, caller-controls, moderator-controls, member-flags, conference-flags, pin, moderator-pin, max-members, endconf-grace-time, auto-record, video-mode (passthrough/transcode/mux), layouts. Default caller controls 0 mute, * deaf+mute, 1-9 volume/energy, # hangup. Member flags mute, vmute, deaf, moderator, endconf, mandatory_member_endconf, mintwo, ghost, join-only…; wait-mod is a conference flag. API `conference <room> mute|deaf|kick|hup|lock|record|dial|vid-floor|vid-layout|list|json_list…`. conference::maintenance actions not in pages read.
3. mod_xml_curl (integration/xml-curl/, Ch.26): bindings config/directory/dialplan/languages/chatplan/channels; bound sections never fall back to static files; miss must be 200 + result status="not found"; POST form fields hostname, section, tag_name, key_name, key_value (+enable-post-var); timeout default 0 (none); response-max-bytes 1 MB; no documented cache or failover (redundancy via load balancer = our inference); HTTPS + mTLS; cert checks OFF by default (enable-cacert-check, enable-ssl-verifyhost); basic auth gateway-credentials.
4. mod_lua: stub only read (Ch.28 integration/scripting/ not read) — xml-handler-script NOT verified from docs; verify from FusionPBX lua.conf template instead.
5. mod_event_socket (integration/event-socket/, Ch.25): inbound (auth <password>) vs outbound (socket app, port 8084); params listen-ip (code default 127.0.0.1), listen-port 8021, password (default ClueCon), apply-inbound-acl (default loopback.auto); formats plain/json/xml; filters (AND, -exclude, /regex), myevents, bgapi Job-UUID. Advice: change password, bind narrowly, ACL.
6. mod_verto (users-and-endpoints/verto/, Ch.9): load mod_rtc first; bind-local secure="true" = WSS (8081/8082); wss.pem; DTLS-SRTP automatic, fingerprint from dtls-srtp.pem; ICE host (rtp-ip) + srflx (ext-rtp-ip, stun: resolved at load); apply-candidate-acl; FreeSWITCH does not run TURN (browser-side). Sofia WSS (Ch.10) and SIP profiles (Ch.7: track-calls, recover, ext-sip-ip) NOT read.
7. mod_xml_cdr: stub only; Ch.27 integration/cdr/ not read. Alternatives: mod_json_cdr, mod_format_cdr, mod_odbc_cdr, mod_cdr_pg_csv, mod_amqp.
8. HA: no chapter read. mod_event_multicast, verto mcast; callcenter odbc caveat above.
RFCs (titles from memory, verify before final): 3261 SIP; 7118 SIP over WebSocket; 5763/5764 DTLS-SRTP; 8445 ICE; 8656 TURN; 8829 JSEP (9429 = JSEP update, unverified); 3265→6665 SIP events; 4235 dialog event package (BLF).
Open: Ch.28, Ch.27, Ch.7, Ch.10, callcenter event reference.
