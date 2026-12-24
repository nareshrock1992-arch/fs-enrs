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
| root | a normal user | §2 with the backend user's group as `<group>`. Leave `FS_GID` unset |
| a normal user (e.g. `freeswitch`) | any | §2 with FreeSWITCH's group as `<group>`, and set `FS_GID` to that group's number |

## 2. Grant write on the one profile folder

```bash
sudo chgrp <group> "$DIR"          # the folder only (no -R)
sudo chmod g+ws "$DIR"             # group may write; new files inherit the group (setgid)
```

The backend user must be a member of `<group>`:

- Host install: `sudo usermod -aG <group> <backend-user>`, then restart the backend.
- Docker: add the group's number to the backend service (`group_add: ["<gid>"]`) and restart it.

Non-root FreeSWITCH only: set `FS_GID=<gid>` in the backend's `.env` (the number from `getent group <group>`), then
restart the backend. FS-ENRS then gives each gateway file that group; if it cannot, the deploy is refused with
`FS_GROUP_NOT_APPLIED` and nothing is written.

## 3. Verify

```bash
stat -c '%A %U:%G %n' "$DIR"       # e.g. drwxrwsr-x root:freeswitch — group-write and "s", no world-write
ls -l "$DIR"                       # existing files exactly as in the preflight
```

In FS-ENRS (Super Admin): `GET /api/v1/freeswitch-server` → `profile_folder.ready: true` (also shows `mode`,
`setgid`, `world_writable`, `group_matches_fs_gid`). Then deploy one gateway and check:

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
| `PROFILE_FOLDER_NOT_READY` | FS-ENRS cannot write there, or the folder is world-writable |
| `FS_GROUP_NOT_APPLIED` | `FS_GID` is set but the backend is not a member of that group |
| `FILE_NOT_OURS` | a file with the gateway's name exists and was not written by FS-ENRS; it was left unchanged |

## 4. Rollback

Restore the folder to what the preflight recorded:

```bash
sudo chmod g-ws "$DIR"                       # or: sudo chmod <recorded mode> "$DIR"
sudo chgrp <recorded group> "$DIR"
sudo gpasswd -d <backend-user> <group>       # only if you added it in §2; restart the backend
```

Remove `FS_GID` from `.env` if you added it, and restart the backend. Gateway files already written keep loading
in FreeSWITCH. New gateway deploys are then refused with `PROFILE_FOLDER_NOT_READY` until the folder is prepared
again; calls are not affected.
