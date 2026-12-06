-- =============================================================================
-- ers_conference_bridge.lua
-- ERS Emergency Response System — Conference Bridge Handler
-- =============================================================================
--
-- Entry point: FreeSWITCH dialplan for ERS trigger numbers (e.g. 1222).
--
-- Flow:
--   1. GET /internal/ers/lookup?number=<dest>
--      Full config: slots, responders, queue settings, gateway, recording
--   2. Determine slot (primary / secondary / queued) from API response
--   3. POST /internal/ers/incidents — create ACTIVE or QUEUED incident
--   4. QUEUED path:
--      a. Play queue announcement + hold music
--      b. Poll GET /internal/ers/incidents/<uuid>/status every POLL_MS ms
--      c. Break when status → ACTIVE; invite primary responders
--   5. ACTIVE path:
--      a. Start recording if cfg.record_conferences
--      b. Invite tier responders via freeswitch.bgapi() — non-blocking
--      c. session:execute("conference", …) — blocks until caller disconnects
--   6. POST /internal/ers/incidents/<uuid>/complete — close incident + recording path
--
-- Dialplan example:
--   <extension name="ers_1222">
--     <condition field="destination_number" expression="^(1222)$">
--       <action application="lua" data="ers_conference_bridge.lua"/>
--     </condition>
--   </extension>
--
-- Environment variables (set in /etc/freeswitch/vars.xml or shell):
--   ENRS_INTERNAL_API  — backend base URL (default: http://127.0.0.1:4100/api/v1/internal)
--   FS_INTERNAL_KEY    — X-Internal-Key header value (required)
--   ENRS_ERS_REC_DIR   — recording directory (default: FreeSWITCH recordings_dir/ers)
--   PIPER_LUA_URL      — Piper TTS service URL reachable from FreeSWITCH (required for TTS prompts)
-- =============================================================================

local API_BASE      = os.getenv("ENRS_INTERNAL_API") or "http://127.0.0.1:4100/api/v1/internal"
local API_KEY       = os.getenv("FS_INTERNAL_KEY")   or ""
-- Recording folder: ENRS_ERS_REC_DIR (set by the install, Step 13) → FreeSWITCH's own
-- recordings_dir/ers (works on any install layout) → old fixed folder (last resort).
local function fs_rec_dir(sub, fixed)
  local ok, v = pcall(function() return freeswitch.API():execute("global_getvar", "recordings_dir") end)
  v = ok and v and tostring(v):gsub("%s+$", "") or ""
  if v:sub(1, 1) ~= "/" or v:find("'", 1, true) then return fixed end
  local dir = v .. "/" .. sub
  os.execute("mkdir -p '" .. dir .. "'")
  return dir
end
local REC_DIR       = os.getenv("ENRS_ERS_REC_DIR")  or fs_rec_dir("ers", "/opt/freeswitch/recordings/ers")
local PIPER_URL     = os.getenv("PIPER_LUA_URL") or ""
local HTTP_TIMEOUT  = 8
local POLL_MS       = 3000      -- queue poll interval in milliseconds
local RETRY_RING_S  = 30        -- default seconds between retry rings

local json_ok, json = pcall(require, "cjson")
if not json_ok then json = nil end

local function log(level, msg)
  freeswitch.consoleLog(level or "INFO", "[ERS_CONF] " .. tostring(msg) .. "\n")
end

local function url_encode(s)
  return (tostring(s or "")):gsub("[^%w%-%.%_%~]", function(c)
    return string.format("%%%02X", string.byte(c))
  end)
end

local function http_get(path)
  local cmd = string.format(
    'curl -sf -m %d -H "X-Internal-Key: %s" "%s%s" 2>/dev/null',
    HTTP_TIMEOUT, API_KEY, API_BASE, path
  )
  local h = io.popen(cmd)
  local raw = h and h:read("*a") or ""
  if h then h:close() end
  if raw == "" or not json then return nil end
  local ok, d = pcall(json.decode, raw)
  return ok and d or nil
end

local function http_post(path, payload)
  local body = json and json.encode(payload) or "{}"
  local safe = body:gsub("'", "'\\''")
  local cmd  = string.format(
    "curl -sf -m %d -X POST -H 'Content-Type: application/json' -H 'X-Internal-Key: %s' -d '%s' '%s%s' 2>/dev/null",
    HTTP_TIMEOUT, API_KEY, safe, API_BASE, path
  )
  local h = io.popen(cmd)
  local raw = h and h:read("*a") or ""
  if h then h:close() end
  if raw == "" or not json then return nil end
  local ok, d = pcall(json.decode, raw)
  return ok and d or nil
end

local function http_patch(path, payload)
  local body = json and json.encode(payload) or "{}"
  local safe = body:gsub("'", "'\\''")
  local cmd  = string.format(
    "curl -sf -m %d -X PATCH -H 'Content-Type: application/json' -H 'X-Internal-Key: %s' -d '%s' '%s%s' 2>/dev/null",
    HTTP_TIMEOUT, API_KEY, safe, API_BASE, path
  )
  local h = io.popen(cmd)
  local raw = h and h:read("*a") or ""
  if h then h:close() end
  if raw == "" or not json then return nil end
  local ok, d = pcall(json.decode, raw)
  return ok and d or nil
end

local _tts_dir = nil
local _tts_seq = 0

local function _get_tts_dir()
  if _tts_dir then return _tts_dir end
  local api = freeswitch.API()
  local rec = api:execute("global_getvar", "recordings_dir") or "/var/lib/freeswitch/recordings"
  _tts_dir = rec .. "/ers_tts"
  os.execute("mkdir -p '" .. _tts_dir .. "'")
  return _tts_dir
end

local function speak(text)
  if not text or text == "" then return end
  if not session:ready() then return end
  if PIPER_URL == "" then
    freeswitch.consoleLog("WARN", "[ERS_CONF] PIPER_LUA_URL not set — prompt is silent\n")
    return
  end
  local tts_dir   = _get_tts_dir()
  local call_uuid = session:getVariable("uuid") or "u"
  _tts_seq = _tts_seq + 1
  local wav_path  = tts_dir .. "/tts_" .. call_uuid .. "_" .. _tts_seq .. ".wav"
  local body      = '{"text":' .. string.format("%q", text) .. ',"sample_rate":8000}'
  local safe_b    = body:gsub("'", "'\\''")
  local cmd = string.format(
    "curl -sf -m 25 -X POST -H 'Content-Type: application/json' -d '%s' '%s/synthesize' -o '%s' && echo piper_ok",
    safe_b, PIPER_URL, wav_path)
  local h   = io.popen(cmd .. " 2>/dev/null")
  local out = h and h:read("*a") or ""
  if h then h:close() end
  local fsize = 0
  local fh = io.open(wav_path, "rb")
  if fh then fsize = fh:seek("end") or 0; fh:close() end
  if out:find("piper_ok", 1, true) and fsize > 100 then
    session:streamFile(wav_path)
    os.remove(wav_path)
    return
  end
  freeswitch.consoleLog("ERR",
    "[ERS_CONF] Piper synthesis failed (url=" .. PIPER_URL .. " fsize=" .. fsize .. ") — prompt is silent\n")
  os.remove(wav_path)
  -- No flite fallback; mod_flite is disabled.
end

-- Originate outbound call to a responder and bridge them into the conference.
-- Uses freeswitch.bgapi() for true non-blocking origination (not session-tied).
local function invite_responder(number, conf_room, conf_profile, incident_uuid, gateway, c_num, c_name, sip_domain)
  local gw      = gateway or "user"
  local profile = conf_profile or "default"
  -- Keep only characters legal in an unquoted FreeSWITCH channel variable value and
  -- a SIP URI user part: digits, +, -, .  Strips spaces, parentheses, and any
  -- other formatting so 05XXXXXXXX, +91XXXXXXXXXX, and +9665XXXXXXXX all work
  -- identically regardless of how the originating SIP UA presented the number.
  local num_val  = (c_num  or ""):gsub("[^%d%+%-%.]", "")
  -- Strip SIP-unsafe chars then trim whitespace.  An empty or blank name is treated
  -- as absent — injecting effective_caller_id_name='' with sip_cid_type=pid would
  -- produce an invalid PAI header with an empty display-name field.
  local name_val = ((c_name or ""):gsub("['}\\]", "")):match("^%s*(.-)%s*$")

  -- Number vars are unconditional — responders must always see who called.
  -- Name vars are conditional — omitted when no caller name is available.
  -- sip_cid_type=pid instructs Sofia to auto-generate PAI from effective_* vars:
  --   Name present:  "Name" <sip:number@domain>   → Avaya shows display name
  --   Name absent:   <sip:number@domain>           → Avaya shows number only
  -- Suppressed entirely when no SIP domain is configured on the gateway.
  local id_vars
  if name_val ~= "" then
    id_vars = string.format(
      "origination_caller_id_number=%s,origination_caller_id_name='%s',"
      .. "effective_caller_id_number=%s,effective_caller_id_name='%s'",
      num_val, name_val, num_val, name_val)
  else
    id_vars = string.format(
      "origination_caller_id_number=%s,effective_caller_id_number=%s",
      num_val, num_val)
  end
  local pai_opt = ""
  if num_val ~= "" and sip_domain and sip_domain ~= "" then
    pai_opt = ",sip_cid_type=pid"
  end
  local cmd = string.format(
    "originate {ignore_early_media=true,call_timeout=30,%s%s}%s/%s &conference(%s@%s)",
    id_vars, pai_opt, gw, number, conf_room, profile
  )
  log("INFO", "Inviting " .. number .. " → " .. conf_room)
  freeswitch.bgapi(cmd)

  -- Log the invitation to the API (best-effort — don't block on failure)
  http_patch("/ers/incidents/" .. incident_uuid .. "/responder", {
    responder_number = number,
    status           = "INVITED",
    joined_via       = "ORIGINATE",
    joined_at        = os.date("!%Y-%m-%dT%H:%M:%SZ"),
  })
end

local function invite_tier(responders, conf_room, conf_profile, incident_uuid, cfg, c_num, c_name)
  if not responders or #responders == 0 then
    log("WARN", "No responders configured for " .. conf_room)
    return
  end
  local gw         = cfg and cfg.gateway_name and ("sofia/gateway/" .. cfg.gateway_name) or nil
  -- gateway_sip_domain is returned by /ers/lookup from sip_gateways.sip_domain.
  -- Empty string when no gateway is configured — invite_responder suppresses PAI in that case.
  local sip_domain = (cfg and cfg.gateway_sip_domain) or ""
  for _, number in ipairs(responders) do
    invite_responder(number, conf_room, conf_profile, incident_uuid, gw, c_num, c_name, sip_domain)
  end
  log("INFO", "Invited " .. #responders .. " responders to " .. conf_room)
end

-- ── Main ──────────────────────────────────────────────────────────────────────

local dest        = session:getVariable("destination_number") or ""
local caller      = session:getVariable("caller_id_number")   or ""
local caller_name = session:getVariable("caller_id_name")     or ""

log("INFO", "ERS call: dest=" .. dest .. " caller=" .. caller)

-- 1. Lookup full ERS configuration from backend
--    Lua never has hardcoded logic — all decisions come from API response
local lookup = http_get("/ers/lookup?number=" .. url_encode(dest))

if not lookup or not lookup.success then
  log("ERR", "ERS lookup failed for number: " .. dest)
  session:answer()
  speak("The emergency response system is not configured for this number. Please dial 9-1-1 for life-threatening emergencies.")
  session:sleep(500)
  session:hangup("UNALLOCATED_NUMBER")
  return
end

local cfg = lookup.data
log("INFO", "ERS config loaded: id=" .. tostring(cfg.configuration_id) ..
    " name=" .. tostring(cfg.name) ..
    " slot=" .. tostring(cfg.slot) ..
    " can_accept=" .. tostring(cfg.can_accept))

session:answer()
session:sleep(400)

-- 2. Determine conference room, responders, and retry settings based on slot
local conf_room, responders, tier_retry_count, tier_retry_interval_sec

if cfg.slot == 1 then
  -- Use configured bridge number (e.g. 7000) as room name so participants
  -- can dial that extension to rejoin. Falls back to legacy name if not set.
  if cfg.primary_bridge_number and tostring(cfg.primary_bridge_number) ~= "" then
    conf_room = tostring(cfg.primary_bridge_number)
  else
    conf_room = string.format("ers_cfg%d_primary", cfg.configuration_id)
  end
  responders             = cfg.primary_responders or {}
  tier_retry_count       = cfg.primary_retry_count or 3
  tier_retry_interval_sec = cfg.primary_retry_interval_sec or RETRY_RING_S
  log("INFO", "Slot 1 — primary bridge room=" .. conf_room .. " responders=" .. #responders)
elseif cfg.slot == 2 then
  if cfg.secondary_bridge_number and tostring(cfg.secondary_bridge_number) ~= "" then
    conf_room = tostring(cfg.secondary_bridge_number)
  else
    conf_room = string.format("ers_cfg%d_secondary", cfg.configuration_id)
  end
  responders             = cfg.secondary_responders or {}
  tier_retry_count       = cfg.secondary_retry_count or 3
  tier_retry_interval_sec = cfg.secondary_retry_interval_sec or RETRY_RING_S
  log("INFO", "Slot 2 — secondary bridge room=" .. conf_room .. " responders=" .. #responders)
else
  -- Will be queued — use primary bridge number as placeholder (backend will
  -- assign the real room when the call is promoted from the queue)
  if cfg.primary_bridge_number and tostring(cfg.primary_bridge_number) ~= "" then
    conf_room = tostring(cfg.primary_bridge_number)
  else
    conf_room = string.format("ers_cfg%d_primary", cfg.configuration_id)
  end
  responders             = {}
  tier_retry_count       = cfg.primary_retry_count or 3
  tier_retry_interval_sec = cfg.primary_retry_interval_sec or RETRY_RING_S
  log("INFO", "Slot " .. cfg.slot .. " — will be queued, room=" .. conf_room)
end

local conf_profile = cfg.conference_profile or "default"
local is_queued    = not cfg.can_accept

-- 3. Create the incident record in the database
local incident_resp = http_post("/ers/incidents", {
  configuration_id = cfg.configuration_id,
  caller_number    = caller,
  caller_name      = caller_name ~= "" and caller_name or nil,
  conference_room  = conf_room,
  group_type       = (cfg.slot == 1) and "primary" or "secondary",
  recording_path   = nil,
  status           = is_queued and "QUEUED" or "ACTIVE",
})

if not incident_resp then
  log("ERR", "Failed to create ERS incident — API unreachable")
  speak("Emergency response system is temporarily unavailable. Please dial 9-1-1 for life-threatening emergencies.")
  session:hangup("SERVICE_UNAVAILABLE")
  return
end

local incident_uuid = incident_resp.incident_uuid or ""
log("INFO", "Incident created: uuid=" .. incident_uuid .. " queued=" .. tostring(is_queued))

-- 4. QUEUED path: play hold and poll until dequeued
if is_queued then
  if not cfg.queue_enabled then
    speak("All emergency response bridges are currently active and queue is disabled. Please call back shortly.")
    session:hangup("USER_BUSY")
    return
  end

  log("INFO", "Entering queue for incident " .. incident_uuid)

  -- Play queue announcement
  local q_audio    = cfg.queue_announcement_audio or ""
  local q_music    = cfg.queue_music_path or ""
  local q_timeout  = cfg.queue_timeout_sec or 0
  local wait_start = os.time()

  if q_audio ~= "" then
    session:streamFile(q_audio)
  else
    speak("All emergency response bridges are currently active. You are number " ..
          tostring(cfg.slot - cfg.max_concurrent_conferences) ..
          " in queue. Please remain on the line and do not hang up.")
  end

  -- Hold music + status polling loop
  while session:ready() do
    if q_timeout > 0 and (os.time() - wait_start) >= q_timeout then
      log("WARN", "Queue timeout (" .. q_timeout .. "s) reached for " .. incident_uuid)
      speak("You have been in queue longer than the maximum wait time. Goodbye.")
      session:hangup("NORMAL_CLEARING")
      return
    end

    -- Play hold music (a segment at a time) or sleep
    if q_music ~= "" then
      if session:ready() then session:execute("playback", q_music) end
    else
      session:sleep(POLL_MS)
    end

    -- Poll incident status
    local status_resp = http_get("/ers/incidents/" .. incident_uuid .. "/status")
    if status_resp then
      if status_resp.status == "ACTIVE" then
        -- We've been promoted out of queue
        conf_room  = status_resp.conference_room or conf_room
        log("INFO", "Dequeued → joining conference " .. conf_room)
        break
      elseif status_resp.status == "COMPLETED" then
        speak("The emergency has been resolved. Goodbye.")
        session:hangup("NORMAL_CLEARING")
        return
      end
    end
  end

  if not session:ready() then
    log("INFO", "Caller hung up while queued: " .. incident_uuid)
    return
  end

  -- When dequeued, invite primary responders to this caller's conference
  speak("An emergency bridge is now available. Connecting you now.")
  session:sleep(300)
  invite_tier(cfg.primary_responders or {}, conf_room, conf_profile, incident_uuid, cfg, caller, caller_name)
end

-- 5. ACTIVE path: join conference, invite responders, start recording

-- Start recording first (before conference join, so we capture everything)
local rec_path = nil
if cfg.record_conferences then
  local rec_dir = (cfg.recording_directory ~= "" and cfg.recording_directory) or REC_DIR
  local date_str = os.date("%Y-%m-%d")
  rec_path = string.format("%s/ers_%s_%s.wav", rec_dir, conf_room, date_str)
  session:execute("record_session", rec_path)
  log("INFO", "Recording to: " .. rec_path)
end

-- Invite tier responders (non-blocking)
if not is_queued and #responders > 0 then
  invite_tier(responders, conf_room, conf_profile, incident_uuid, cfg, caller, caller_name)
end

-- Announce before bridging
speak("Connecting to emergency response. Responders are being contacted. Please stay on the line.")
session:sleep(300)

-- Apply max duration limit if set
if cfg.max_conference_duration_min and cfg.max_conference_duration_min > 0 then
  session:execute("set", "conference_max_duration=" .. tostring(cfg.max_conference_duration_min * 60))
end

-- Join the conference — caller stays here until they disconnect
log("INFO", "Entering conference: " .. conf_room .. "@" .. conf_profile)
session:execute("conference", conf_room .. "@" .. conf_profile)

-- 6. Caller left the conference — complete incident
log("INFO", "Caller disconnected from conference " .. conf_room)

http_post("/ers/incidents/" .. incident_uuid .. "/complete", {
  recording_file = rec_path or nil,
})

log("INFO", "ERS incident " .. incident_uuid .. " completed")
session:hangup("NORMAL_CLEARING")
