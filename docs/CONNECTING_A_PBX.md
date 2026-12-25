# Connecting a Real PBX (Avaya, Cisco, or any SIP Trunk)

Every outbound call this system places — ERS responder ring-all, ENS
blast campaign calls, an ad-hoc test originate — goes through exactly one
function: `resolveDialString()` in `backend/src/services/dialResolver.js`.
Nothing else in the codebase is allowed to construct a
`sofia/internal/...` or `sofia/gateway/.../...` string directly. That's
what makes connecting a real PBX a **configuration change, never a code
change** — this doc is the whole procedure.

## How resolution works, in order

1. **Explicit override** — a `gatewayId` or `gatewayName` passed directly
   to `resolveDialString()` (e.g. a legacy `ens_configurations.sip_gateway`
   string column).
2. **Per-contact override** — `emergency_contacts.gateway_id`. Lets one
   responder or one ENS contact route through a different trunk than
   everyone else (e.g. a mobile-only contact who needs the carrier trunk
   even though the rest of the team is on the office PBX).
3. **Tenant default** — the `sip_gateways` row with
   `is_default_outbound = true` for that tenant.
4. **Fallback: internal** — with none of the above configured, every call
   dials `sofia/internal/<extension>@<domain>`. This is what every local
   test call in this system uses today, and it requires zero setup.

## Adding a gateway

All through the UI — **Settings → Telephony Gateways** — no manual
FreeSWITCH XML editing:

1. **Add Gateway.** Fill in:
   - **Name** — becomes the FreeSWITCH gateway name
     (`sofia/gateway/<name>/...`). Must be unique on the FreeSWITCH server
     across all tenants, upper and lower case counting as the same
     (`Trunk1` = `trunk1`); letters, digits, underscore, hyphen. A name your
     tenant used for a deleted gateway can be used again by your tenant; a
     deleted gateway of another tenant keeps its name until its file is
     removed from FreeSWITCH. Cannot be changed after creation (it's the
     file name on disk too).

     **Deleting a deployed gateway removes it from FreeSWITCH** (D-2). The
     delete is saved first; then FS-ENRS checks that the file on the server
     is still the one it wrote, moves it aside, has FreeSWITCH read its
     configuration (`reloadxml`), removes that one gateway (`killgw`, never
     a profile restart), confirms FreeSWITCH no longer runs it and the file
     is gone, and only then frees the name. New calls that name this gateway
     (`sofia/gateway/<name>/...`) then fail with `INVALID_GATEWAY`. The
     answer says "Removed from FreeSWITCH", or why it was not removed:
     - **waiting** — try again later: FreeSWITCH is busy with another
       gateway change or did not answer, the server is not set up yet, or an
       ENS / ERS configuration or a running ENS campaign of your tenant still
       dials the gateway by name (the answer names it: choose another gateway
       there first);
     - **kept** — FS-ENRS will not touch it: an active gateway of the same
       name runs from that file, the file was changed outside FS-ENRS or
       cannot be checked, FreeSWITCH runs the name in another SIP profile, or
       another SIP profile file defines it. Ask the server operator.
     A dialplan or IVR flow that names the gateway in a dial string only
     gives a warning. Any failure after the file was moved puts it back and
     FreeSWITCH runs the gateway as before; if even that fails, the answer
     says it could not be put back (ask the server operator). A deleted
     gateway that is still on FreeSWITCH (also one deleted before this
     version) is listed under **Deleted — still on FreeSWITCH** with
     **Remove from FreeSWITCH** (API: `GET /api/v1/gateways/held`,
     `POST /api/v1/gateways/<id>/remove-from-server`). A re-created gateway
     with the same name can be deployed once the old one is removed; until
     then its deploy is refused (`PREVIOUS_GATEWAY_STILL_ON_SERVER`).
     Removing the old file by hand on the server does **not** unblock it —
     use **Remove from FreeSWITCH** (it then finds nothing left and frees the
     name). A gateway re-created and deployed before migration 055 keeps
     working: it already owns its file.

     A gateway cannot be deleted while it is being deployed
     (`GATEWAY_DEPLOY_RUNNING`): wait a few seconds and delete it again.
   - **Type** — Avaya Aura / Cisco UC / Generic SIP / Other. Informational
     today (affects labeling, not behavior) — if a specific vendor needs
     non-standard gateway parameters in the future, this is the field
     that would drive it.
   - **Host / Port** — the trunk's SIP address.
   - **Username / Password** — if the trunk requires registration.
   - **Register** — uncheck for IP-authenticated trunks that don't need a
     REGISTER handshake (common for Avaya/Cisco trunks on a fixed IP).
   - **Caller ID in From header** — some PBXs require the caller ID in
     the `From` header rather than the default location; check this if
     calls arrive with no caller ID on the PBX side.
   - **Default outbound gateway for this tenant** — check this to make
     it the tenant-wide default (step 3 in the resolution order above).
     Only one gateway per tenant can be default; checking this on a new
     gateway automatically unchecks it on any previous default.

