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

## IVR files (0c)

Deploying an IVR flow writes two files through the same safe writer as the gateway files:
`dialplan/default/enrs_ivr.xml` (mode `0644`) and `scripts/ivr_executor.lua` (mode `0640`). Both carry a
`MANAGED BY FS-ENRS` marker. FS-ENRS checks the folders the same way as above (§1–§3), but it does not create
them and needs write access to both.

**1. The connection key lives in FreeSWITCH's environment.** The IVR script no longer contains the key; like the
ENS/ERS scripts it reads `FS_INTERNAL_KEY` (the same value as the backend's `INTERNAL_API_KEY`) with
`os.getenv`. That only sees the environment FreeSWITCH was started with:

- systemd (FreeSWITCH on the host): FS-CP's `prepare-freeswitch-env.sh` writes a host systemd drop-in for
  this. By hand: put `FS_INTERNAL_KEY=<the key>` in `/etc/freeswitch/fs-enrs.env` (owner root, mode `0600`) and
  a drop-in such as `/etc/systemd/system/freeswitch.service.d/enrs.conf` with `[Service]` /
  `EnvironmentFile=/etc/freeswitch/fs-enrs.env`, then `sudo systemctl daemon-reload && sudo systemctl restart
  freeswitch`. Use `EnvironmentFile=`, not `Environment=FS_INTERNAL_KEY=…`: `systemctl show` reveals
  `Environment=` values to every local user;
- Docker: the FreeSWITCH container's environment (`env_file` / `environment`), then recreate the container.

A `<X-PRE-PROCESS cmd="set" …>` in `vars.xml` does **not** reach the scripts. Check without printing the key:
`fs_cli -x 'lua ~stream:write(((os.getenv("FS_INTERNAL_KEY") or "") ~= "") and "yes" or "no")'` must print `yes`.
Changing the key (rotation) now means: new value in the backend `.env` **and** in the FreeSWITCH environment,
restart both. When the key is missing, the script logs
`[ivr_executor] FS_INTERNAL_KEY is not set in the FreeSWITCH environment` once per IVR call.

**2. FS_GID.** The executor is `0640`. If FreeSWITCH runs as root or as the backend user, nothing is needed
(lab 2026-12-25: FreeSWITCH runs as root). If it runs as another user, set `FS_GID` in the backend `.env` to
FreeSWITCH's group, make the backend user a member of it and restart the backend; otherwise FreeSWITCH cannot
read the script.

**3. What a refused deploy means.** A refused deploy changed nothing; IVR calls keep using the current files.

| Code | Meaning | What to do |
|---|---|---|
| `INTERNAL_KEY_MISSING_IN_FREESWITCH` | FreeSWITCH answered the key check with "no" | set the key as in point 1, restart FreeSWITCH, deploy again |
| `INTERNAL_KEY_NOT_CONFIRMED` | FreeSWITCH did not answer (or gave an odd answer) while the script on disk is still the older one with the key in it | bring FreeSWITCH up / load `mod_lua`, check point 1, deploy again |
| `IVR_FILE_CHANGED_BY_HAND` | a marked IVR file was edited on the server since FS-ENRS wrote it | keep what you need from it, then move it aside (`sudo mv enrs_ivr.xml /root/enrs_ivr.xml.hand-edited`) and deploy again; FS-ENRS writes a fresh file |
| `IVR_FILE_NOT_OURS` | an unmarked file is there that is not exactly what an earlier FS-ENRS wrote (or FS-ENRS cannot read it) | check where it came from; if it is not needed, move it aside as above and deploy again |
| `FILE_NOT_REPLACEABLE`, `PROFILE_FOLDER_NOT_READY`, `PROFILE_FOLDER_MISSING`, `FS_GROUP_NOT_APPLIED` | same as for gateways (§3) | prepare the folder as in §2 |
| `IVR_PATH_NOT_RECORDABLE` | the configured FreeSWITCH folder is not a plain absolute path | fix `FS_DIALPLAN_DIR` / `FS_SCRIPT_DIR` |
| `IVR_DEPLOY_BUSY` | another IVR deploy was still running after 45 s | deploy again in a minute |

"Files written, not loaded" (HTTP 202) means FreeSWITCH did not answer the reload: the new script is live at the
next call, the new dialplan loads at the next `reloadxml` or restart. Deploy again once FreeSWITCH is connected.

**4. Backups.** Next to each file: `.enrs_ivr.xml.<ms>.<hex>.bak` and `.ivr_executor.lua.<ms>.<hex>.bak`, the
newest 3 kept. The first deploy after the upgrade keeps the earlier unmarked file as `…legacy.bak` (never
removed automatically). The executor's legacy backup is a private `0600` copy with the old key taken out (its key
line reads the key from the environment instead). Backups are hidden files; list them with `ls -la`.

**5. Going back.** When FreeSWITCH refuses a new dialplan, FS-ENRS puts the previous files back itself
(`failed_restored`; this is not an automatic rollback of older deploys). To go back by hand: copy a backup over
the file keeping the mode (`sudo cp --preserve=mode .enrs_ivr.xml.<…>.bak enrs_ivr.xml`), then
`fs_cli -x reloadxml` (expect `+OK [Success]`). Copying the executor's `…legacy.bak` back by hand gives the
env-reading version (key line removed), not the original file: FreeSWITCH needs `FS_INTERNAL_KEY` (point 1).
Going back to an
FS-ENRS version before 0c: that version writes both files again on its next deploy (with the key in the script)
and ignores the `fs_managed_files` table; nothing else is needed.

**6. Lab check after the first deploy.** FS-ENRS replaces the file, so `enrs_ivr.xml` is then owned by the backend
user (mode `0644`) instead of root. That is fine when FreeSWITCH runs as root or can read the file
(`ls -l` and one test call to an IVR number confirm it).
