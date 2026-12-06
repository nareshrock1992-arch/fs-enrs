-- TEST FIXTURE (fs-enrs): copy of fs-cc freeswitch/scripts/cc_hours.lua with the M4c
-- library guard (fs-cc branch feat/m4c-schedules-internal-api, 2026-12-06). fs-cc owns the
-- real file; it is deployed to the FreeSWITCH scripts folder by fs-cc, not by fs-enrs.
--[[
cc_hours.lua <queue name>  —  M4b: queue calls follow business hours (fs-cc).

First action in each queue extension, BEFORE `answer`:
  <action application="lua" data="cc_hours.lua support@default"/>

fs-cc (backend/services/hoursFileService.js) writes one small file per scheduled
queue into the hours folder. All time zones, summer time and holidays are worked
out there by the same evaluate() the admin screen uses; this script only compares
epoch seconds.

  Open                             -> return; the dialplan continues to answer + callcenter.
  Closed / holiday                 -> answer, play the closed message, then hang up
                                      or move the caller into the other queue.
  No file / stale / bad / error    -> FAIL OPEN: return, the call goes to the queue as today
                                      (one WARNING line; a missing file is INFO, because
                                      queues without a schedule have no file).

Globals (all optional):
  CC_HOURS_ENFORCE=false   kill switch: every call goes to the queue (next call, no reload)
  cc_hours_dir             hours folder; if unset: <storage_dir>/cc-hours, then
                           /opt/freeswitch/var/lib/freeswitch/cc-hours
  sounds_dir               FreeSWITCH sounds folder; messages are read from <sounds_dir>/cc/

Channel variables:
  cc_hours_checked=true          set on the first check; a second run on the same call returns
  cc_hours_result=closed|holiday set when the caller was treated as closed

Caller numbers are never logged.

Library use (M4c, fs-enrs IVR step "Check opening hours"):
  CC_HOURS_AS_LIBRARY = true
  dofile(<script_dir> .. "/cc_hours.lua")   -- main does NOT run; nothing touches the call
  cc_hours_dirs(getGlobalVariable("cc_hours_dir"), getGlobalVariable("storage_dir"))
  cc_hours_decide(text, os.time())          -- text of <dir>/schedules/<schedule id>.hrs
fs-cc writes one such file for every schedule (queue=schedule:<id>, action=message).
]]

local DEFAULT_DIR = "/opt/freeswitch/var/lib/freeswitch/cc-hours"
local DEFAULT_MESSAGE = "cc_closed_default.wav"
local MAX_FILE_BYTES = 262144

-- File name for a queue: every byte outside [A-Za-z0-9_.@-] becomes "_", plus ".hrs".
-- Must match queueFileName() in backend/services/hoursFileService.js.
function cc_hours_file_name(queue)
  return (string.gsub(tostring(queue or ""), "[^A-Za-z0-9_%.@%-]", "_")) .. ".hrs"
end

