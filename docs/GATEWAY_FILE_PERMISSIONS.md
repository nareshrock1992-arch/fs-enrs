# Gateway file permissions (operator guide)

FS-ENRS writes one XML file per SIP gateway into the FreeSWITCH SIP profile folder
(`<FS_SIP_PROFILE_DIR>/external/`, by default `/etc/freeswitch/sip_profiles/external/`). The file holds the
trunk's SIP password, so FS-ENRS writes it **0640**: readable by its owner and the FreeSWITCH group only.

FS-ENRS **never** changes the owner or the permissions of a FreeSWITCH folder, never changes an existing file it did
not write, and never works recursively. Preparing the one profile folder is a one-time operator step, described
here (owner decision F8, option (a), 2026-12-24).

Rules for every command below:
- Only the one profile folder. Never the whole FreeSWITCH configuration tree. Never `-R`.
- Never world-write (`0777`, `o+w`). FS-ENRS refuses a world-writable folder.
- Do not change existing files in the folder.

**Other SIP profile files (D-1):** on every deploy FS-ENRS reads (read only, at most 1 MB each, never through a link)
the `*.xml` files of the SIP profiles folder — the profile files such as `external.xml` and the files one folder down
such as `external/*.xml` — to make sure no other file defines a gateway of the same name. When FreeSWITCH runs that
gateway, anything there that cannot be checked stops the deploy with nothing changed ("A file in the FreeSWITCH SIP
profiles folder cannot be checked"): a link (to a file or to a profile folder), a special file (such as a pipe), a
file over 1 MB or not readable by the backend user, a folder it cannot read, or more than 10,000 entries to check
(the names at the top of the folder plus the `*.xml` files one folder down). The backend log (a warning) names the
entry. A gateway that FreeSWITCH does not run yet can still be deployed (nothing running can be removed); the backend
log then lists what could not be checked ("… could not be checked were skipped"). If FreeSWITCH does not answer at
all, nothing is written. Calls are not affected. So: keep every file and folder there readable by the backend user
(for example through the group in §2), replace links with regular files, and use gateway names no other file uses.
Names starting with "." are not read (FreeSWITCH does not load them). Not read: includes that point outside these
folders or deeper, gateways in the directory configuration, and `mod_xml_curl` — keep FS-ENRS gateway names out of
those.

**Upgrading from an earlier FS-ENRS version:** if the folder was once opened to every user (`chmod 777` or `o+w`) to
make deploys work, FS-ENRS now refuses it. Remove the world-write (`sudo chmod o-w "$DIR"`) and do §2 instead.
Calls are not affected while deploys are refused.

## 1. Preflight (read-only)

Write the results down; the rollback uses them.

```bash
DIR=/etc/freeswitch/sip_profiles/external          # = FS_SIP_PROFILE_DIR + /external
ps -o user=,group= -C freeswitch                   # user and group FreeSWITCH runs as
stat -c '%A %a %U:%G %n' "$DIR"                    # folder owner, group and mode  (record this)
ls -l "$DIR"                                       # existing files               (record this)
id <backend-user>                                  # the user the FS-ENRS backend runs as
```

Decide which case you are in:

| FreeSWITCH runs as | FS-ENRS backend runs as | What to do |
|---|---|---|
| root | root | Nothing. Leave `FS_GID` unset. Files are written `0640 root:root`; FreeSWITCH reads them as root |
| root | a normal user (host or Docker) | §2 with a **dedicated** group as `<group>` (e.g. `sudo groupadd enrs-gw`), not a person's own group: the files hold SIP passwords. Leave `FS_GID` unset |
| a normal user (e.g. `freeswitch`) | any | §2 with FreeSWITCH's group as `<group>`, and set `FS_GID` to that group's number |

## 2. Grant write on the one profile folder

```bash
sudo chgrp <group> "$DIR"          # the folder only (no -R)
sudo chmod g+ws "$DIR"             # group may write; new files inherit the group (setgid)
```

The backend user must be a member of `<group>`:

- Host install: `sudo usermod -aG <group> <backend-user>`, then restart the backend.
- Docker: add the group's number to the backend service (`group_add: ["<gid>"]`) and restart it. The backend
  also needs a **read-write** mount of this one folder only (`<DIR>:<DIR>:rw`), never of the whole FreeSWITCH
  configuration. With a read-only mount every deploy is refused with "mounted read-only for FS-ENRS".
  (The FS-CP Docker release currently mounts the SIP profile folder read-only; changing that is a release-batch
  item that needs the owner's approval.)

Non-root FreeSWITCH only: set `FS_GID=<gid>` in the backend's `.env` (the number from `getent group <group>`), then
restart the backend. FS-ENRS then gives each gateway file that group; if it cannot, the deploy is refused with
`FS_GROUP_NOT_APPLIED` and nothing is written (the server log names the group number and the reason).

Optional, extra protection: `sudo chmod +t "$DIR"` (sticky) stops group members from deleting or renaming each
other's files. Then a gateway file written earlier by another user (for example by root, before the backend moved
to a normal user) cannot be replaced: that deploy is refused with `FILE_NOT_REPLACEABLE` until the operator removes
the old file.

## 3. Verify

```bash
stat -c '%A %U:%G %n' "$DIR"       # e.g. drwxrwsr-x root:freeswitch — group-write and "s", no world-write
ls -l "$DIR"                       # existing files exactly as in the preflight
```

In FS-ENRS (Super Admin): `GET /api/v1/freeswitch-server` → `profile_folder.ready: true` (also shows `mode`,
`setgid`, `world_writable`, `group_matches_fs_gid`, `read_only_mount`). Then deploy one gateway and check:

```bash
stat -c '%a %U:%G %n' "$DIR/<gateway>.xml"                 # 640, group = <group>
fs_cli -x "sofia status gateway <gateway>"                 # FreeSWITCH loaded it
sudo -u <freeswitch-user> -g <group> test -r "$DIR/<gateway>.xml" && echo readable   # non-root FreeSWITCH
sudo -u nobody test -r "$DIR/<gateway>.xml" || echo "not readable by others"         # expected
```

What a refused deploy means (the gateway row keeps the message):

| Code | Meaning |
|---|---|
| `PROFILE_FOLDER_MISSING` | the folder does not exist (FS-ENRS does not create it) |
| `PROFILE_FOLDER_NOT_READY` | FS-ENRS cannot write there, the folder is mounted read-only for FS-ENRS (Docker), or the folder is world-writable |
| `FS_GROUP_NOT_APPLIED` | `FS_GID` is set but the backend is not a member of that group |
| `FILE_NOT_OURS` | a file with the gateway's name exists and was not written by FS-ENRS (or FS-ENRS cannot read it to check); it was left unchanged |
| `FILE_NOT_REPLACEABLE` | an older FS-ENRS file with that name exists but FS-ENRS is not allowed to replace it (e.g. owned by another user in a sticky folder); it was left unchanged |

## 4. Rollback

Restore the folder exactly to what the preflight recorded (do not just remove bits: the folder may have had
group-write before §2):

```bash
sudo chmod <recorded mode> "$DIR"            # e.g. 0775 — the number from the preflight
sudo chgrp <recorded group> "$DIR"
sudo gpasswd -d <backend-user> <group>       # only if you added it in §2; restart the backend
```

Only if no mode was recorded: `sudo chmod g-ws "$DIR"` removes what §2 added.

Remove `FS_GID` from `.env` if you added it, and restart the backend. Gateway files already written keep loading
in FreeSWITCH. New gateway deploys are then refused with `PROFILE_FOLDER_NOT_READY` until the folder is prepared
again; calls are not affected.
