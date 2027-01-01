-- =============================================================================
-- ens_blast_trigger.lua
-- ENS Emergency Notification — Blast Trigger
-- =============================================================================
--
-- Entry point: FreeSWITCH dialplan for ENS blast trigger numbers (e.g. 1888).
--
-- Flow:
--   1. GET /internal/ens/lookup?number=<dest> — fetch ENS config
--   2. If cfg.pin_required → collect DTMF → POST /internal/ens/verify-pin
--      (max 3 attempts in this call; hangup CALL_REJECTED on failure). The backend
--      counts wrong PINs across calls and locks a caller out (W0 PR-A,
--      services/pinGuard.js); a request carrying the PIN is sent from a private
--      temporary file, never on the curl command line.
--   3. Play prompt → record blast message to ENRS_REC_DIR/<filename>.wav
--      (validates file ≥ 5000 bytes; hangup if too short)
--   4. POST /internal/ens/campaign/start — backend manages outbound delivery
--   5. Speak confirmation (N contacts notified) and hangup
--
-- Dialplan example:
--   <extension name="ens_blast">
--     <condition field="destination_number" expression="^(1888)$">
--       <action application="lua" data="ens_blast_trigger.lua"/>
--     </condition>
--   </extension>
--
-- Environment variables (set in /etc/freeswitch/vars.xml or shell):
--   ENRS_INTERNAL_API  — backend base URL (default: http://127.0.0.1:4100/api/v1/internal)
--   FS_INTERNAL_KEY    — X-Internal-Key header value (required)
--   ENRS_REC_DIR       — ENS recording directory (default: FreeSWITCH recordings_dir/ens)
--   PIPER_LUA_URL      — Piper TTS service URL reachable from FreeSWITCH (required for TTS prompts)
-- =============================================================================

local API_BASE     = os.getenv("ENRS_INTERNAL_API") or "http://127.0.0.1:4100/api/v1/internal"
local API_KEY      = os.getenv("FS_INTERNAL_KEY")   or ""
-- Recording folder: ENRS_REC_DIR (set by the install, Step 13) → FreeSWITCH's own
-- recordings_dir/ens (works on any install layout) → old fixed folder (last resort).
local function fs_rec_dir(sub, fixed)
  local ok, v = pcall(function() return freeswitch.API():execute("global_getvar", "recordings_dir") end)
  v = ok and v and tostring(v):gsub("%s+$", "") or ""
  if v:sub(1, 1) ~= "/" or v:find("'", 1, true) then return fixed end
  local dir = v .. "/" .. sub
  os.execute("mkdir -p '" .. dir .. "'")
  return dir
end
local REC_DIR      = os.getenv("ENRS_REC_DIR")      or fs_rec_dir("ens", "/opt/freeswitch/recordings/ens")
local PIPER_URL    = os.getenv("PIPER_LUA_URL") or ""
local HTTP_TIMEOUT = 8

local json_ok, json = pcall(require, "cjson")
if not json_ok then json = nil end

local function log(level, msg)
  freeswitch.consoleLog(level or "INFO", "[BLAST] " .. tostring(msg) .. "\n")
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

-- W0 PR-A: POST whose body carries the PIN. The body goes through a private temporary
-- file (os.tmpname creates it mode 0600; removed at once) with curl --data-binary, so
-- the PIN is never in a process argument list. No -f: a refusal (401/423/503) still
-- returns its JSON reason. 40 s: the backend may pause while a service is under attack.
local function post_secret(path, payload)
  if not json then return nil end
  local okt, tmp = pcall(os.tmpname)   -- raises when the file cannot be made
  local f = okt and tmp and io.open(tmp, "w")
  if not f then
    log("ERR", "cannot create a temporary file for " .. path)
    return nil
  end
  f:write(json.encode(payload))
  f:close()
  local cmd = string.format(
    "curl -s -m 40 -X POST -H 'Content-Type: application/json' -H 'X-Internal-Key: %s' --data-binary '@%s' '%s%s' 2>/dev/null",
    API_KEY, tmp, API_BASE, path
  )
  local h = io.popen(cmd)
  local raw = h and h:read("*a") or ""
  if h then h:close() end
  os.remove(tmp)
  if raw == "" then return nil end
  local ok, d = pcall(json.decode, raw)
  return ok and d or nil
end

local _tts_dir = nil
local _tts_seq = 0

local function _get_tts_dir()
  if _tts_dir then return _tts_dir end
  local api = freeswitch.API()
  local rec = api:execute("global_getvar", "recordings_dir") or "/var/lib/freeswitch/recordings"
  _tts_dir = rec .. "/ens_tts"
  os.execute("mkdir -p '" .. _tts_dir .. "'")
  return _tts_dir
end

local function speak(text)
  if not text or text == "" then return end
  if not session:ready() then return end
  if PIPER_URL == "" then
    freeswitch.consoleLog("WARN", "[ENS_BLAST] PIPER_LUA_URL not set — prompt is silent\n")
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
    "[ENS_BLAST] Piper synthesis failed (url=" .. PIPER_URL .. " fsize=" .. fsize .. ") — prompt is silent\n")
  os.remove(wav_path)
  -- No flite fallback; mod_flite is disabled.
end