-- Folders to look in, in order (pure). A set cc_hours_dir is the only one used.
function cc_hours_dirs(configured, storage)
  if configured ~= nil and configured ~= "" then return { configured } end
  local list = {}
  if storage ~= nil and storage ~= "" then list[#list + 1] = storage .. "/cc-hours" end
  list[#list + 1] = DEFAULT_DIR
  return list
end

local function valid_message(m)
  return type(m) == "string" and (string.match(m, "^[A-Za-z0-9_%-]+%.wav$") ~= nil
    or string.match(m, "^[A-Za-z0-9_%-]+%.mp3$") ~= nil)
end

-- Pure: parse an hours file and decide for epoch second `now`.
-- Returns { decision = "open"|"closed"|"holiday"|"failopen", reason, action, target, message }.
function cc_hours_decide(text, now)
  local r = { decision = "failopen", reason = "", action = "message", target = "", message = DEFAULT_MESSAGE }
  if type(text) ~= "string" or text == "" then r.reason = "no_file"; return r end
  if type(now) ~= "number" then r.reason = "no_time"; return r end

  local kv, opens, holidays = {}, {}, {}
  local ended, malformed = false, false
  for raw in string.gmatch(text .. "\n", "([^\n]*)\n") do
    local line = string.gsub(raw, "\r$", "")
    if line ~= "" then
      if ended then malformed = true; break end
      local k, v = string.match(line, "^([%a_]+)=(.*)$")
      if not k then malformed = true; break end
      if k == "open" or k == "holiday" then
        local a, b = string.match(v, "^(%d+)%-(%d+)$")
        a, b = tonumber(a), tonumber(b)
        if not a or not b or b <= a then malformed = true; break end
        local list = (k == "open") and opens or holidays
        list[#list + 1] = { a, b }
      elseif k == "end" then
        if v ~= "1" then malformed = true; break end
        ended = true
      else
        kv[k] = v
      end
    end
  end

  if kv.version ~= nil and kv.version ~= "1" then r.reason = "bad_version"; return r end
  if malformed then r.reason = "malformed"; return r end
  if kv.version == nil then r.reason = "bad_version"; return r end
  if not ended then r.reason = "no_end"; return r end
  local valid_until = tonumber(kv.valid_until or "")
  if not valid_until or not string.match(kv.valid_until, "^%d+$") then r.reason = "malformed"; return r end
  if now > valid_until then r.reason = "stale"; return r end
  if kv.action ~= "message" and kv.action ~= "queue" then r.reason = "malformed"; return r end

  if kv.action == "queue" and kv.target ~= nil and kv.target ~= "" then
    r.action = "queue"; r.target = kv.target
  end
  if valid_message(kv.message) then r.message = kv.message end

  for _, w in ipairs(opens) do
    if now >= w[1] and now < w[2] then r.decision = "open"; r.reason = "open"; return r end
  end
  for _, w in ipairs(holidays) do
    if now >= w[1] and now < w[2] then r.decision = "holiday"; r.reason = "holiday"; return r end
  end
  r.decision = "closed"
  r.reason = (#opens == 0) and "no_open_hours" or "closed"
  return r
end

-- Pure: is `target` a queue in the output of `callcenter_config queue list`?
-- Lines look like "name|strategy|moh_sound|...".
function cc_hours_queue_listed(list, target)
  if type(list) ~= "string" or type(target) ~= "string" or target == "" then return false end
  for line in string.gmatch(list, "[^\r\n]+") do
    local name = string.match(line, "^([^|]+)|")
    if name == target then return true end
  end
  return false
end

local function log(level, queue, decision, reason)
  freeswitch.consoleLog(level, string.format("[cc_hours] queue=%s decision=%s reason=%s\n",
    tostring(queue), tostring(decision), tostring(reason)))
end

local function file_exists(p)
  local f = io.open(p, "rb")
  if f then f:close(); return true end
  return false
end

local function main()
  local queue = argv and argv[1] or ""
  if freeswitch.getGlobalVariable("CC_HOURS_ENFORCE") == "false" then return end
  if not session or not session:ready() then return end
  if session:getVariable("cc_hours_checked") == "true" then return end
  session:setVariable("cc_hours_checked", "true")
  if queue == "" then log("WARNING", queue, "failopen", "no_queue_name"); return end

  -- Hours folder, first match wins: the cc_hours_dir global (if set), then
  -- <storage_dir>/cc-hours (Docker installs: works on every FreeSWITCH layout),
  -- then the old fixed folder (lab installs from before).
  local text = nil
  local name = cc_hours_file_name(queue)
  for _, dir in ipairs(cc_hours_dirs(freeswitch.getGlobalVariable("cc_hours_dir"),
                                      freeswitch.getGlobalVariable("storage_dir"))) do
    local f = io.open(dir .. "/" .. name, "rb")
    if f then text = f:read(MAX_FILE_BYTES); f:close(); break end
  end

  local r = cc_hours_decide(text, os.time())
  if r.decision == "failopen" then
    -- No file is normal for a queue without a schedule: quiet INFO. Anything else is a WARNING.
    log(r.reason == "no_file" and "INFO" or "WARNING", queue, r.decision, r.reason); return
  end
  if r.decision == "open" then log("INFO", queue, r.decision, r.reason); return end

  local how = (r.action == "queue") and ("then_queue:" .. r.target) or "then_end"
  log("INFO", queue, r.decision, r.reason .. " " .. how)
  session:setVariable("cc_hours_result", r.decision)
  session:answer()
  session:sleep(300)

  local sounds = freeswitch.getGlobalVariable("sounds_dir") or ""
  local file = sounds .. "/cc/" .. r.message
  if not file_exists(file) then file = sounds .. "/cc/" .. DEFAULT_MESSAGE end
  if session:ready() then session:streamFile(file) end

  if r.action == "queue" and session:ready() then
    local list = freeswitch.API():executeString("callcenter_config queue list")
    if cc_hours_queue_listed(list, r.target) then
      session:execute("callcenter", r.target)
    else
      log("WARNING", queue, r.decision, "target_queue_missing")
    end
  end
  if session:ready() then session:hangup("NORMAL_CLEARING") end
end

-- Runs only inside FreeSWITCH and not as a library (tests and fs-enrs load this file
-- for the pure functions; library users set CC_HOURS_AS_LIBRARY = true first).
if freeswitch ~= nil and not CC_HOURS_AS_LIBRARY then
  local ok, err = pcall(main)
  if not ok then
    pcall(log, "WARNING", argv and argv[1], "failopen", "error " .. string.gsub(tostring(err), "[\r\n]", " "))
  end
end