2. **Deploy.** Writes the gateway XML to
   `${FS_SIP_PROFILE_DIR}/external/<name>.xml`, reloads FreeSWITCH's
   config, and rescans the external SIP profile so the gateway actually
   registers — the same generate → write → reloadxml → verify pipeline
   the IVR dialplan deployment uses (`services/gatewayDeployment.js`).
   The deploy button reports **Live** only after independently confirming
   via `sofia status gateway <name>` that FreeSWITCH picked it up — not
   just that the file was written — and that FreeSWITCH is running the
   saved host, port, username, realm, register setting and SIP profile.

   **Deploying an edited gateway** (D-1): a rescan alone does not refresh a
   gateway FreeSWITCH has already loaded. So FS-ENRS, in this order:
   1. asks FreeSWITCH whether it runs a gateway with this name (`sofia status
      gateway <name>`, asked at most twice). If FreeSWITCH does not answer,
      the deploy is refused and nothing is written ("FS-ENRS could not ask
      FreeSWITCH whether it runs a gateway named …"): without the answer
      FS-ENRS cannot tell whose a running gateway is, or whether a change
      would really be applied;
   2. writes the file and asks FreeSWITCH to read its XML (`reloadxml`). If
      FreeSWITCH reports an error in any XML file on the server, the deploy
      stops and fails: the running gateway is left exactly as it is
      ("FreeSWITCH could not read its configuration"). FreeSWITCH reports
      this as `+OK [<error>]`; only `+OK [Success]` counts. FreeSWITCH's own
      error line goes to the backend log for the operator. The saved settings
      stay in the file; the next deploy that succeeds applies them;
   3. removes that one gateway (`sofia profile external killgw <name>`) and
      waits for it to go;
   4. for a registering gateway, waits about 3 more seconds, so the old
      gateway's un-REGISTER reaches the provider before the new REGISTER (with
      the same contact, a late un-REGISTER could cancel the new registration
      and leave inbound calls silently dead). These waits are kept also when
      FreeSWITCH does not confirm the removal;
   5. loads it again (`sofia profile external rescan`) and checks the live
      settings.

   The gateway is away for about 3 to 4 seconds (measured on the test
   FreeSWITCH: deploy about 3.6 s): new outbound **and inbound** calls on
   **that trunk** can fail during that time; calls already up stay up, and
   other gateways are not touched. The external profile is never restarted.

   Steps 3 and 4 run only when FreeSWITCH already runs the gateway and FS-ENRS
   has not confirmed that it runs the gateway's current settings: the file
   changed, the last deploy did not succeed (for example an XML error
   elsewhere on the server, or FreeSWITCH did not answer), FreeSWITCH runs
   other settings than saved, or the gateway is failing to register. FS-ENRS
   records the settings as confirmed only after a deploy that succeeded, so a
   gateway deployed by an earlier FS-ENRS version is removed and loaded again
   once (a registering gateway re-registers), at its next deploy. Otherwise
   steps 3 and 4 are skipped: the gateway is left alone and keeps its
   registration. Avoid pressing Deploy repeatedly: many REGISTERs in a row can
   trip a provider's flood limit.

   **One gateway change at a time:** gateway deploys from FS-ENRS run one
   after the other on the external SIP profile. A deploy of another gateway
   waits for its turn — up to 20 seconds, without holding a database
   connection — so it can never load a gateway in the middle of another
   one's 3-second wait. At most 3 deploys wait at the same time in one
   backend; one more is refused straight away. A deploy that still cannot
   start is refused with nothing changed ("FreeSWITCH is still applying
   another gateway change"). When its turn comes, the gateway is read again:
   if it was switched off, deleted or renamed meanwhile, nothing is written.
   This covers deploys from the gateway screen only. A rescan started
   elsewhere — the Super Admin Configuration Center when it applies a gateway
   file, a command at the FreeSWITCH console, or another tool — does not wait
   its turn: do not run those while a gateway is being deployed.

   The deploy refuses, and changes nothing, when:
   - the name is `_all_` (FreeSWITCH reads it as "every gateway");
   - FreeSWITCH does not answer when asked whether it runs a gateway with
     this name (step 1);
   - FreeSWITCH already runs a gateway with this name that FS-ENRS did not
     write: in another SIP profile, or without an FS-ENRS file;
   - another FreeSWITCH SIP profile file defines a gateway with this name.
     FS-ENRS reads (never changes) the `*.xml` files of the SIP profiles
     folder: the profile files themselves (e.g. `external.xml`, with gateways
     inside `<gateways>`) and the files one folder down (`external/*.xml`,
     `internal/*.xml`, …), with the name anywhere in the `<gateway>` tag. When
     FreeSWITCH runs the gateway, a file there that cannot be checked — a
     link, a special file (such as a pipe), a file over 1 MB or not readable
     by FS-ENRS, a folder it cannot read, or more than 10,000 to check — also
     stops the deploy ("cannot be checked"); for a gateway FreeSWITCH does not
     run yet the deploy goes ahead and the backend log lists what could not be
     checked. The backend log also names the file behind a refusal (the
     message on the screen names no server file). Files starting with "." are
     not looked at (FreeSWITCH does not load them). Not checked: includes that
     point outside these folders or deeper than one folder down, gateways in
     the directory (user) configuration, and gateways loaded through
     `mod_xml_curl` — keep FS-ENRS gateway names out of those;
   - another gateway in FS-ENRS (also in another tenant) has the same name —
     since migration 055 this is refused already when the gateway is added;
   - a deleted gateway with the same name is still set up on FreeSWITCH
     (`PREVIOUS_GATEWAY_STILL_ON_SERVER`: remove the deleted one from
     FreeSWITCH first, see above);
   - an ENS campaign (queued, running or paused) still has calls to place
     through the gateway — deploy after it finishes (ERS calls are not
     checked: avoid deploying a trunk edit during an emergency);
   - the same gateway is being deployed already, or another gateway change
     did not finish within 20 seconds (or 3 deploys were already waiting).

   Gateway names are unique on the FreeSWITCH server (enforced since migration 055).

3. **Confirm registration** (if `register` is checked) from the
   FreeSWITCH console directly, the same way you'd verify any gateway:
   ```
   fs_cli -x "sofia status gateway <name>"
   ```
   Look for `Status  REGED` — anything else means the trunk itself
   rejected the registration (wrong credentials, firewall, IP not
   allow-listed on the PBX side) and is a PBX-side problem to resolve
   with whoever administers the Avaya/Cisco trunk, not this app.

4. **Assign contacts, if not using the tenant default.** In each
   responder's or ENS contact's edit form (Emergency Contacts / Responder
   Groups), an optional gateway override picks a specific trunk for that
   one person — everyone else stays on the tenant default (or internal,
   if no default is set).

## File permissions

Gateway files hold the SIP password and are written `0640`. Before the first deploy the operator prepares the
SIP profile folder once: see [GATEWAY_FILE_PERMISSIONS.md](GATEWAY_FILE_PERMISSIONS.md).

## Verifying the switch actually worked

`backend/src/__tests__/integration/dialResolver.test.js` is the automated
version of this: it adds one dummy/loopback gateway and confirms exactly
the contacts that should resolve through it do, and contacts with no
override or no tenant default are completely unaffected. To check by
hand after connecting a real trunk, place one real test call through a
flow bound to a contact using the new gateway, and confirm in
`backend.log` that the dial string logged for that call is
`sofia/gateway/<name>/...`, not `sofia/internal/...`.

## What never changes

- `luaGenerator.js`'s generated Lua never references a gateway name or
  dial string directly — `ers`/`ens` node handlers hand off origination
  to the backend via the internal API, and the backend resolves the dial
  string at origination time.
- `campaignEngine.js` (ENS blast calls) and any future ERS ring-all
  origination code call `resolveDialString()` — the only two ways a
  dial string differs from `sofia/internal/...` are the two overrides
  above, both configured through the UI.