-- W0 PR-A (T-1): the former `read` call returned read_result (the read STATUS, e.g.
-- "success"), never the digits, and its empty sound-file argument shifted the other
-- arguments — so no PIN could ever be accepted. getDigits returns the digits themselves
-- (same call as the IVR executor's gather); the digits never go into a channel variable.
local function collect_digits(timeout_ms, max_len)
  return session:getDigits(max_len or 20, "#", timeout_ms or 8000, 3000) or ""
end

-- ── Main ──────────────────────────────────────────────────────────────────────

local dest   = session:getVariable("destination_number") or ""
local caller = session:getVariable("caller_id_number")   or ""

log("INFO", "ENS blast triggered: dest=" .. dest .. " caller=" .. caller)

-- 1. Lookup configuration (no hardcoded logic — everything from API)
local lookup = http_get("/ens/lookup?number=" .. url_encode(dest))

if not lookup or not lookup.success then
  log("ERR", "ENS lookup failed for number: " .. dest)
  session:answer()
  speak("This emergency notification number is not configured. Please contact your system administrator.")
  session:sleep(500)
  session:hangup("UNALLOCATED_NUMBER")
  return
end

local cfg = lookup.data
log("INFO", "ENS config: id=" .. tostring(cfg.configuration_id) ..
    " name=" .. tostring(cfg.name) ..
    " pin_required=" .. tostring(cfg.pin_required))

session:answer()
session:sleep(400)

-- 2. PIN verification (if configured)
-- The verified PIN is kept and sent with the campaign start: /campaign/start
-- re-checks it server-side (defense-in-depth) and rejects a start without it (401).
local verified_pin = nil
if cfg.pin_required then
  local verified = false
  local attempts = 0
  local max_attempts = 3
  session:flushDigits()   -- keys pressed before the prompt are not part of the PIN

  repeat
    if attempts == 0 then
      speak("Welcome to the Emergency Notification System. Please enter your authorization PIN followed by the pound key.")
    else
      speak("Incorrect PIN. Please try again.")
    end

    local entered = collect_digits(8000, 20)

    if entered == "" then
      speak("No PIN entered. Goodbye.")
      session:hangup("NORMAL_CLEARING")
      return
    end

    local verify = post_secret("/ens/verify-pin", {
      trigger_number = dest,
      pin            = entered,
      caller_number  = caller,
    })

    if verify and verify.authorized then
      log("INFO", "PIN authorized: " .. dest)
      verified = true
      verified_pin = entered
    elseif verify and verify.reason == "invalid_pin" then
      attempts = attempts + 1
      log("WARN", "PIN attempt " .. attempts .. " failed for " .. dest)
    else
      -- Locked out, busy, or no answer from the backend: end the call (an error is
      -- never counted as a wrong PIN).
      local reason = verify and verify.reason or "unavailable"
      log("WARN", "PIN check refused for " .. dest .. ": " .. reason)
      if reason == "locked" then
        speak("Access to this service is temporarily locked. Goodbye.")
      elseif reason == "busy" then
        speak("The service is busy. Please call again in a moment. Goodbye.")
      else
        speak("The service is temporarily unavailable. Please try again later.")
      end
      session:hangup("CALL_REJECTED")
      return
    end
  until verified or attempts >= max_attempts

  if not verified then
    log("WARN", "Max PIN attempts exceeded: " .. dest .. " from " .. caller)
    speak("Maximum authorization attempts exceeded. Goodbye.")
    session:hangup("CALL_REJECTED")
    return
  end
end

-- 3. Record blast message
local timestamp    = os.time()
local safe_caller  = caller:gsub("[^%d]", "")
local rec_filename = string.format("ens_%d_%s_%d.wav", cfg.configuration_id, safe_caller, timestamp)
local rec_path     = REC_DIR .. "/" .. rec_filename

speak("You are now connected to the Emergency Notification System. Please record your emergency message after the tone. Press the pound key when finished.")
session:sleep(600)

-- Beep
session:execute("playback", "tone_stream://%(800,200,440)")
session:sleep(100)

-- Record (max 180 s, stop on #, silence detection after 3 s)
session:execute("record", rec_path .. " 180 500 3 #")
session:sleep(400)

-- Verify recording has meaningful content
local rec_size = 0
local fh = io.open(rec_path, "rb")
if fh then
  rec_size = fh:seek("end") or 0
  fh:close()
end

if rec_size < 5000 then
  log("WARN", "Recording too short (bytes=" .. rec_size .. ") — aborting campaign")
  speak("Your message was too short to process. Please call back and record a longer message.")
  session:hangup("NORMAL_CLEARING")
  return
end

log("INFO", "Recording saved: " .. rec_path .. " bytes=" .. rec_size)

-- 4. Start the outbound campaign
speak("Thank you. Starting your emergency notification now. Please stay on the line for confirmation.")
session:sleep(400)

local start_body = {
  trigger_number = dest,
  recording_file = rec_path,
  caller_number  = caller,
  pin            = verified_pin,   -- nil (omitted) when the service has no PIN
}
-- With a PIN: sent from a temporary file (W0 PR-A). Without: the original request.
local campaign
if verified_pin then
  campaign = post_secret("/ens/campaign/start", start_body)
else
  campaign = http_post("/ens/campaign/start", start_body)
end

if not campaign or not campaign.success then
  local err_msg = campaign and campaign.error or "no response from server"
  log("ERR", "Campaign start failed: " .. err_msg)
  speak("There was a problem starting your notification. Please contact your administrator or try again.")
  session:hangup("NORMAL_CLEARING")
  return
end

local destinations = campaign.total_destinations or 0
log("INFO", "Campaign started: id=" .. tostring(campaign.campaign_id) ..
    " destinations=" .. tostring(destinations))

-- 5. Confirmation and disconnect
local confirm_msg
if destinations == 0 then
  confirm_msg = "Your emergency notification has been registered. No contacts are currently configured."
elseif destinations == 1 then
  confirm_msg = "Your emergency notification has been sent to 1 contact."
else
  confirm_msg = string.format("Your emergency notification has been sent to %d contacts.", destinations)
end

speak(confirm_msg .. " Thank you.")
session:sleep(600)

session:hangup("NORMAL_CLEARING")
