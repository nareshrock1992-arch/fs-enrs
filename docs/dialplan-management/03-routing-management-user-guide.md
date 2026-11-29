# 3. Routing Management User Guide (administrators)

> Status: **design** — describes how the approved product will be used. Today only IVR bindings and SIP trunks are
> managed in the UI; everything else still needs DevOps.

All routine routing is done in **Routing** in FS-ENRS. You never edit XML or use `fs_cli` for these tasks.

## 3.1 Send a phone number to an IVR, a queue or a person (inbound)
1. Routing → **Inbound routes** → *Add route*.
2. *Match*: the phone number (e.g. `+97143001234`) or a range (`+9714300XXXX`). Use **Test a number** to see which
   route would answer it today.
3. *Destination*: IVR flow · ERS service · ENS service · FS-CC queue · extension · ring group.
4. *Save* → the route appears as **Pending**. Repeat for other changes.
5. Routing → **Changes** → *Validate* → read warnings/conflicts → *Deploy*. Status shows *Live* when FreeSWITCH
   confirms the route.

## 3.2 Send outgoing calls to the right trunk (outbound)
Routing → **Outbound routes**: pattern (e.g. `00XXXXXXXXX`, `9XXXXXXX`), trunk (with backup trunk), digits to strip or
add, caller ID. Order matters: the first matching route wins — drag to reorder. Emergency numbers (e.g. `999`, `911`)
are pre-created as a locked route (cannot be deleted, only re-pointed by a super-admin).

## 3.3 Internal numbers and ranges
Routing → **Internal routing**: `1XXX` → registered phones (default), `5000` → IVR, `6000` → FS-CC queue, etc.

## 3.4 Feature codes
Routing → **Feature codes**: switch product codes on/off (call forward, do-not-disturb, voicemail — as supported, see
guide 12). Codes that clash with something else are shown with the clash and cannot be enabled until resolved.

## 3.5 Security
Routing → **Security** shows whether call-listening or demo codes are reachable. Use *Block with FS-ENRS policy* (see
guide 7). Supervisors listen to calls from FS-CC Live Operations, not with dial codes.

## 3.6 Undo
Routing → **History** → pick a version → *Roll back to this version*. Rolling back is itself recorded.

## 3.7 Reading ownership badges
`FS-ENRS` — yours to change here · `Customer` — from the existing FreeSWITCH configuration, shown for information ·
`FS-CC` — managed by the contact center · `FreeSWITCH sample` — demo entries that came with FreeSWITCH · `Unsafe` /
`Conflict` — needs attention.
