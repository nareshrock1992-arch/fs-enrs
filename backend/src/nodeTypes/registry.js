/**
 * IVR Node-Type Registry — single source of truth for every node type.
 *
 * Phase 3: everything that previously had to be edited in THREE separate
 * places to add or change a node type (luaGenerator.js's hardcoded Lua
 * string, ivrValidator.js's Zod schema, PropertyPanel.jsx's hand-built
 * form) now lives here as one entry. luaGenerator.js iterates this to
 * build the dispatch table; GET /api/v1/ivr/node-types exposes configSchema
 * so the frontend renders forms generically instead of hand-building one
 * per type — see docs/EXTENDING_NODE_TYPES.md for the full walkthrough.
 *
 * This is a pure refactor of the 11 pre-existing node types — every
 * `luaHandler` body below is byte-for-byte the same Lua that
 * luaGenerator.js previously hardcoded inline. Validation (ivrValidator.js)
 * is NOT yet driven from this registry — configSchema here is presentation
 * + Lua-generation metadata, not a replacement for the Zod schemas, which
 * remain the source of truth for what the backend accepts. Unifying those
 * is a reasonable future step once this registry has proven itself, not
 * part of this refactor.
 *
 * ── configSchema field shape ──────────────────────────────────────────────
 *   key:        node property name (matches the graph JSON + Zod schema)
 *   label:      form field label
 *   fieldType:  'text' | 'textarea' | 'number' | 'select' | 'node_ref' | 'schedule_ref' |
 *               'audio_url' | 'branches_map' | 'mono_text'
 *   required:   boolean (informational — Zod schema is still authoritative)
 *   hint:       optional helper text shown under the field
 *   options:    for fieldType:'select' — [{ value, label }]
 *   placeholder, min, max, mono: passed through to the generic renderer
 *
 * ── ports ──────────────────────────────────────────────────────────────────
 * Selects one of a fixed set of port-rendering STRATEGIES FlowNode.jsx
 * already knows how to draw — adding a node type never requires adding a
 * new strategy unless its connection shape is genuinely novel (e.g. a
 * dynamic per-key branch map like gather's). This is a deliberately small,
 * closed set rather than a fully free-form per-node port spec: canvas
 * connection-dragging is stateful, unverifiable-without-a-browser code —
 * picking from known-working strategies keeps new node types safe to add
 * without ever touching FlowNode.jsx's rendering internals.
 *   'next'          — single 'next' output port, always shown
 *   'next_optional' — single 'next' output port, shown only if node.next is set (ens)
 *   'true_false'    — 'true_node' / 'false_node' output ports (condition)
 *   'branches'      — dynamic output ports, one per node.branches key (gather)
 *   'goto_target'   — single port keyed 'goto' (matches goto's target_node_id field)
 *   'none'          — no output port (hangup, ers, transfer — call-enders)
 */

export const NODE_TYPE_REGISTRY = [
  {
    type: 'play',
    label: 'Play Audio',
    icon: '▶',
    bg: '#1e3a5f', border: '#3b6ca8', color: '#93c5fd',
    category: 'Audio',
    description: 'Play an audio file or a dynamically generated recording from a session variable.',
    ports: 'next',
    summaryTemplate: '${audio_url}',
    configSchema: [
      {
        key: 'audio_source_type', label: 'Audio Source', fieldType: 'select',
        options: [
          { value: 'url',      label: 'Static — Media Library / URL' },
          { value: 'variable', label: 'Dynamic — Session Variable' },
        ],
        hint: 'Static: pick a file from the Media Library. Dynamic: use a file path stored in a session variable (e.g. from a Record node).',
      },
      {
        key: 'audio_url', label: 'Audio File URL', fieldType: 'audio_url',
        placeholder: '/media/welcome.wav',
        hint: 'Local media path starting with /media/. Used when Audio Source is Static.',
      },
      {
        key: 'audio_variable', label: 'Variable Name', fieldType: 'mono_text',
        placeholder: 'recorded_file_path',
        hint: 'Session variable that holds the audio file path at call time. Example: recorded_file_path (produced by a Record node). Used when Audio Source is Dynamic.',
      },
      { key: 'next', label: 'Next Node', fieldType: 'node_ref', required: true, hint: 'Node to proceed to after the audio finishes playing.' },
    ],
    luaHandler: `
local function exec_play(s, node)
  local f
  if node.audio_source_type == "variable" then
    -- Dynamic source: resolve the file path from a session variable.
    -- The variable is written by a Record node or set_variable node
    -- earlier in the flow (e.g. recorded_file_path).
    local var_name = node.audio_variable or "recorded_file_path"
    local var_val  = no_api_expand(s:getVariable(var_name) or "")
    f = var_val ~= "" and var_val or nil
    if not f then
      freeswitch.consoleLog("WARN", "[ivr_executor] play: variable '" .. var_name .. "' is empty — skipping audio\\n")
    end
  else
    -- Static source: path from the Media Library, resolved via resolve_audio().
    f = resolve_audio(node.audio_url)
  end
  if f then s:streamFile(f) end
  return node.next
end`,
    apiEndpoint: null,
  },

  {
    type: 'say',
    label: 'Say (TTS)',
    icon: '💬',
    bg: '#1e3a2f', border: '#2d6a4f', color: '#6ee7b7',
    category: 'Audio',
    description: 'Text-to-speech message',
    ports: 'next',
    summaryTemplate: '"${text}"',
    configSchema: [
      { key: 'text', label: 'Text to speak', fieldType: 'textarea', required: true, placeholder: 'Please press 1 for emergency…' },
      {
        key: 'fallback_text', label: 'Fallback text (when a variable is missing)', fieldType: 'textarea',
        placeholder: 'Welcome to Yasref IT Helpdesk.',
        hint: 'Spoken instead of the main text when a ${variable} it references has no usable value (empty, or a carrier token like "anonymous", "unknown", "private number", "caller id blocked"). Leave blank to always speak the main text.',
      },
      { key: 'language', label: 'Language', fieldType: 'select', options: ['en-US','en-AU','en-GB','es-ES','fr-FR','de-DE'].map(l => ({ value: l, label: l })) },
      { key: 'voice', label: 'Voice (optional)', fieldType: 'text', placeholder: 'Joanna' },
      {
        key: 'sentence_silence_ms', label: 'Pause between sentences (ms)', fieldType: 'number', min: 0, max: 5000,
        hint: 'Silence inserted between sentences/lines so multi-line text is not read as one run-on sentence. Leave blank to use the server default (PIPER_SENTENCE_SILENCE_MS).',
      },
      { key: 'next', label: 'Next Node', fieldType: 'node_ref', required: true, hint: 'Node to go to after speaking' },
    ],
    luaHandler: `
local function exec_say(s, node)
  -- Legacy path: unchanged behavior when no fallback_text is configured.
  if node.fallback_text == nil or node.fallback_text == "" then
    speak(s, interp(s, node.text), node.sentence_silence_ms)
    return node.next
  end
  -- New path: personalize with graceful fallback when a referenced variable
  -- (e.g. caller_id_name) has no usable value. Logs referenced var NAMES and a
  -- fallback-used flag only — never the resolved value (governance O-7).
  local text, used_fallback = render_with_fallback(s, node.text, node.fallback_text)
  freeswitch.consoleLog("INFO", "[ivr_executor] say: vars=" .. vars_referenced(node.text) .. " fallback_used=" .. tostring(used_fallback) .. "\\n")
  speak(s, text, node.sentence_silence_ms)
  return node.next
end`,
    apiEndpoint: null,
  },

  {
    type: 'gather',
    label: 'Gather DTMF',
    icon: '⌨',
    bg: '#3b2f1e', border: '#7c5c2a', color: '#fbbf24',
    category: 'Input',
    description: 'Collect DTMF digits',
    ports: 'branches',
    // Digit branch keys are author-defined (dynamic). These are RESERVED outcome
    // ports shown by name so the exhaustion route can be wired without leaving the
    // node. `digitBranches: true` tells the branch editor to KEEP the
    // "+ Add digit branch" affordance in addition to these reserved keys — unlike
    // rest_api, whose branchKeys are a fixed, complete set.
    branchKeys: ['max_attempts_exceeded'],
    digitBranches: true,
    summaryTemplate: 'Collect ${max_digits} digit(s) · ${timeout_seconds}s',
    portLabels: {
      // v2 user-facing labels — "_default" is surfaced as the Continue / valid-input
      // output; the raw "_default" key is never shown to the designer.
      timeout: 'No input', invalid: 'Invalid', _default: 'Continue', max_attempts_exceeded: 'Max attempts',
      // Shown as graph exits only when the matching retry is disabled.
      no_input: 'No input', invalid_length: 'Invalid length', invalid_option: 'Invalid option',
    },
    configSchema: [
      {
        key: 'variable_name', label: 'Variable Name', fieldType: 'mono_text',
        placeholder: 'gather_result',
        hint: 'Session variable that stores the collected digits. Access it later with ${gather_result}. Example: caller_pin, menu_choice, incident_number. A PIN checked by an "ENS PIN valid" condition is kept secret: only conditions can read it, ${name} of it is empty.',
      },
      {
        key: 'min_digits', label: 'Minimum Digits', fieldType: 'number', min: 1, max: 11,
        hint: 'Fewest digits accepted before the input is considered complete. The system re-prompts (up to 3 tries) until this minimum is met. Example: 4 for a 4-digit PIN.',
      },
      {
        key: 'max_digits', label: 'Maximum Digits', fieldType: 'number', min: 1, max: 11,
        hint: 'Collection stops automatically when this many digits are entered. For a single-key menu set both min and max to 1.',
      },
      {
        key: 'timeout_seconds', label: 'Timeout (seconds)', fieldType: 'number', min: 1, max: 60,
        hint: 'Seconds to wait for the first digit. If no digit is received within this time, the timeout branch is followed.',
      },
      {
        key: 'terminators', label: 'DTMF Terminator', fieldType: 'select',
        options: [
          { value: '',  label: 'None — stop at max digits or timeout' },
          { value: '#', label: '# (pound) — caller presses # to confirm' },
          { value: '*', label: '* (star)' },
        ],
        hint: 'Key the caller presses to finish early. "None" is best for fixed-length inputs (menus, PINs) — collection ends as soon as max digits are reached. "#" lets callers confirm a variable-length entry.',
      },
      {
        key: 'inter_digit_timeout', label: 'Inter-digit timeout (seconds)', fieldType: 'number', min: 0, max: 30,
        hint: 'Maximum seconds allowed between consecutive digits. Defaults to 2s. Set to 0 to use the engine\'s built-in default. Applies to the legacy audio-prompt path and the configurable-retry model; the legacy Text-to-Speech path uses a single overall timeout only.',
      },
      {
        key: 'prompt_source_type', label: 'Prompt Source', fieldType: 'select',
        options: [
          { value: 'tts',   label: 'Text to Speech' },
          { value: 'audio', label: 'Audio File' },
          { value: 'none',  label: 'None (silent)' },
        ],
        hint: 'Audio File: plays the selected media library file. Text to Speech: speaks the configured text. None: collect input without an initial prompt. The selected source is used exclusively — no silent fallback.',
      },
      {
        key: 'prompt_audio_url', label: 'Prompt Audio File', fieldType: 'audio_url',
        placeholder: '/media/menu.wav',
        hint: 'Played before digit collection starts.',
        showWhen: { field: 'prompt_source_type', value: 'audio' },
      },
      {
        key: 'prompt_text', label: 'Prompt Text', fieldType: 'text',
        placeholder: 'Please enter your PIN followed by pound.',
        hint: 'Spoken before digit collection starts.',
        showWhen: { field: 'prompt_source_type', value: 'tts' },
      },
      // ── Retry handling mode (explicit) ───────────────────────────────────
      {
        key: 'retry_mode', label: 'Retry handling', fieldType: 'select',
        options: [
          { value: 'internal', label: 'Internal — node owns the retry loop' },
          { value: 'external', label: 'External — one attempt; route timeout/invalid in the graph' },
        ],
        hint: 'Internal: the node retries inside itself (per the settings below) and exits to Max attempts exceeded when exhausted. External: exactly one collection attempt; wire the Timeout and Invalid graph outputs yourself. Leave blank on legacy nodes to preserve their existing behavior.',
      },
      // ── Configurable retry model (Internal mode) ─────────────────────────
      // Setting "Max attempts" activates the new failure-reason-aware retry
      // path. Leaving it blank preserves the exact legacy Gather behavior.
      {
        key: 'max_attempts', label: 'Max attempts (Internal retry)', fieldType: 'number', min: 1, max: 10,
        hint: 'Leave BLANK for legacy behavior (native 3-try retry). Set a value (e.g. 3) to enable the configurable retry model below, where each failure reason has its own retry toggle and its own prompt.',
      },
      {
        key: 'reprompt_pause_ms', label: 'Re-prompt pause (ms)', fieldType: 'number', min: 0, max: 5000,
        hint: 'Natural pause after a retry (invalid / no-input) prompt and before the menu replays, so re-prompts do not sound rushed. Default 700 ms; set 0 for no pause. Interruptible by a keypress. Configurable retry model only — legacy gather is unaffected.',
      },
      {
        key: 'allow_barge_in', label: 'Allow barge-in', fieldType: 'select',
        options: [{ value: 'yes', label: 'Yes (stop prompt on keypress)' }, { value: 'no', label: 'No (play prompt fully)' }],
        hint: 'When Yes (default), the first DTMF stops the prompt and is collected immediately (TTS and audio); remaining digits use the inter-digit timeout. When No, the prompt always plays in full before input. Configurable retry model only.',
      },
      {
        key: 'retry_on_no_input', label: 'Retry on no-input', fieldType: 'select',
        options: [ { value: 'yes', label: 'Yes (default)' }, { value: 'no', label: 'No — route to no_input branch' } ],
        hint: 'Only used when Max attempts is set. Whether an empty (no digits) attempt is retried. Set No to expose a no_input branch.',
      },
      {
        key: 'retry_on_invalid_length', label: 'Retry on invalid length', fieldType: 'select',
        options: [ { value: 'yes', label: 'Yes (default)' }, { value: 'no', label: 'No — route to invalid_length branch' } ],
        hint: 'Only used when Max attempts is set. Whether an entry shorter than Minimum Digits is retried. Set No to expose an invalid_length branch.',
      },
      {
        key: 'retry_on_invalid_option', label: 'Retry on invalid option', fieldType: 'select',
        options: [ { value: 'no', label: 'No (default) — route to invalid_option branch' }, { value: 'yes', label: 'Yes — re-prompt' } ],
        hint: 'Only used when Max attempts is set. A complete entry that matches no branch and no _default. Default is No — exposes an invalid_option branch (route immediately); set Yes to re-prompt instead.',
      },

      // ── Per-reason retry prompts (each TTS / Audio / None, language-neutral) ─
      {
        key: 'no_input_source_type', label: 'No-input prompt source', fieldType: 'select',
        options: [ { value: 'none', label: 'None' }, { value: 'tts', label: 'Text to Speech' }, { value: 'audio', label: 'Audio File' } ],
        hint: 'Prompt replayed before a no-input retry. None replays nothing.',
      },
      { key: 'no_input_text', label: 'No-input prompt text', fieldType: 'text', showWhen: { field: 'no_input_source_type', value: 'tts' } },
      { key: 'no_input_audio_url', label: 'No-input prompt audio', fieldType: 'audio_url', showWhen: { field: 'no_input_source_type', value: 'audio' } },
      {
        key: 'no_input_replay_menu', label: 'Replay menu on no-input retry', fieldType: 'select',
        options: [ { value: 'yes', label: 'Yes (default) — replay the menu prompt' }, { value: 'no', label: 'No — exception prompt only' } ],
        hint: 'After the no-input prompt, replay the original Menu prompt before collecting again. Reuses the same menu prompt above (no separate slot).',
      },
      {
        key: 'invalid_length_source_type', label: 'Invalid-length prompt source', fieldType: 'select',
        options: [ { value: 'none', label: 'None' }, { value: 'tts', label: 'Text to Speech' }, { value: 'audio', label: 'Audio File' } ],
        hint: 'Prompt replayed before an invalid-length retry.',
      },
      { key: 'invalid_length_text', label: 'Invalid-length prompt text', fieldType: 'text', showWhen: { field: 'invalid_length_source_type', value: 'tts' } },
      { key: 'invalid_length_audio_url', label: 'Invalid-length prompt audio', fieldType: 'audio_url', showWhen: { field: 'invalid_length_source_type', value: 'audio' } },
      {
        key: 'invalid_length_replay_menu', label: 'Replay menu on invalid-length retry', fieldType: 'select',
        options: [ { value: 'yes', label: 'Yes (default) — replay the menu prompt' }, { value: 'no', label: 'No — exception prompt only' } ],
        hint: 'After the invalid-length prompt, replay the original Menu prompt before collecting again. Reuses the same menu prompt above (no separate slot).',
      },
      {
        key: 'invalid_option_source_type', label: 'Invalid-option prompt source', fieldType: 'select',
        options: [ { value: 'none', label: 'None' }, { value: 'tts', label: 'Text to Speech' }, { value: 'audio', label: 'Audio File' } ],
        hint: 'Prompt replayed before an invalid-option retry (only when Retry on invalid option = Yes).',
      },
      { key: 'invalid_option_text', label: 'Invalid-option prompt text', fieldType: 'text', showWhen: { field: 'invalid_option_source_type', value: 'tts' } },
      { key: 'invalid_option_audio_url', label: 'Invalid-option prompt audio', fieldType: 'audio_url', showWhen: { field: 'invalid_option_source_type', value: 'audio' } },
      {
        key: 'invalid_option_replay_menu', label: 'Replay menu on invalid-option retry', fieldType: 'select',
        options: [ { value: 'yes', label: 'Yes (default) — replay the menu prompt' }, { value: 'no', label: 'No — exception prompt only' } ],
        hint: 'After the invalid-option prompt, replay the original Menu prompt before collecting again (only when Retry on invalid option = Yes). Reuses the same menu prompt above (no separate slot).',
      },
      {
        key: 'max_attempts_exceeded_source_type', label: 'Attempts-exhausted prompt source', fieldType: 'select',
        options: [ { value: 'none', label: 'None' }, { value: 'tts', label: 'Text to Speech' }, { value: 'audio', label: 'Audio File' } ],
        hint: 'Optional prompt played once when all attempts are exhausted, before routing to the max_attempts_exceeded branch.',
      },
      { key: 'max_attempts_exceeded_text', label: 'Attempts-exhausted prompt text', fieldType: 'text', showWhen: { field: 'max_attempts_exceeded_source_type', value: 'tts' } },
      { key: 'max_attempts_exceeded_audio_url', label: 'Attempts-exhausted prompt audio', fieldType: 'audio_url', showWhen: { field: 'max_attempts_exceeded_source_type', value: 'audio' } },

      {
        key: 'branches', label: 'Branches (digit / key → target node)', fieldType: 'branches_map',
        hint: 'Map digit sequences to target nodes. Use _default to catch any input not listed. Legacy keys: timeout (no input), invalid (fell through). Configurable-retry reserved keys: no_input, invalid_length, invalid_option, max_attempts_exceeded.',
        required: true,
      },
    ],
    luaHandler: `
-- Business reporting (optional). node.report_tags is added by the flow lookup ONLY for a
-- Menu with a "Report this choice as" category; it maps a key to
-- { k = <category key>, label, digit, category, menu }. Values are plain data decoded
-- from JSON, never Lua source. Called after a valid choice, before following the branch;
-- does nothing for nodes without report_tags. Never changes routing or throws.
local function report_choice(s, node, digits)
  -- SEC-ENS-GATHER-PIN: digits collected into a PIN variable are never copied into report variables.
  if SECRET_INPUT.is(node.variable_name or "gather_result") then return end
  local tags = node.report_tags
  if type(tags) ~= "table" or not digits then return end
  local t = tags[digits]
  if type(t) ~= "table" or type(t.k) ~= "string" or t.k == "" or type(t.label) ~= "string" or t.label == "" then return end
  if not (node.branches and node.branches[digits]) then return end
  pcall(function()
    set_var(s, "cx_tag_" .. t.k, t.label)
    set_var(s, "cx_digit_" .. t.k, tostring(t.digit or digits))
    set_var(s, "cx_tagname_" .. t.k, tostring(t.category or ""))
    set_var(s, "cx_tagmenu_" .. t.k, tostring(t.menu or ""))
  end)
end

local function exec_gather(s, node)
  local br = node.branches or {}

  -- ─────────────────────────────────────────────────────────────────────
  -- LEGACY PATH — executed verbatim when the designer has NOT opted into the
  -- configurable retry model (node.max_attempts is absent). Behavior, prompts,
  -- native 3-try retry, and routing are IDENTICAL to the pre-existing node.
  -- Do not reinterpret legacy flows.
  -- ─────────────────────────────────────────────────────────────────────
  -- Legacy applies ONLY to nodes with neither max_attempts nor an explicit
  -- retry_mode. New retry_mode nodes (internal/external) skip legacy entirely.
  if node.max_attempts == nil and node.retry_mode == nil then
    local min_d   = node.min_digits          or 1
    local max_d   = node.max_digits          or 1
    local timeout = (node.timeout_seconds    or 10) * 1000
    local idt     = (node.inter_digit_timeout or 2) * 1000
    local terms   = node.terminators or ""
    local digits  = ""
    local src     = node.prompt_source_type or "tts"

    if src == "audio" then
      local pf = resolve_audio(node.prompt_audio_url)
      if pf then
        digits = s:playAndGetDigits(min_d, max_d, 3, timeout, terms, pf, "", "[0-9#*]+", "", idt) or ""
      else
        freeswitch.consoleLog("ERR", "[ivr_executor] gather: prompt_source_type=audio but audio_url is missing/unresolvable (audio_url=" .. tostring(node.prompt_audio_url) .. ")\\n")
        -- Source configuration error — no cross-type fallback. Collect digits without prompt.
        digits = s:getDigits(max_d, terms, timeout) or ""
      end
    else
      -- TTS path: manual retry loop enforces min_d (getDigits has no min parameter).
      local tries = 3
      while tries > 0 and s:ready() do
        local pt = interp(s, node.prompt_text)
        if pt ~= "" then speak(s, pt) end
        local d = s:getDigits(max_d, terms, timeout) or ""
        if d == "" then break end
        if #d >= min_d then digits = d; break end
        tries = tries - 1
        if tries > 0 then speak(s, "Please enter at least " .. tostring(min_d) .. " digit" .. (min_d > 1 and "s" or "") .. ".") end
      end
    end

    set_var(s, node.variable_name or "gather_result", digits)

    -- Explicit timeout route: empty string means no input was received.
    -- Falls through to _default when no timeout branch is wired.
    if digits == "" then
      return br["timeout"] or br["_default"]
    end
    -- Input received: match exact branch, then _default (catch-all), then invalid.
    report_choice(s, node, digits)
    return br[digits] or br["_default"] or br["invalid"]
  end

  -- ─────────────────────────────────────────────────────────────────────
  -- NEW CONFIGURABLE PATH — designer set node.max_attempts. Failure reasons
  -- are distinguished (no_input / invalid_length / invalid_option / VALID);
  -- each reason has its own optional retry toggle and its own configured
  -- prompt source (tts / audio / none). ZERO user-facing text is hardcoded:
  -- every played prompt comes from node configuration via play_prompt().
  -- ─────────────────────────────────────────────────────────────────────
  local min_d   = node.min_digits       or 1
  local max_d   = node.max_digits       or 1
  local timeout = (node.timeout_seconds or 5) * 1000
  -- Inter-digit timeout: getDigits accepts an optional 4th arg (ms allowed
  -- between consecutive digits). Same field/default as the legacy audio path.
  local idt     = (node.inter_digit_timeout or 2) * 1000
  local terms   = node.terminators or ""
  local var     = node.variable_name or "gather_result"

  -- Barge-in: stop the prompt on the first DTMF and collect it. Default ON;
  -- accepts boolean true / string "yes". When OFF, the prompt plays fully first.
  local allow_barge = node.allow_barge_in
  if allow_barge == nil then allow_barge = true else allow_barge = (allow_barge == true or allow_barge == "yes") end

  -- collect(psrc,purl,ptext) → raw digits string. With barge on, the prompt is
  -- played by playAndGetDigits (first DTMF stops it, remaining digits collected
  -- with the inter-digit timeout, terminators respected) for BOTH audio and TTS
  -- (TTS rendered to a wav first). min is fixed at 1 and the regex is permissive
  -- so the RAW digits are returned — the caller's own #d<min_d check still
  -- classifies no_input / invalid_length / invalid_option exactly as before.
  -- Falls back to getDigits (no barge) when there is no playable prompt
  -- (source=none / TTS render unavailable) or when barge is off.
  local function collect(psrc, purl, ptext)
    psrc = psrc or "none"
    if allow_barge then
      local file
      if psrc == "audio" then
        file = resolve_audio(purl)
      elseif psrc == "tts" then
        local t = interp(s, ptext)
        if t and t ~= "" then file = speak_to_file(s, t) end
      end
      if file then
        local d = s:playAndGetDigits(1, max_d, 1, timeout, terms, file, "", "[0-9*#]+", "", idt) or ""
        if psrc == "tts" then os.remove(file) end
        return d
      end
      return s:getDigits(max_d, terms, timeout, idt) or ""
    end
    play_prompt(s, psrc, purl, ptext)
    return s:getDigits(max_d, terms, timeout, idt) or ""
  end

  -- ─────────────────────────────────────────────────────────────────────
  -- EXTERNAL mode — exactly ONE collection attempt; failure handling is the
  -- graph's responsibility. Valid input → success (digit branch, or _default
  -- for a completed multi-digit collection = Continue). No input → "timeout"
  -- branch. Invalid (short, or complete-but-unmapped) → "invalid" branch.
  -- No retry loop, no max_attempts_exceeded. _default keeps its success meaning.
  -- ─────────────────────────────────────────────────────────────────────
  if node.retry_mode == "external" then
    local d = collect(node.prompt_source_type, node.prompt_audio_url, node.prompt_text)
    set_var(s, var, d)
    if d == "" then
      freeswitch.consoleLog("INFO", "[ivr_executor] gather(external): var=" .. var .. " reason=no_input → timeout\\n")
      return br["timeout"]
    elseif #d < min_d then
      freeswitch.consoleLog("INFO", "[ivr_executor] gather(external): var=" .. var .. " reason=invalid_length → invalid\\n")
      return br["invalid"]
    end
    local target = br[d] or br["_default"]
    if target then
      report_choice(s, node, d)
      freeswitch.consoleLog("INFO", "[ivr_executor] gather(external): var=" .. var .. " reason=VALID\\n")
      return target
    end
    freeswitch.consoleLog("INFO", "[ivr_executor] gather(external): var=" .. var .. " reason=invalid_option → invalid\\n")
    return br["invalid"]
  end

  -- R5: normalize a value read from RAW JSONB to a whole number >= 1. This is
  -- DEFENSIVE handling for malformed graph JSON only (fractions floored, <1 and
  -- non-numeric coerced to 1) — it is NOT a product default. Zod/publish
  -- validation remains authoritative for normal published flows (int 1-10).
  -- The legacy gate above is on ABSENCE of max_attempts, so this runs only when
  -- max_attempts was explicitly provided.
  local max_att = math.floor(tonumber(node.max_attempts) or 1)
  if max_att < 1 then max_att = 1 end

  -- Retry policy — configuration-driven; nil-safe defaults because raw JSONB
  -- config is read at call time (Zod defaults are not persisted). Accepts a
  -- boolean true/false or the string "yes"/"no" from the designer.
  local retry_ni = node.retry_on_no_input
  if retry_ni == nil then retry_ni = true else retry_ni = (retry_ni == true or retry_ni == "yes") end
  local retry_il = node.retry_on_invalid_length
  if retry_il == nil then retry_il = true else retry_il = (retry_il == true or retry_il == "yes") end
  local retry_io = node.retry_on_invalid_option
  if retry_io == nil then retry_io = false else retry_io = (retry_io == true or retry_io == "yes") end

  -- Re-prompt pause (ms) — a natural gap so retries do not sound rushed.
  -- Nodes saved before this field existed default to 700 (?? 700). Played as an
  -- interruptible silence_stream so a keypress during the pause still barges.
  local pause_ms = tonumber(node.reprompt_pause_ms)
  if pause_ms == nil then pause_ms = 700 end
  if pause_ms < 0 then pause_ms = 0 end
  local function reprompt_pause()
    if pause_ms > 0 and s:ready() then
      s:execute("playback", "silence_stream://" .. math.floor(pause_ms))
    end
  end

  local retry_src, retry_url, retry_text, retry_replay
  local attempt = 0

  while attempt < max_att and s:ready() do
    attempt = attempt + 1

    -- Attempt 1 plays the initial MENU prompt. Later attempts play the
    -- reason-specific EXCEPTION prompt (chosen at the end of the previous attempt)
    -- and then — when that reason's replay_menu is enabled (default ON) — REPLAY
    -- the same single menu prompt (node.prompt_*) before collecting again. Menu
    -- prompt and exception prompt are distinct concepts; the menu is defined once
    -- and reused (no second menu-prompt slot).
    -- Collection point. The MENU prompt is played by collect() so the first
    -- DTMF barges in (prompt + collect unified). On retries the EXCEPTION prompt
    -- is played first (interruptible; a digit pressed during it carries into the
    -- following collect), then the pause, then the menu replay / collection.
    local d
    if attempt == 1 then
      d = collect(node.prompt_source_type, node.prompt_audio_url, node.prompt_text)
    else
      -- Start of a retry iteration: flush stale/early DTMF BEFORE the exception
      -- prompt so leftover keypresses can't trigger an instant repeat-invalid.
      -- (Not flushed after — digits pressed during the menu are kept for barge.)
      s:flushDigits()
      play_prompt(s, retry_src, retry_url, retry_text)   -- exception prompt
      reprompt_pause()                                    -- breath before the menu
      if retry_replay then
        d = collect(node.prompt_source_type, node.prompt_audio_url, node.prompt_text)
      else
        d = collect("none", nil, nil)                     -- no menu replay; collect only
      end
    end
    set_var(s, var, d)

    local reason
    if d == "" then
      reason = "no_input"
    elseif #d < min_d then
      reason = "invalid_length"
    else
      -- Complete, well-formed entry: VALID if it maps to a branch/_default.
      local target = br[d] or br["_default"]
      if target then
        report_choice(s, node, d)
        freeswitch.consoleLog("INFO", "[ivr_executor] gather: var=" .. var .. " attempt=" .. attempt .. "/" .. max_att .. " reason=VALID\\n")
        return target
      end
      reason = "invalid_option"
    end

    freeswitch.consoleLog("INFO", "[ivr_executor] gather: var=" .. var .. " attempt=" .. attempt .. "/" .. max_att .. " reason=" .. reason .. "\\n")

    local do_retry
    if reason == "no_input" then do_retry = retry_ni
    elseif reason == "invalid_length" then do_retry = retry_il
    else do_retry = retry_io end

    if not do_retry then
      -- Route immediately on this reason (reserved key, then legacy fallbacks).
      return br[reason] or br["_default"] or br["timeout"] or br["invalid"]
    end

    -- Prepare the reason-specific EXCEPTION prompt for the NEXT attempt, plus
    -- whether to replay the menu after it. replay_menu defaults ON (nil → true);
    -- accepts boolean true / string "yes". Set false / "no" for exception-only.
    retry_src  = node[reason .. "_source_type"]
    retry_url  = node[reason .. "_audio_url"]
    retry_text = node[reason .. "_text"]
    local rm   = node[reason .. "_replay_menu"]
    retry_replay = (rm == nil or rm == true or rm == "yes")
  end

  -- Attempts exhausted — brief pause, then optional terminal prompt + branch.
  reprompt_pause()
  play_prompt(s, node.max_attempts_exceeded_source_type,
                 node.max_attempts_exceeded_audio_url,
                 node.max_attempts_exceeded_text)
  freeswitch.consoleLog("INFO", "[ivr_executor] gather: attempts exhausted (" .. max_att .. ") var=" .. var .. "\\n")
  return br["max_attempts_exceeded"] or br["timeout"] or br["_default"]
end`,
    apiEndpoint: null,
  },

  {
    type: 'condition',
    label: 'Condition',
    icon: '⑂',
    bg: '#2a2a1e', border: '#6a6a2a', color: '#fde68a',
    category: 'Input',
    description: 'Branch on variable value',
    ports: 'true_false',
    summaryTemplate: '${variable} ${operator} ${expected_value}',
    summaryResolve: { operator: 'operator' },
    portLabels: { true: 'If true', false: 'If false' },
    configSchema: [
      { key: 'variable', label: 'Variable to check', fieldType: 'mono_text', required: true, placeholder: 'gather_result', hint: 'Session variable name (e.g. gather_result)' },
      {
        key: 'operator', label: 'Operator', fieldType: 'select', required: true,
        options: [
          { value: '==',          label: '== equals (string)' },
          { value: '!=',          label: '!= not equals (string)' },
          { value: 'contains',    label: 'contains (substring)' },
          { value: 'starts_with', label: 'starts with' },
          { value: 'ends_with',   label: 'ends with' },
          { value: 'exists',      label: 'exists (variable is set and non-empty)' },
          { value: 'not_exists',  label: 'does not exist (variable is empty or unset)' },
          { value: 'gt',          label: '> greater than (numeric)' },
          { value: 'gte',         label: '>= greater than or equal (numeric)' },
          { value: 'lt',          label: '< less than (numeric)' },
          { value: 'lte',         label: '<= less than or equal (numeric)' },
          { value: 'ens_pin_valid',      label: 'ENS PIN valid (lookup + validate)' },
          { value: 'ens_callback_valid', label: 'ENS callback valid (recording replay)' },
          { value: 'time_of_day',        label: 'Time of day (HHMM range)' },
          { value: 'day_of_week',        label: 'Day of week (0=Sun…6=Sat)' },
        ],
        hint: 'String operators compare as text. Numeric operators (gt/gte/lt/lte) parse both sides as numbers. "exists" and "not_exists" ignore the Expected Value field.',
      },
      {
        key: 'expected_value', label: 'Expected value', fieldType: 'mono_text', required: true,
        placeholder: 'expected value',
        hint: 'Static value or ${var_name} interpolation. Not used by exists/not_exists. For time_of_day: "HHMM-HHMM" (e.g. 0900-1700). For day_of_week: comma-separated numbers (e.g. 1,2,3,4,5 for Mon–Fri).',
        conditionalOn: {
          field: 'operator', value: 'ens_pin_valid',
          label: 'ENS access number',
          hint: 'The ENS emergency number to look up PIN against. Use ${var} to read from session.',
          placeholder: '${destination_number}',
          infoBox: 'On PIN match: auto-stores ens_configuration_id and ens_blast_clid as session variables for downstream ENS node.',
        },
      },
      { key: 'true_node', label: 'True → Node', fieldType: 'node_ref', required: true, hint: 'Route here when condition is met' },
      { key: 'false_node', label: 'False → Node', fieldType: 'node_ref', required: true, hint: 'Route here when condition fails' },
    ],
    luaHandler: `
local function exec_condition(s, node)
  local op  = node.operator or "=="
  local val = SECRET_INPUT.read(s, node.variable or "")
  local exp = interp(s, node.expected_value) or ""
  local ok  = false

  if     op == "==" then
    ok = (val == exp)
  elseif op == "!=" then
    ok = (val ~= exp)
  elseif op == "contains" then
    ok = (val:find(exp, 1, true) ~= nil)
  elseif op == "starts_with" then
    ok = (val:sub(1, #exp) == exp)
  elseif op == "ends_with" then
    ok = #val >= #exp and val:sub(-#exp) == exp
  elseif op == "exists" then
    -- true when the variable is set to a non-empty string
    ok = (val ~= "")
  elseif op == "not_exists" then
    ok = (val == "")
  elseif op == "gt" then
    local n, e = tonumber(val), tonumber(exp)
    ok = (n ~= nil and e ~= nil and n > e)
  elseif op == "gte" then
    local n, e = tonumber(val), tonumber(exp)
    ok = (n ~= nil and e ~= nil and n >= e)
  elseif op == "lt" then
    local n, e = tonumber(val), tonumber(exp)
    ok = (n ~= nil and e ~= nil and n < e)
  elseif op == "lte" then
    local n, e = tonumber(val), tonumber(exp)
    ok = (n ~= nil and e ~= nil and n <= e)
  elseif op == "ens_pin_valid" then
    -- PIN check goes through /ens/verify-pin ONLY — it is the single
    -- source of truth for pin_required + correctness (handles "no PIN
    -- configured -> always authorized" internally). /ens/lookup never
    -- reads a pin query param at all; the raw PIN is never echoed back
    -- by lookup, matching the documented contract in CLAUDE.md.
    -- W0 PR-A: the backend counts wrong PINs across calls (lockout); the body
    -- with the PIN never goes on the curl command line. A verified PIN is kept
    -- in Lua memory (SVC.pins) for the ens node that starts this service.
    local dest = exp ~= "" and exp or s:getVariable("destination_number") or ""
    local verify = SVC.post_secret("/ens/verify-pin", {
      trigger_number = dest, pin = val, caller_number = s:getVariable("caller_id_number") or "",
    })
    if verify and verify.authorized then
      local lookup = get("/ens/lookup?number=" .. url_encode(dest) .. "&ivr_number=" .. url_encode(CALL_NUMBER))
      if lookup and lookup.success and lookup.data then
        s:setVariable("ens_configuration_id", tostring(lookup.data.configuration_id))
        s:setVariable("ens_blast_clid",       lookup.data.blast_clid or "")
        if val ~= "" then SVC.pins[tostring(lookup.data.configuration_id)] = val end
      end
      ok = true
    end
  elseif op == "time_of_day" then
    -- expected_value format: "HHMM-HHMM" e.g. "0900-1700"
    local now_hhmm = tonumber(os.date("%H%M")) or 0
    local s_part, e_part = exp:match("^(%d%d%d%d)-(%d%d%d%d)$")
    if s_part and e_part then
      local start_n = tonumber(s_part) or 0
      local end_n   = tonumber(e_part) or 2359
      if start_n <= end_n then
        ok = (now_hhmm >= start_n and now_hhmm < end_n)
      else
        -- overnight range e.g. 2200-0600
        ok = (now_hhmm >= start_n or now_hhmm < end_n)
      end
    end
  elseif op == "day_of_week" then
    -- expected_value: comma-separated day numbers 0=Sun … 6=Sat
    local today = tonumber(os.date("%w")) or -1
    for d in exp:gmatch("%d+") do
      if tonumber(d) == today then ok = true; break end
    end
  elseif op == "ens_callback_valid" then
    -- expected_value carries the reply_clid the caller dialed in on —
    -- matches GET /ens/callbacks/authorize?reply_clid=&caller= exactly.
    local reply_clid = exp ~= "" and exp or ""
    local caller = s:getVariable("caller_id_number") or ""
    local d = get("/ens/callbacks/authorize?reply_clid=" .. url_encode(reply_clid) .. "&caller=" .. url_encode(caller))
    if d and d.authorized then
      s:setVariable("ens_notification_uuid", d.notification_uuid or "")
      s:setVariable("ens_recording_file",    d.recording_file or "")
      s:setVariable("ens_delivery_id",       tostring(d.delivery_id or ""))
      ok = true
    end
  end

  return ok and node.true_node or node.false_node
end`,
    apiEndpoint: null,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Check opening hours (M4c). Routes by a contact-center (fs-cc) business-hours
  // schedule. At call time it reads the per-schedule hours file fs-cc writes
  // (<hours dir>/schedules/<id>.hrs) through fs-cc's own Lua helper cc_hours.lua,
  // loaded once per call as a library — no network call during the call, works
  // when either backend is down. Branch keys are stable persisted ids.
  // Routing: holiday unset → closed; cant_check unset → open (fail open).
  // ═══════════════════════════════════════════════════════════════════════════
  {
    type: 'business_hours',
    label: 'Check opening hours',
    icon: '🕘',
    bg: '#1e2a3b', border: '#3a5a8a', color: '#bfdbfe',
    category: 'Logic',
    description: 'Route by the opening hours and holidays of a contact-center schedule',
    footnote: 'Holiday not connected: holiday callers take the Closed exit. Can\'t check not connected: the Open exit is used when the hours cannot be read.',
    ports: 'branches',
    // Fixed, complete outcome set — exec_business_hours routes on exactly these keys.
    branchKeys: ['open', 'closed', 'holiday', 'cant_check'],
    portLabels: { open: 'Open', closed: 'Closed', holiday: 'Holiday', cant_check: "Can't check" },
    configSchema: [
      { key: 'schedule_id', label: 'Opening hours', fieldType: 'schedule_ref', required: true,
        hint: 'A schedule from the contact center Business hours page. Its time zone and holidays are used.' },
      { key: 'branches', label: 'Exits', fieldType: 'branches_map',
        hint: 'Open, Closed, Holiday and Can\'t check. Holiday is optional (uses Closed). Can\'t check is used when the hours cannot be read; if it is not connected, Open is used.' },
    ],
    luaHandler: `
-- business_hours: fs-cc's cc_hours.lua is loaded once per call (mod_lua gives each
-- call a fresh Lua state). nil = not tried yet, true = loaded, false = unavailable.
local _bh_lib = nil
local function bh_global(name)
  local v = _api:execute("global_getvar", name) or ""
  if v == "_undef_" then v = "" end
  return v
end
local function bh_load_lib()
  if _bh_lib ~= nil then return _bh_lib end
  _bh_lib = false
  local dir = bh_global("script_dir")
  if dir == "" then return false end
  CC_HOURS_AS_LIBRARY = true   -- cc_hours.lua must not run its queue main()
  local ok = pcall(dofile, dir .. "/cc_hours.lua")
  if ok and type(cc_hours_decide) == "function" and type(cc_hours_dirs) == "function" then
    _bh_lib = true
  end
  return _bh_lib
end
-- Returns state ("open"|"closed"|"holiday"|"cant_check"), reason, schedule id text.
local function bh_check(node)
  local id = tonumber(node.schedule_id or "")
  if id == nil or id < 1 or id > 2147483647 or id ~= math.floor(id) then
    return "cant_check", "bad_schedule_id", "?"
  end
  local sid = string.format("%d", id)   -- digits only: safe in a file path
  if not bh_load_lib() then return "cant_check", "no_library", sid end
  local name = "/schedules/" .. sid .. ".hrs"
  local text = nil
  for _, d in ipairs(cc_hours_dirs(bh_global("cc_hours_dir"), bh_global("storage_dir"))) do
    local f = io.open(d .. name, "rb")
    if f then text = f:read(262144); f:close(); break end
  end
  if text == nil then return "cant_check", "no_file", sid end
  local r = cc_hours_decide(text, os.time())
  local st = r and r.decision
  if st == "open" or st == "closed" or st == "holiday" then return st, tostring(r.reason), sid end
  return "cant_check", tostring(r and r.reason or "failopen"), sid
end
local function exec_business_hours(s, node)
  local br = node.branches or {}
  local ok, state, reason, sid = pcall(bh_check, node)
  if not ok then
    reason = "error " .. (tostring(state):gsub("[\\r\\n]", " "))
    state, sid = "cant_check", "?"
  end
  local key, target = state, br[state]
  if state == "holiday" and not target then key, target = "closed", br["closed"] end
  if state == "cant_check" and not target then key, target = "open", br["open"] end
  -- One line per check; never the caller's number.
  freeswitch.consoleLog("INFO", "[ivr_executor] business_hours schedule=" .. tostring(sid)
    .. " result=" .. state .. " reason=" .. tostring(reason) .. " exit=" .. key .. "\\n")
  return target
end`,
    apiEndpoint: null,
  },

  {
    type: 'goto',
    label: 'Go To Node',
    icon: '↩',
    bg: '#2a1e3b', border: '#5b3a8a', color: '#c4b5fd',
    category: 'Flow',
    description: 'Jump to another node',
    ports: 'goto_target',
    summaryTemplate: '→ ${target_node_id}',
    summaryResolve: { target_node_id: 'node' },
    portLabels: { goto: 'Goes to' },
    configSchema: [
      { key: 'target_node_id', label: 'Jump to Node', fieldType: 'node_ref', required: true, hint: 'The node this Go To routes to' },
    ],
    // "goto" is a reserved word since Lua 5.2 and cannot be used as a bare
    // table-constructor key — the generator wraps this with ["goto"] when
    // building the dispatch table (see luaGenerator.js), not here.
    luaHandler: `
local function exec_goto(s, node)  return node.target_node_id end`,
    apiEndpoint: null,
  },

  {
    type: 'ens',
    label: 'Trigger ENS',
    icon: '📢',
    bg: '#1e2f3b', border: '#2a6080', color: '#7dd3fc',
    category: 'Emergency',
    description: 'Trigger ENS blast',
    ports: 'next_optional',
    summaryTemplate: 'ENS: ${ens_configuration_id}',
    summaryResolve: { ens_configuration_id: 'ens_config' },
    configSchema: [
      { key: 'ens_configuration_id', label: 'ENS Configuration', fieldType: 'ens_config_ref', hint: 'Leave blank if using ens_config_var' },
      { key: 'ens_config_var', label: 'ENS Config Variable', fieldType: 'mono_text', placeholder: 'ens_configuration_id', hint: 'Session var holding config ID (set by condition ens_pin_valid)' },
      { key: 'recording_file_var', label: 'Recording File Variable', fieldType: 'mono_text', placeholder: 'recorded_file_path', hint: 'Session var holding recorded file path (from record_message node)' },
      { key: 'next', label: 'Next Node (optional — after blast)', fieldType: 'node_ref', hint: 'Where to go after ENS fires' },
    ],
    luaHandler: `
local function exec_ens(s, node)
  local cfg_id = node.ens_configuration_id
  if not cfg_id or cfg_id == 0 then
    cfg_id = tonumber(s:getVariable(node.ens_config_var or "ens_configuration_id") or "")
  end
  if not cfg_id then
    freeswitch.consoleLog("ERR", "[ivr_executor] ens node: could not resolve configuration_id — skipping\\n")
    return node.next
  end

  local caller_number = s:getVariable("caller_id_number") or ""

  -- Default recording_file_var to "recorded_file_path" so a preceding
  -- record_message node's output is forwarded without explicit config.
  local rfvar = (node.recording_file_var and node.recording_file_var ~= "") and node.recording_file_var or "recorded_file_path"
  local recording_file = s:getVariable(rfvar) or ""
  if recording_file == "" then recording_file = nil end

  -- ivr_number lets the backend refuse a configuration of another tenant: the ID can
  -- come from a session variable, which the publish-time tenant check never sees.
  -- W0 PR-A: a service with a PIN answers pin_required; SVC.start then asks for
  -- the PIN (unless an ens_pin_valid condition already verified it) and retries.
  local d = SVC.start(s, "/ens/campaign/start-by-config", {
    configuration_id = cfg_id,
    recording_file   = recording_file,
    caller_number    = caller_number ~= "" and caller_number or nil,
    ivr_number       = CALL_NUMBER,
  }, "/ens/verify-pin", {
    configuration_id = cfg_id, ivr_number = CALL_NUMBER, caller_number = caller_number,
  }, SVC.pins[tostring(cfg_id)])

  if d and d.success and d.campaign_id then
    s:setVariable("ens_notification_uuid", tostring(d.campaign_id))
    freeswitch.consoleLog("INFO",
      "[ivr_executor] ens node: campaign started id=" .. tostring(d.campaign_id) ..
      " destinations=" .. tostring(d.total_destinations or 0) .. "\\n")
  else
    freeswitch.consoleLog("ERR",
      "[ivr_executor] ens node: blast failed — " .. tostring(d and d.error or "no response") .. "\\n")
    if d and d.reason then
      SVC.say_refusal(s, d.reason)
      s:hangup("CALL_REJECTED")
      return nil
    end
  end

  return node.next
end`,
    apiEndpoint: { method: 'POST', path: '/api/v1/internal/ens/campaign/start-by-config' },
  },

  {
    type: 'ers',
    label: 'Trigger ERS',
    icon: '🚨',
    bg: '#3b1e1e', border: '#8a2a2a', color: '#fca5a5',
    category: 'Emergency',
    description: 'Start ERS conference',
    ports: 'none',
    summaryTemplate: 'ERS: ${ers_configuration_id}',
    summaryResolve: { ers_configuration_id: 'ers_config' },
    configSchema: [
      { key: 'ers_configuration_id', label: 'ERS Configuration', fieldType: 'ers_config_ref', required: true, hint: 'Pick from your ERS configurations — the internal ID is stored automatically' },
      { key: 'group_type', label: 'Responder Tier', fieldType: 'select', options: [{ value: 'primary', label: 'Primary' }, { value: 'secondary', label: 'Secondary' }] },
    ],
    luaHandler: `
local function exec_ers(s, node)
  local cfg_id = node.ers_configuration_id
  if not cfg_id or cfg_id == 0 then
    cfg_id = tonumber(s:getVariable(node.ers_config_var or "ers_configuration_id") or "")
  end
  if not cfg_id then
    freeswitch.consoleLog("ERR", "[ivr_executor] ers node: could not resolve configuration_id — hanging up\\n")
    return nil
  end

  -- The API never echoes conference_room back — it is generated here and
  -- reused directly to bridge, matching the constraint the internal API
  -- enforces on the value it is given: ^[a-z0-9_]{1,64}$
  local room = "ers_" .. tostring(cfg_id) .. "_" .. tostring(os.time())

  local d = post("/ers/incidents", {
    configuration_id = cfg_id,
    caller_number    = s:getVariable("caller_id_number") or "",
    conference_room  = room,
    group_type       = node.group_type or "primary",
  })

  if d and d.incident_uuid then
    s:setVariable("ers_incident_uuid", d.incident_uuid)
    s:execute("conference", room .. "@default")
    -- s:execute("conference", ...) blocks until THIS leg leaves the
    -- room. Reuse the already-built /ers/incidents/:uuid/complete
    -- endpoint (handles ers_queues promotion too — do not rebuild that
    -- here) so the incident row stops showing as permanently ACTIVE.
    -- NOTE: this marks "this leg left," not "the room is empty" — a
    -- room with other members still bridged stays live in FreeSWITCH
    -- regardless of this incident row's status; live occupancy must
    -- always be checked via ESL conference member count, never this
    -- status field alone.
    post("/ers/incidents/" .. d.incident_uuid .. "/complete", {
      recording_file = s:getVariable("recorded_file_path") or nil,
    })
  else
    freeswitch.consoleLog("ERR", "[ivr_executor] ers node: incident creation failed — " .. tostring(d and d.error or "no response") .. "\\n")
  end
  return nil
end`,
    apiEndpoint: { method: 'POST', path: '/api/v1/internal/ers/incidents' },
  },

  {
    type: 'hangup',
    label: 'Hangup',
    icon: '✕',
    bg: '#1e2a1e', border: '#2a4a2a', color: '#86efac',
    category: 'Flow',
    description: 'End the call',
    ports: 'none',
    configSchema: [
      {
        key: 'goodbye_source_type', label: 'Goodbye Source', fieldType: 'select',
        options: [
          { value: 'none',  label: 'None — hang up silently' },
          { value: 'audio', label: 'Audio File' },
          { value: 'tts',   label: 'Text to Speech' },
        ],
        hint: 'What to play before hanging up. None: silent hangup. Audio File or TTS: play/speak the configured content.',
      },
      { key: 'play_audio_url', label: 'Goodbye Audio File', fieldType: 'audio_url', placeholder: '/media/goodbye.wav', showWhen: { field: 'goodbye_source_type', value: 'audio' } },
      { key: 'goodbye_text', label: 'Goodbye Text', fieldType: 'textarea', placeholder: 'Thank you for calling. Goodbye.', showWhen: { field: 'goodbye_source_type', value: 'tts' } },
    ],
    luaHandler: `
local function exec_hangup(s, node)
  local src = node.goodbye_source_type or "none"
  if src == "audio" then
    local f = resolve_audio(node.play_audio_url)
    if f then
      s:streamFile(f)
    else
      freeswitch.consoleLog("ERR", "[ivr_executor] hangup: goodbye_source_type=audio but audio_url is missing/unresolvable (audio_url=" .. tostring(node.play_audio_url) .. ")\\n")
    end
  elseif src == "tts" then
    local msg = node.goodbye_text or ""
    if msg ~= "" then speak(s, msg)
    else freeswitch.consoleLog("WARN", "[ivr_executor] hangup: goodbye_source_type=tts but goodbye_text is empty\\n") end
  end
  s:hangup()
  return nil
end`,
    apiEndpoint: null,
  },

  {
    type: 'record_message',
    label: 'Record',
    icon: '⏺',
    bg: '#2a1e2a', border: '#6a2a6a', color: '#e9d5ff',
    category: 'Recording',
    description: 'Record caller audio. Stops on silence or # key. Stores the file path in a session variable for downstream ENS or playback nodes.',
    ports: 'next',
    summaryTemplate: '→ ${variable_name} · max ${max_seconds}s',
    configSchema: [
      { key: 'variable_name', label: 'Variable name', fieldType: 'mono_text', required: true, placeholder: 'recorded_file_path', hint: 'Session variable that stores the recorded file path — read by downstream ENS node' },
      {
        key: 'prompt_source_type', label: 'Prompt Source', fieldType: 'select',
        options: [
          { value: 'tts',   label: 'Text to Speech' },
          { value: 'audio', label: 'Audio File' },
        ],
        hint: 'Audio File: plays the selected media library file. Text to Speech: speaks the configured text. Selected source is used exclusively — no silent fallback.',
      },
      { key: 'prompt_audio_url', label: 'Prompt audio file', fieldType: 'audio_url', placeholder: '/media/record_after_tone.wav', hint: 'Played before recording starts.', showWhen: { field: 'prompt_source_type', value: 'audio' } },
      { key: 'prompt_text', label: 'Prompt text', fieldType: 'textarea', placeholder: 'Please record your message after the tone. Press pound when done.', showWhen: { field: 'prompt_source_type', value: 'tts' } },
      {
        key: 'max_seconds', label: 'Maximum Duration (seconds)', fieldType: 'number', min: 1, max: 300,
        hint: 'Recording stops automatically after this many seconds even if the caller has not pressed the stop key.',
      },
      {
        key: 'dtmf_stop_key', label: 'DTMF Stop Key', fieldType: 'select',
        options: [
          { value: '#', label: '# (pound) — recommended' },
          { value: '*', label: '* (star)' },
          { value: '',  label: 'None — duration / silence only' },
        ],
        hint: 'Key the caller presses to immediately stop the recording. Recommended: # (pound). The maximum duration is always enforced regardless of this setting.',
      },
      {
        key: 'silence_threshold', label: 'Silence threshold (ms)', fieldType: 'number', min: 10, max: 2000,
        hint: 'Energy level below which audio is considered silence. Default 500 works for most telephony. Raise for noisy environments.',
      },
      {
        key: 'silence_hits', label: 'Silence hits', fieldType: 'number', min: 1, max: 500,
        hint: 'Consecutive silent frames (20 ms each) required before auto-stop. Default 20 ≈ 400 ms of silence after speech ends. Raise for callers with slow delivery; lower for quick turnaround.',
      },
      { key: 'next', label: 'Next Node', fieldType: 'node_ref', required: true, hint: 'Node to proceed to after a successful recording. Variable Output below is available to this node and all downstream nodes.' },
    ],
    luaHandler: `
local function exec_record_message(s, node)
  freeswitch.consoleLog("INFO", "[ivr_executor] record_message: started\\n")

  -- Resolve recordings directory from FreeSWITCH runtime (never hardcode paths)
  -- recordings_dir is always set by FreeSWITCH's built-in default_vars.conf.xml
  local rec_base = _api:execute("global_getvar", "recordings_dir")
  if not rec_base or rec_base == "" then
    rec_base = "/var/lib/freeswitch/recordings"
  end
  local rec_dir = rec_base .. "/ivr"
  freeswitch.consoleLog("DEBUG", "[ivr_executor] record_message: rec_dir=" .. rec_dir .. "\\n")

  -- Auto-create IVR recording directory (deploymentEngine creates at deploy time;
  -- this handles fresh installs or directory removal without redeployment)
  os.execute("mkdir -p '" .. rec_dir .. "'")

  -- Unique filename: ivr_<call-uuid>_<unix-timestamp>.wav (no collisions)
  local call_uuid = s:getVariable("uuid") or "unknown"
  local fpath = rec_dir .. "/ivr_" .. call_uuid .. "_" .. os.time() .. ".wav"
  freeswitch.consoleLog("INFO", "[ivr_executor] record_message: path=" .. fpath .. "\\n")

  -- Play prompt before recording — selected source is used exclusively, no cross-type fallback.
  local src = node.prompt_source_type or "tts"
  if src == "audio" then
    local pf = resolve_audio(node.prompt_audio_url)
    if pf and pf ~= "" then
      freeswitch.consoleLog("INFO", "[ivr_executor] record_message: playing prompt file\\n")
      s:streamFile(pf)
    else
      freeswitch.consoleLog("ERR", "[ivr_executor] record_message: prompt_source_type=audio but audio_url is missing/unresolvable (audio_url=" .. tostring(node.prompt_audio_url) .. ")\\n")
    end
  elseif node.prompt_text and node.prompt_text ~= "" then
    freeswitch.consoleLog("INFO", "[ivr_executor] record_message: speaking prompt (TTS)\\n")
    speak(s, interp(s, node.prompt_text))
  end

  -- Abort if caller disconnected during prompt playback
  if not s:ready() then
    freeswitch.consoleLog("WARN", "[ivr_executor] record_message: caller disconnected before recording\\n")
    return nil
  end

  -- Play beep — always, gives caller a clear start signal
  s:execute("playback", "tone_stream://%(500,0,640)")
  s:sleep(100)

  -- Record audio — stops when caller presses the stop key, silence is detected,
  -- or max_sec is reached. dtmf_stop_key defaults to "#"; empty string = no DTMF stop.
  -- Empty string is truthy in Lua, so we must compare to nil to detect "not set".
  local max_sec  = node.max_seconds       or 60
  local sil_thr  = node.silence_threshold or 500
  -- silence_hits: consecutive 20 ms frames that must be silent before auto-stop.
  -- Default 20 ≈ 400 ms of silence after speech ends (old default of 3 = 60 ms was too short).
  local sil_hits = node.silence_hits      or 20
  local stop_key = (node.dtmf_stop_key ~= nil) and node.dtmf_stop_key or "#"

  -- The record app's input callback (on_dtmf in mod_dptools.c) reads the channel
  -- variable "playback_terminators" to decide which DTMF digits stop recording.
  -- The record function only parses 4 args (path, max_sec, sil_thr, sil_hits) —
  -- a 5th positional terminator arg is silently ignored on this FreeSWITCH build.
  -- After recording, "playback_terminator_used" is set to the digit that stopped it.
  local dtmf_stopped = false
  if stop_key ~= "" then
    s:execute("set", "playback_terminators=" .. stop_key)
  else
    s:execute("set", "playback_terminators=none")
  end

  freeswitch.consoleLog("INFO",
    "[ivr_executor] record_message: recording max_sec=" .. max_sec ..
    " sil_thr=" .. sil_thr .. " sil_hits=" .. sil_hits ..
    " stop_key='" .. stop_key .. "'\\n")

  s:execute("record", fpath .. " " .. max_sec .. " " .. sil_thr .. " " .. sil_hits)

  -- Check which digit stopped the recording (empty if silence/max_sec).
  local term_used = s:getVariable("playback_terminator_used") or ""
  if stop_key ~= "" and term_used ~= "" then
    dtmf_stopped = true
  end
  -- Restore to safe default so subsequent playback is not accidentally terminated.
  s:execute("set", "playback_terminators=none")

  if dtmf_stopped then
    freeswitch.consoleLog("INFO",
      "[ivr_executor] record_message: stopped by DTMF '" .. term_used .. "' (playback_terminators)\\n")
  else
    freeswitch.consoleLog("INFO",
      "[ivr_executor] record_message: stopped by silence or max duration\\n")
  end
  s:sleep(200)

  -- Handle caller hangup during recording
  if not s:ready() then
    freeswitch.consoleLog("WARN", "[ivr_executor] record_message: caller disconnected during recording\\n")
    return nil
  end

  -- Verify recording has meaningful audio content (guards against silence-only captures)
  local rec_size = 0
  local fh = io.open(fpath, "rb")
  if fh then
    rec_size = fh:seek("end") or 0
    fh:close()
  end
  freeswitch.consoleLog("INFO",
    "[ivr_executor] record_message: file=" .. fpath .. " bytes=" .. rec_size .. "\\n")

  if rec_size < 2000 then
    freeswitch.consoleLog("ERR",
      "[ivr_executor] record_message: recording too short or empty (bytes=" .. rec_size ..
      ") — not proceeding to next node\\n")
    speak(s, "We could not capture your recording. Please try again.")
    return nil
  end

  -- Store file path in session variable — downstream ENS node reads this
  local var_name = node.variable_name or "recorded_file_path"
  set_var(s, var_name, fpath)
  freeswitch.consoleLog("INFO",
    "[ivr_executor] record_message: stored " .. var_name .. "=" .. fpath .. "\\n")

  -- Register the recording with the backend immediately so tenant_id is
  -- derived from emergency_numbers (not inferred later at boot-scan time
  -- where the only fallback is the first tenant in the DB).
  local reg_number = s:getVariable("destination_number") or ""
  if reg_number ~= "" then
    post("/ivr/recording/register", { recording_path = fpath, number = reg_number })
    freeswitch.consoleLog("INFO",
      "[ivr_executor] record_message: registration sent for number=" .. reg_number .. "\\n")
  else
    freeswitch.consoleLog("WARN",
      "[ivr_executor] record_message: destination_number not set — skipping registration\\n")
  end

  freeswitch.consoleLog("INFO", "[ivr_executor] record_message: completed, proceeding to next node\\n")
  return node.next
end`,
    apiEndpoint: null,
  },

  {
    type: 'set_variable',
    label: 'Set Variable',
    icon: '📌',
    bg: '#1e2a3b', border: '#2a4a6a', color: '#bae6fd',
    category: 'Recording',
    description: 'Set session variable',
    ports: 'next',
    summaryTemplate: '${variable} = ${value}',
    configSchema: [
      { key: 'variable', label: 'Variable name', fieldType: 'mono_text', required: true, placeholder: 'my_variable', hint: 'SIPCommunication channel variable to set' },
      { key: 'value', label: 'Value', fieldType: 'mono_text', required: true, placeholder: '${destination_number}', hint: 'Static text or ${other_var} interpolation' },
      { key: 'next', label: 'Next Node', fieldType: 'node_ref', required: true, hint: 'Node to proceed to after setting variable' },
    ],
    luaHandler: `
local function exec_set_variable(s, node)
  set_var(s, node.variable or "unknown_var", interp(s, node.value) or "")
  return node.next
end`,
    apiEndpoint: null,
  },

  {
    type: 'transfer',
    label: 'Transfer',
    icon: '↗',
    bg: '#1e3b2a', border: '#2a6a4a', color: '#a7f3d0',
    category: 'Flow',
    description: 'Transfer call to extension',
    ports: 'none',
    footnote: 'Transfer hands off call control. No next node — the transferred dialplan takes over.',
    summaryTemplate: '→ ${destination}',
    configSchema: [
      { key: 'destination', label: 'Destination', fieldType: 'mono_text', required: true, placeholder: '1001', hint: 'Extension number, or ${var} for dynamic destination' },
      // 'inline' was offered here; it runs arbitrary applications from the destination
      // text, so it is refused at publish and at call time (IVR-16).
      { key: 'dialplan', label: 'Dialplan', fieldType: 'select', options: [{ value: 'XML', label: 'XML (default)' }, { value: 'enum', label: 'enum' }] },
      { key: 'context', label: 'Context', fieldType: 'mono_text', placeholder: 'default' },
    ],
    luaHandler: `
local function exec_transfer(s, node)
  local raw = node.destination or ""
  local dest = interp(s, raw) or ""
  local dialplan = node.dialplan or "XML"
  local context = node.context or "default"
  -- The transfer argument is "<dest> <dialplan> <context>", split on whitespace. Words the
  -- flow author wrote (e.g. "1001 XML public") work as before; a substituted VALUE that adds
  -- a word (e.g. a caller name "1000 inline") would inject a dialplan, so that is refused.
  local function words(v) local n = 0; for _ in v:gmatch("%S+") do n = n + 1 end; return n end
  if words(dest) > words((raw:gsub("\${[^}]+}", "x"))) then
    freeswitch.consoleLog("ERR", "[ivr_executor] transfer: a variable value added a word to the destination — refused\\n")
    error("transfer destination not allowed")
  end
  -- The inline dialplan runs arbitrary applications. Publishing a NEW inline transfer is
  -- refused; flows already published keep working unless the operator sets the global
  -- variable ENRS_IVR_BLOCK_INLINE_TRANSFER=true (see scripts/ivr-compat-report.js).
  -- A destination's own second word is the dialplan the engine uses, so it counts too.
  local dest_dp = dest:match("^%s*%S+%s+(%S+)")
  if dialplan:lower() == "inline" or (dest_dp and dest_dp:lower() == "inline") then
    if (_api:execute("global_getvar", "ENRS_IVR_BLOCK_INLINE_TRANSFER") or "") == "true" then
      freeswitch.consoleLog("ERR", "[ivr_executor] transfer: inline dialplan blocked by ENRS_IVR_BLOCK_INLINE_TRANSFER\\n")
      error("transfer dialplan not allowed")
    end
    freeswitch.consoleLog("WARN", "[ivr_executor] transfer: inline dialplan used (deprecated; republish with XML)\\n")
  end
  s:execute("transfer", no_api_expand(dest) .. " " .. dialplan .. " " .. context)
  return nil
end`,
    apiEndpoint: null,
  },

  // ── Proof node type (docs/EXTENDING_NODE_TYPES.md walkthrough) ─────────────
  // Added purely through this registry entry — zero edits to
  // luaGenerator.js's generation loop or NodePalette.jsx's rendering logic.
  // (ivrValidator.js's AnyNodeSchema union DOES need one added entry so
  // saved graphs containing this node pass validation — the registry is
  // not yet the source of truth for validation, see the header comment.)
  {
    type: 'webhook',
    label: 'Webhook',
    icon: '🪝',
    bg: '#1e1e3b', border: '#4a4a8a', color: '#c7c7fa',
    category: 'Integrations',
    description: 'POST JSON to an external URL',
    ports: 'next',
    summaryTemplate: '${url}',
    configSchema: [
      { key: 'url', label: 'Webhook URL', fieldType: 'mono_text', required: true, placeholder: 'https://example.com/hooks/emergency' },
      { key: 'body_template', label: 'Body (JSON, supports ${var})', fieldType: 'textarea', placeholder: '{"caller": "${caller_id_number}"}' },
      { key: 'next', label: 'Next Node', fieldType: 'node_ref', required: true, hint: 'Node to go to after the webhook fires (fire-and-forget — does not wait for a meaningful response)' },
    ],
    luaHandler: `
local function exec_webhook(s, node)
  local url = interp(s, node.url) or ""
  if url == "" then
    freeswitch.consoleLog("ERR", "[ivr_executor] webhook node: empty url — skipping\\n")
    return node.next
  end
  -- Fire-and-forget to an arbitrary external URL — deliberately NOT routed
  -- through API_BASE/API_KEY (those are for this app's own internal API
  -- only). Same curl-via-io.popen pattern as every other HTTP call in this
  -- file, just without the internal auth header.
  -- IVR-14: the URL is escaped for the shell like the body (a quote in it used to end
  -- the shell word and run commands), and passed with --url so a value starting with
  -- "-" cannot be read as a curl option. The request itself is unchanged.
  local body = interp(s, node.body_template) or "{}"
  local safe_body = body:gsub("'", "'\\\\''")
  local safe_url = url:gsub("'", "'\\\\''")
  local cmd = string.format(
    "curl -s -m %d -X POST -H 'Content-Type: application/json' -d '%s' --url '%s' 2>/dev/null",
    HTTP_TIMEOUT, safe_body, safe_url)
  local h = io.popen(cmd)
  if h then h:close() end
  return node.next
end`,
    apiEndpoint: null,
  },

  {
    type: 'rest_api',
    label: 'REST API',
    icon: '🔌',
    bg: '#12303b', border: '#2a6c7c', color: '#7fdbe8',
    category: 'Integrations',
    description: 'Call an external REST API (synchronous) and branch on the result',
    ports: 'branches',
    // Fixed outcome branch keys (machine-readable, consumed by the canvas port
    // renderer + the branches editor). Unlike gather's free-form digit keys,
    // these are the exact keys exec_rest_api routes on, so the UI must offer
    // them by name rather than generating numeric keys.
    branchKeys: ['success', 'http_error', 'timeout', 'invalid_response'],
    // Worked end-to-end example shown at the top of the panel (Parts 2/3 UX).
    panelIntro:
      'Example: GET https://api.example.com/users/${caller_id_number}\n'
      + '→ map response "name" to acct_name\n'
      + '→ wire the "success" branch to a Say node: "Welcome ${acct_name}".\n'
      + 'The secret never goes here — set Credential Name + backend env vars.',
    summaryTemplate: '${method} ${url}',
    portLabels: { success: 'Success', http_error: 'HTTP error', timeout: 'Timeout', invalid_response: 'Bad response' },
    configSchema: [
      {
        key: 'method', label: 'HTTP Method', fieldType: 'select',
        options: ['GET','POST','PUT','PATCH','DELETE'].map(m => ({ value: m, label: m })),
        hint: 'Request method.',
        example: 'GET for lookups (balance, ticket status); POST/PUT/PATCH when you send a body (create ticket, reset PIN).',
      },
      { key: 'url', label: 'URL', fieldType: 'mono_text', required: true, placeholder: 'https://api.example.com/accounts/${caller_id_number}',
        hint: 'Supports ${variables}.',
        example: 'https://api.example.com/accounts/${caller_id_number}\n→ at call time becomes .../accounts/447700900123' },
      {
        key: 'auth_type', label: 'Authentication', fieldType: 'select',
        options: [
          { value: 'none', label: 'None' },
          { value: 'api_key_header', label: 'API key (header)' },
          { value: 'api_key_query', label: 'API key (query param)' },
          { value: 'basic', label: 'Basic (user/pass)' },
          { value: 'bearer_static', label: 'Bearer (static token)' },
          { value: 'oauth2_client_credentials', label: 'OAuth2 client credentials' },
        ],
        hint: 'The secret itself lives in a backend env var — never here. See Credential Name.',
        example: 'api_key_header → sends a header like X-API-Key: <secret>\napi_key_query → adds ?apikey=<secret>\nbasic → Authorization: Basic <user:pass>\nbearer_static → Authorization: Bearer <token>\noauth2_client_credentials → backend fetches + caches a token, then Bearer <token>',
      },
      { key: 'credential_name', label: 'Credential Name', fieldType: 'mono_text', placeholder: 'acme',
        hint: 'References backend env vars IVR_CRED_<NAME>_* (e.g. IVR_CRED_ACME_KEY). Required unless Authentication is None. The raw secret is NEVER stored in the flow.',
        example: 'acme → the backend reads, by auth type:\n  api_key_*    IVR_CRED_ACME_KEY\n  basic        IVR_CRED_ACME_USER / IVR_CRED_ACME_PASS\n  bearer_static IVR_CRED_ACME_TOKEN\n  oauth2       IVR_CRED_ACME_CLIENT_ID / _CLIENT_SECRET / _TOKEN_URL (/_SCOPE)\nNever put the actual secret here.' },
      { key: 'auth_param_name', label: 'Auth header / query name', fieldType: 'mono_text', placeholder: 'X-API-Key',
        hint: 'For API-key auth: the header name (api_key_header) or query-param name (api_key_query).',
        example: 'api_key_header → "X-API-Key" (sent as a request header)\napi_key_query → "apikey" (added as ?apikey=<secret>)' },
      { key: 'headers_template', label: 'Headers (JSON, supports ${var})', fieldType: 'textarea', placeholder: '{"X-Trace-Id": "${uuid}"}',
        hint: 'Optional JSON object of extra request headers. Values support ${variables}.',
        example: '{\n  "X-Trace-Id": "${uuid}",\n  "Accept": "application/json"\n}' },
      { key: 'body_template', label: 'Request body (JSON, supports ${var})', fieldType: 'textarea', placeholder: '{"account": "${caller_id_number}"}',
        hint: 'Optional. Sent for POST/PUT/PATCH. Supports ${variables}.',
        example: '{\n  "account": "${caller_id_number}",\n  "channel": "ivr"\n}' },
      { key: 'timeout_seconds', label: 'Timeout (seconds)', fieldType: 'number', min: 1, max: 15,
        hint: 'Hard cap so a slow external system never blocks the call. Max 15s → routes the "timeout" branch.',
        example: '5 is a good default. If the API takes longer than this, the node routes the "timeout" branch instead of hanging the call.' },
      { key: 'response_mappings', label: 'Response mappings (JSON)', fieldType: 'textarea', placeholder: '[{"json_path":"data.balance","variable_name":"acct_balance"}]',
        hint: 'JSON array mapping a dot-path in the JSON response to a flow variable, usable downstream via ${variable_name} and in Condition nodes.',
        example: 'Response: {"data":{"balance":42,"name":"Sam"}}\nMappings:\n[\n  {"json_path":"data.balance","variable_name":"acct_balance"},\n  {"json_path":"data.name","variable_name":"acct_name"}\n]\n→ later use ${acct_balance}, ${acct_name}' },
      {
        key: 'branches', label: 'Branches (outcome → target node)', fieldType: 'branches_map', required: true,
        hint: 'Reserved outcome keys: success (2xx + parseable), http_error (non-2xx / config error), timeout, invalid_response (2xx but unparseable). Use _default to catch any outcome not listed.',
        example: 'success → Say "Welcome ${acct_name}"\nhttp_error → Say "Sorry, we could not reach your account"\ntimeout → same as http_error, or a retry\ninvalid_response → fallback\n_default → catch-all if you don\'t wire them individually',
      },
    ],
    luaHandler: `
local function exec_rest_api(s, node)
  local br = node.branches or {}
  local url = interp(s, node.url) or ""
  if url == "" then
    freeswitch.consoleLog("ERR", "[ivr_executor] rest_api: empty url\\n")
    return br["http_error"] or br["_default"]
  end
  -- Interpolate URL/headers/body from channel vars (reuses interp()). The backend
  -- proxy holds the credential and applies auth — Lua never sees a secret.
  local tmo = tonumber(node.timeout_seconds) or 10
  if tmo < 1 then tmo = 1 end
  if tmo > 15 then tmo = 15 end
  local resp = internal_post_t("/ivr/rest-call", {
    credential_name   = node.credential_name,
    auth_type         = node.auth_type,
    auth_param_name   = node.auth_param_name,
    method            = node.method or "GET",
    url               = url,
    headers           = interp(s, node.headers_template or ""),
    body              = interp(s, node.body_template or ""),
    timeout_seconds   = tmo,
    response_mappings = node.response_mappings,
    ivr_number        = CALL_NUMBER,
  }, tmo + 5)
  if resp == nil then
    -- Proxy unreachable or internal curl timed out. Not the external system's
    -- fault per se, but there is no usable response — route http_error.
    freeswitch.consoleLog("ERR", "[ivr_executor] rest_api: no response from proxy\\n")
    return br["http_error"] or br["_default"]
  end
  -- Apply server-computed mappings (names → values). NEVER log the values (O-7).
  if type(resp.vars) == "table" then
    for k, v in pairs(resp.vars) do set_var(s, k, tostring(v)) end
  end
  local outcome = resp.outcome or "http_error"
  freeswitch.consoleLog("INFO", "[ivr_executor] rest_api: status=" .. tostring(resp.status) .. " outcome=" .. outcome .. "\\n")
  return br[outcome] or br["_default"]
end`,
    apiEndpoint: null,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Queue Eligibility — decision node (Phase 2).
  // Checks whether a FreeSWITCH mod_callcenter queue can realistically answer
  // BEFORE the IVR transfers into it, so callers are not blindly dumped into a
  // queue with no routable agent. DECISION ONLY — it never transfers; wire the
  // ELIGIBLE branch to the existing Transfer node. Backend reuses the shared ESL
  // connection and only the 3 validated read-only callcenter lists. The result
  // is a POINT-IN-TIME SNAPSHOT (no agent is reserved) and FAILS CLOSED
  // (CHECK_ERROR) on any ESL/parse error — it never reports ELIGIBLE on failure.
  // ═══════════════════════════════════════════════════════════════════════════
  {
    type: 'queue_eligibility',
    label: 'Queue Eligibility',
    icon: '✅',
    bg: '#14241e', border: '#2a6a4a', color: '#a7f3d0',
    category: 'Flow',
    description: 'Check if a queue can answer before transferring',
    footnote: 'Decision node only — it does NOT transfer. Wire ELIGIBLE to a Transfer node. Eligibility is a point-in-time snapshot (no agent is reserved) and fails closed to CHECK_ERROR on any check failure.',
    ports: 'branches',
    // Fixed, complete outcome set — exec routes on exactly these keys.
    branchKeys: ['ELIGIBLE', 'NO_MEMBERS', 'NO_AGENTS_LOGGED_IN', 'ALL_AGENTS_PAUSED', 'NO_AVAILABLE_AGENTS', 'QUEUE_NOT_FOUND', 'QUEUE_FULL', 'CHECK_ERROR'],
    summaryTemplate: 'Queue ${queue}',
    // Display-only labels (business-facing). Branch KEYS above are the stable,
    // persisted outcome IDs and must never change — only these labels do.
    portLabels: {
      ELIGIBLE: 'Agent available', NO_MEMBERS: 'No agents assigned', NO_AGENTS_LOGGED_IN: 'All agents logged out',
      ALL_AGENTS_PAUSED: 'All agents on break', NO_AVAILABLE_AGENTS: 'Agents busy / unavailable',
      QUEUE_NOT_FOUND: 'Queue not configured', QUEUE_FULL: 'Queue full (too many waiting)',
      CHECK_ERROR: 'Check failed (route safely)',
    },
    configSchema: [
      { key: 'queue', label: 'Queue name', fieldType: 'mono_text', required: true, placeholder: 'SAPAPPS@YASREF',
        hint: 'Exact SIPCommunication queue name (e.g. SAPAPPS@YASREF). Supports ${var}.' },
      { key: 'timeout_seconds', label: 'Timeout (seconds)', fieldType: 'number', min: 1, max: 15,
        hint: 'Max wait for the eligibility check. On timeout the node routes CHECK_ERROR (fail closed). Default 5.' },
      { key: 'max_waiting', label: 'Queue full at (callers waiting)', fieldType: 'number', min: 0, max: 1000,
        hint: 'Optional. When this many callers (or more) are already waiting in the queue, the node routes "Queue full (too many waiting)" instead of entering. 0 or empty = no limit. If the waiting count cannot be read, the limit is skipped and the other outcomes still apply.' },
      { key: 'branches', label: 'Branches (outcome → target node)', fieldType: 'branches_map', required: true,
        hint: 'Route each outcome to a node. "Agent available" (ELIGIBLE) should normally go to a Transfer node that enters the queue. The other outcomes — No agents assigned, All agents logged out, All agents on break, Agents busy / unavailable, Queue not configured, Queue full (too many waiting), Check failed — can go to an announcement, overflow, voicemail, or another queue. Any outcome you leave unwired falls through to _default, so wire _default to a safe fallback (e.g. an announcement or voicemail) rather than leaving it empty. NOTE: eligibility is a point-in-time snapshot — it does not reserve an agent or guarantee the transfer is answered; a failed check routes CHECK_ERROR and never Agent available.' },
    ],
    luaHandler: `
-- Queue Eligibility — point-in-time snapshot (NOT a guarantee; no agent is
-- reserved). Calls the backend, which runs the 3 read-only callcenter lists and
-- joins tier membership with agent status/state. FAILS CLOSED: on any backend/
-- parse/ESL error (nil response, missing reason) the node routes CHECK_ERROR and
-- never ELIGIBLE. This node never transfers — wire ELIGIBLE to a Transfer node.
local function exec_queue_eligibility(s, node)
  local br = node.branches or {}
  local queue = interp(s, node.queue) or ""
  if queue == "" then
    freeswitch.consoleLog("ERR", "[ivr_executor] queue_eligibility: empty queue — fail closed\\n")
    return br["CHECK_ERROR"] or br["_default"]
  end
  local tmo = tonumber(node.timeout_seconds) or 5
  if tmo < 1 then tmo = 1 end
  if tmo > 15 then tmo = 15 end
  local max_waiting = math.floor(tonumber(node.max_waiting) or 0)
  if max_waiting < 0 then max_waiting = 0 end
  if max_waiting > 1000 then max_waiting = 1000 end
  local req = { queue = queue }
  if max_waiting > 0 then req.max_waiting = max_waiting end
  local resp = internal_post_t("/ivr/queue-eligibility", req, tmo + 2)
  if resp == nil or resp.reason == nil then
    freeswitch.consoleLog("ERR", "[ivr_executor] queue_eligibility: no/invalid response — fail closed\\n")
    return br["CHECK_ERROR"] or br["_default"]
  end
  -- Expose snapshot counters for downstream Condition nodes (never secrets).
  s:setVariable("queue_elig_reason",    tostring(resp.reason))
  s:setVariable("queue_elig_available", tostring(resp.available or 0))
  s:setVariable("queue_elig_members",   tostring(resp.members or 0))
  if max_waiting > 0 then
    -- "" when the waiting count could not be read (limit skipped).
    s:setVariable("queue_elig_waiting", resp.waiting ~= nil and tostring(resp.waiting) or "")
  end
  freeswitch.consoleLog("INFO",
    "[ivr_executor] queue_eligibility queue=" .. queue .. " reason=" .. tostring(resp.reason)
    .. " available=" .. tostring(resp.available or 0) .. "\\n")
  return br[resp.reason] or br["_default"]
end`,
    apiEndpoint: { method: 'POST', path: '/api/v1/internal/ivr/queue-eligibility' },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Queue Wait — bounded pre-transfer eligibility wait (Phase 1).
  // Encapsulates the "hold + recheck until eligible or deadline" loop so a flow
  // never has to poll queue_eligibility back into itself (which has no deadline
  // and announces every cycle). Reuses the SAME read-only eligibility endpoint;
  // adds NO new backend logic. Contact-centre only — no ERS/conference reuse.
  // Deadline is absolute (computed once, never reset) and covers PRE-TRANSFER
  // waiting only; after an ELIGIBLE→Transfer, native mod_callcenter owns the
  // queue experience. queue_overflow_dial (the OVERFLOW dialer) is out of scope.
  // ═══════════════════════════════════════════════════════════════════════════
  {
    type: 'queue_wait',
    label: 'Queue Wait',
    icon: '⏳',
    bg: '#14241e', border: '#2a6a4a', color: '#a7f3d0',
    category: 'Flow',
    description: 'Hold the caller, rechecking queue eligibility until an agent frees up or a deadline expires',
    footnote: 'Bounded pre-transfer wait: plays hold audio and polls queue eligibility on an interval, with an optional periodic announcement. ELIGIBLE routes the instant an agent can take the call — wire it to a Transfer. OVERFLOW fires once when the absolute deadline (max wait) expires. CHECK_ERROR is a genuine eligibility-check failure (fail closed). The deadline is measured once at entry and never reset; it governs pre-transfer waiting only — after Transfer, native mod_callcenter timers apply.',
    ports: 'branches',
    branchKeys: ['ELIGIBLE', 'OVERFLOW', 'CHECK_ERROR'],
    summaryTemplate: 'Wait ≤${max_wait_seconds}s · ${queue}',
    portLabels: { ELIGIBLE: 'Agent available', OVERFLOW: 'Wait timed out', CHECK_ERROR: 'Check failed' },
    configSchema: [
      // ── Queue ──
      { key: 'queue', label: 'Queue name', fieldType: 'mono_text', required: true, placeholder: 'Sales@ACME', section: 'Queue',
        hint: 'Exact SIPCommunication queue to recheck. Supports ${var}. Configured here — never inherited from another node.' },
      // ── Wait timing (kept visible — not in a collapsed Timeouts section) ──
      { key: 'max_wait_seconds', label: 'Max wait (seconds)', fieldType: 'number', min: 5, max: 3600, required: true, section: 'Wait timing',
        hint: 'Absolute pre-transfer wait, measured once at entry and NEVER reset by rechecks/announcements. On expiry the node routes OVERFLOW exactly once. Actual worst-case wait ≤ max_wait + check timeout + 2s (one in-flight check).' },
      { key: 'recheck_interval_seconds', label: 'Recheck interval (seconds)', fieldType: 'number', min: 1, max: 60, section: 'Wait timing',
        hint: 'How often eligibility is rechecked (also the hold-audio chunk length between checks). Default 5.' },
      { key: 'check_timeout_seconds', label: 'Eligibility check timeout (seconds)', fieldType: 'number', min: 1, max: 15, section: 'Wait timing',
        hint: 'Max wait for each eligibility check. On failure the node routes CHECK_ERROR (never treated as "no agents"). Default 5.' },
      // ── Business policy — what to do for each eligibility outcome ──
      { key: 'policy_no_available_agents', label: 'When agents are busy / unavailable', fieldType: 'select', section: 'Business policy',
        options: [{ value: 'wait', label: 'Keep waiting (until eligible or deadline)' }, { value: 'overflow', label: 'Go to overflow now' }],
        hint: 'Agents are logged in but on calls / not currently available. Default: Keep waiting.' },
      { key: 'policy_all_agents_paused', label: 'When all agents are on break', fieldType: 'select', section: 'Business policy',
        options: [{ value: 'wait', label: 'Keep waiting (until eligible or deadline)' }, { value: 'overflow', label: 'Go to overflow now' }],
        hint: 'Every logged-in agent is paused/on break. Default: Keep waiting.' },
      { key: 'policy_no_agents_logged_in', label: 'When no agents are logged in', fieldType: 'select', section: 'Business policy',
        options: [{ value: 'wait', label: 'Keep waiting (until eligible or deadline)' }, { value: 'overflow', label: 'Go to overflow now' }],
        hint: 'No agents are currently logged in. Default: Keep waiting.' },
      { key: 'policy_no_members', label: 'When the queue has no members (misconfigured)', fieldType: 'select', section: 'Business policy',
        options: [{ value: 'error', label: 'Treat as a configuration error (CHECK_ERROR)' }, { value: 'overflow', label: 'Go to overflow now' }],
        hint: 'A queue with no assigned agents can never become eligible. Default: configuration error. (Waiting is not offered — it would hold the caller pointlessly.)' },
      { key: 'policy_queue_not_found', label: 'When the queue does not exist (misconfigured)', fieldType: 'select', section: 'Business policy',
        options: [{ value: 'error', label: 'Treat as a configuration error (CHECK_ERROR)' }, { value: 'overflow', label: 'Go to overflow now' }],
        hint: 'The configured queue name is not found. Default: configuration error. (Waiting is not offered.)' },
      { key: 'max_waiting', label: 'Queue full at (callers waiting)', fieldType: 'number', min: 0, max: 1000, section: 'Business policy',
        hint: 'Optional. When this many callers (or more) are already waiting in the queue, apply the "queue full" policy below. 0 or empty = no limit.' },
      { key: 'policy_queue_full', label: 'When the queue is full', fieldType: 'select', section: 'Business policy',
        options: [{ value: 'overflow', label: 'Go to overflow now' }, { value: 'wait', label: 'Keep waiting (until a place frees up or deadline)' }],
        hint: 'Only used when "Queue full at" is set. Default: Go to overflow now.' },
      // ── Hold & announcements ──
      { key: 'hold_source_type', label: 'Hold audio source', fieldType: 'select', section: 'Hold & announcements',
        options: [{ value: 'none', label: 'None (silence)' }, { value: 'audio', label: 'Audio File' }, { value: 'tts', label: 'Text to Speech' }],
        hint: 'Played between rechecks (finite per chunk — never an infinitely-looping stream). Default None.' },
      { key: 'hold_audio_url', label: 'Hold audio file', fieldType: 'audio_url', placeholder: '/media/hold.wav', section: 'Hold & announcements', showWhen: { field: 'hold_source_type', value: 'audio' } },
      { key: 'hold_prompt_text', label: 'Hold text', fieldType: 'textarea', placeholder: 'Please hold while we connect you.', section: 'Hold & announcements', showWhen: { field: 'hold_source_type', value: 'tts' } },
      { key: 'announcement_source_type', label: 'Periodic announcement source', fieldType: 'select', section: 'Hold & announcements',
        options: [{ value: 'none', label: 'None' }, { value: 'audio', label: 'Audio File' }, { value: 'tts', label: 'Text to Speech' }],
        hint: 'Optional announcement (e.g. a support-email message) played every N seconds while waiting. Default None — and never at the very start unless the cadence has elapsed.' },
      { key: 'announcement_audio_url', label: 'Announcement audio file', fieldType: 'audio_url', placeholder: '/media/support-email.wav', section: 'Hold & announcements', showWhen: { field: 'announcement_source_type', value: 'audio' } },
      { key: 'announcement_text', label: 'Announcement text', fieldType: 'textarea', placeholder: 'If you prefer, email support@example.com.', section: 'Hold & announcements', showWhen: { field: 'announcement_source_type', value: 'tts' } },
      { key: 'announcement_every_seconds', label: 'Announcement cadence (seconds)', fieldType: 'number', min: 0, max: 3600, section: 'Hold & announcements',
        hint: 'How often the announcement repeats while waiting. 0 = never. The first announcement plays after this many seconds, not immediately.' },
      // ── Outputs ──
      { key: 'branches', label: 'Branches (outcome → target node)', fieldType: 'branches_map', required: true, section: 'Outputs',
        hint: 'Reserved outcomes: ELIGIBLE, OVERFLOW, CHECK_ERROR. Wire ELIGIBLE to a Transfer node; OVERFLOW to your timed-out route (overflow/voicemail/announcement); CHECK_ERROR to a safe fallback. Use _default to catch any not wired.' },
    ],
    luaHandler: `
-- Queue Wait — bounded pre-transfer eligibility wait. Polls the SAME read-only
-- eligibility endpoint as queue_eligibility; adds hold audio + optional periodic
-- announcement + an ABSOLUTE deadline. Fails closed (CHECK_ERROR) on any check
-- failure and never treats a failed check as "no agents". NEVER transfers.
local function exec_queue_wait(s, node)
  local br = node.branches or {}
  local queue = interp(s, node.queue) or ""
  if queue == "" then
    freeswitch.consoleLog("ERR", "[ivr_executor] queue_wait: empty queue — fail closed\\n")
    return br["CHECK_ERROR"] or br["_default"]
  end
  local max_wait = tonumber(node.max_wait_seconds) or 0
  if max_wait < 1 then max_wait = 1 end
  local interval = tonumber(node.recheck_interval_seconds) or 5
  if interval < 1 then interval = 1 end
  local chk_tmo = tonumber(node.check_timeout_seconds) or 5
  if chk_tmo < 1 then chk_tmo = 1 end
  if chk_tmo > 15 then chk_tmo = 15 end
  local ann_every = tonumber(node.announcement_every_seconds) or 0
  local max_waiting = math.floor(tonumber(node.max_waiting) or 0)
  if max_waiting < 0 then max_waiting = 0 end
  if max_waiting > 1000 then max_waiting = 1000 end
  local req = { queue = queue }
  if max_waiting > 0 then req.max_waiting = max_waiting end

  -- Deadline computed ONCE. os.time() (wall-clock seconds) is the elapsed-time
  -- source already used by the executor; 1s granularity is adequate here.
  local start    = os.time()
  local deadline = start + max_wait
  local last_ann = 0   -- seconds-since-start of the last announcement (0 => none yet; first only after ann_every)

  while s:ready() and os.time() < deadline do
    -- 1) One eligibility snapshot (reuses the read-only endpoint; fail closed).
    local resp = internal_post_t("/ivr/queue-eligibility", req, chk_tmo + 2)
    if resp == nil or resp.reason == nil then
      freeswitch.consoleLog("ERR", "[ivr_executor] queue_wait: eligibility check failed for queue=" .. queue .. " — CHECK_ERROR\\n")
      return br["CHECK_ERROR"] or br["_default"]
    end
    if resp.reason == "ELIGIBLE" then
      s:setVariable("queue_wait_reason", "ELIGIBLE")
      s:setVariable("queue_wait_elapsed", tostring(os.time() - start))
      freeswitch.consoleLog("INFO", "[ivr_executor] queue_wait: ELIGIBLE queue=" .. queue .. " after " .. tostring(os.time() - start) .. "s\\n")
      return br["ELIGIBLE"] or br["_default"]
    end
    -- Per-reason BUSINESS POLICY (admin-configurable). Recoverable reasons
    -- default to "wait"; structural reasons (no_members/queue_not_found) are
    -- 'error'|'overflow' in new nodes but an ABSENT policy field (legacy graph)
    -- falls back to "wait" to preserve the original behaviour. An unexpected /
    -- unknown reason fails closed to CHECK_ERROR — never waits as if merely busy.
    --
    -- policy_pick(): absent (nil) field → "wait" (legacy preserve, for BOTH
    -- recoverable and structural). A present-but-INVALID value (empty string,
    -- unknown string, non-string) is coerced to the per-field SAFE default, so a
    -- corrupt/imported structural value can never silently degrade to an
    -- indefinite "wait" — it goes to "error". Published graphs can't carry an
    -- invalid value (Zod enum), so this only shields non-validated/imported ones.
    local function policy_pick(v, a1, a2, safe_default)
      if v == nil then return "wait" end          -- legacy/absent → preserve original wait
      if type(v) ~= "string" then return safe_default end
      if v == a1 or v == a2 then return v end     -- valid enum value → honour it
      return safe_default                         -- present-but-invalid → safe default
    end
    local reason = resp.reason
    local action
    if     reason == "NO_AVAILABLE_AGENTS"  then action = policy_pick(node.policy_no_available_agents, "wait",  "overflow", "wait")
    elseif reason == "ALL_AGENTS_PAUSED"    then action = policy_pick(node.policy_all_agents_paused,    "wait",  "overflow", "wait")
    elseif reason == "NO_AGENTS_LOGGED_IN"  then action = policy_pick(node.policy_no_agents_logged_in,  "wait",  "overflow", "wait")
    elseif reason == "NO_MEMBERS"           then action = policy_pick(node.policy_no_members,            "error", "overflow", "error")
    elseif reason == "QUEUE_NOT_FOUND"      then action = policy_pick(node.policy_queue_not_found,       "error", "overflow", "error")
    elseif reason == "QUEUE_FULL"           then
      -- Only reachable when max_waiting is set: an absent or invalid policy
      -- means overflow (the admin set a limit, so honour it).
      action = (node.policy_queue_full == "wait") and "wait" or "overflow"
    else                                         action = "error" end
    if action == "overflow" then
      s:setVariable("queue_wait_reason", reason .. ":OVERFLOW")
      freeswitch.consoleLog("INFO", "[ivr_executor] queue_wait: reason=" .. reason .. " policy=overflow → OVERFLOW\\n")
      return br["OVERFLOW"] or br["_default"]
    elseif action == "error" then
      s:setVariable("queue_wait_reason", reason .. ":CHECK_ERROR")
      freeswitch.consoleLog("ERR", "[ivr_executor] queue_wait: reason=" .. reason .. " policy=error → CHECK_ERROR\\n")
      return br["CHECK_ERROR"] or br["_default"]
    end
    -- action == "wait": keep holding until eligible or the deadline.
    -- Deadline precedence: if the check consumed the remaining time, do NOT
    -- start another cycle (no announcement, no hold) — fall out to OVERFLOW.
    if not s:ready() or os.time() >= deadline then break end

    -- 2) Optional periodic announcement (never at t=0; only once cadence elapsed).
    if ann_every > 0 then
      local elapsed = os.time() - start
      if elapsed - last_ann >= ann_every then
        play_prompt(s, node.announcement_source_type, node.announcement_audio_url, node.announcement_text)
        last_ann = elapsed
        if not s:ready() or os.time() >= deadline then break end
      end
    end

    -- 3) Finite hold chunk (never a looping MOH stream), capped at the time left.
    local remaining = deadline - os.time()
    if remaining <= 0 then break end
    local chunk = interval
    if chunk > remaining then chunk = remaining end
    local hsrc = node.hold_source_type or "none"
    if hsrc == "audio" then
      local hf = resolve_audio(node.hold_audio_url)
      if hf then s:streamFile(hf) else s:execute("playback", "silence_stream://" .. (chunk * 1000)) end
    elseif hsrc == "tts" then
      local ht = interp(s, node.hold_prompt_text)
      if ht ~= "" then speak(s, ht) else s:execute("playback", "silence_stream://" .. (chunk * 1000)) end
    else
      s:execute("playback", "silence_stream://" .. (chunk * 1000))
    end
  end

  -- Caller gone → end quietly; otherwise the absolute deadline expired → OVERFLOW once.
  if not s:ready() then return nil end
  s:setVariable("queue_wait_reason", "OVERFLOW")
  freeswitch.consoleLog("INFO", "[ivr_executor] queue_wait: deadline reached (" .. max_wait .. "s) queue=" .. queue .. " — OVERFLOW\\n")
  return br["OVERFLOW"] or br["_default"]
end`,
    apiEndpoint: { method: 'POST', path: '/api/v1/internal/ivr/queue-eligibility' },
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Phase 5 — 3-scenario emergency flow node types.
  // Connection fields deliberately reuse the existing ref names (branches /
  // next / true_node / false_node) so the graph validator's refsOf(), the
  // canvas port strategies, and edge derivation all work with zero changes.
  // ═══════════════════════════════════════════════════════════════════════════

  {
    type: 'ers_ring_all',
    label: 'ERS Ring-All',
    icon: '📟',
    bg: '#3b1e2a', border: '#8a2a4a', color: '#fda4af',
    category: 'Emergency',
    description: 'Ring every tier responder simultaneously into one conference',
    ports: 'none',
    footnote: 'Rings all tier responders in parallel (continuous re-ring until any leg answers, recording on first join, caller identity shown on every phone). If the tier already has a live-occupied room, the caller bridges straight into it instead (rejoin). Call control ends here.',
    summaryTemplate: 'ERS: ${ers_configuration_id} · ${tier}',
    summaryResolve: { ers_configuration_id: 'ers_config' },
    configSchema: [
      { key: 'ers_configuration_id', label: 'ERS Configuration', fieldType: 'ers_config_ref', required: true, hint: 'Pick from your ERS configurations — the internal ID is stored automatically' },
      { key: 'tier', label: 'Responder Tier', fieldType: 'select', required: true, options: [{ value: 'primary', label: 'Level 1 (Primary)' }, { value: 'secondary', label: 'Level 2 (Secondary)' }] },
      { key: 'ring_timeout_seconds', label: 'Ring timeout (seconds)', fieldType: 'number', min: 10, max: 7200, hint: 'Stop re-ringing after this many seconds with no answer. Leave blank for no limit (2h safety cap applies).' },
    ],
    luaHandler: `
local function exec_ers_ring_all(s, node)
  local cfg_id = node.ers_configuration_id
  if not cfg_id then
    freeswitch.consoleLog("ERR", "[ivr_executor] ers_ring_all: missing ers_configuration_id — hanging up\\n")
    speak(s, "This emergency service is not configured. Please call emergency services directly.")
    s:hangup("NORMAL_CLEARING")
    return nil
  end

  local d = post("/ers/ring-all", {
    configuration_id = cfg_id,
    tier             = node.tier or "primary",
    caller_number    = s:getVariable("caller_id_number") or "",
    caller_name      = s:getVariable("caller_id_name") or nil,
    emergency_number = s:getVariable("destination_number") or nil,
  })

  -- d.success == false means the backend rejected the request (e.g. no
  -- responders configured). Never fail silently — log ERR with the reason
  -- and play an audible fallback so the caller is not left in silence.
  if not d or not d.success then
    local reason = (d and d.reason) or "no_response"
    local err_detail = (d and d.error) or "no response from backend"
    freeswitch.consoleLog("ERR",
      "[ivr_executor] ers_ring_all: ring-all failed — reason=" .. reason ..
      " detail=" .. err_detail .. "\\n")
    if reason == "no_responders" then
      speak(s, "No emergency responders are currently configured for this service. Please call emergency services directly.")
    else
      speak(s, "The emergency response service is currently unavailable. Please call emergency services directly.")
    end
    s:hangup("NORMAL_CLEARING")
    return nil
  end

  if d.conference_room then
    s:setVariable("ers_incident_uuid", d.incident_uuid or "")
    -- Blocks until THIS leg leaves. The backend ring loop keeps re-ringing
    -- responders in parallel the whole time the caller waits in the room.
    s:execute("conference", d.conference_room .. "@default")
    if d.incident_uuid then
      post("/ers/incidents/" .. d.incident_uuid .. "/complete", {})
    end
  end
  return nil
end`,
    apiEndpoint: { method: 'POST', path: '/api/v1/internal/ers/ring-all' },
  },

  {
    type: 'ers_overflow_check',
    label: 'ERS Overflow Check',
    icon: '🚦',
    bg: '#2a2a3b', border: '#4a4a8a', color: '#c7d2fe',
    category: 'Emergency',
    description: 'Route by LIVE tier occupancy: Level 1 → Level 2 → queue',
    ports: 'branches',
    footnote: 'Occupancy is judged by the LIVE conference member count via SIPCommunication, never the incident status column — a room with members is occupied even if its DB row was marked completed, and vice versa. Branch keys: primary (Level 1 free), secondary (Level 2 free), full (both occupied).',
    summaryTemplate: 'ERS: ${ers_configuration_id}',
    summaryResolve: { ers_configuration_id: 'ers_config' },
    portLabels: { primary: 'Level 1 free', secondary: 'Level 2 free', full: 'Both busy' },
    configSchema: [
      { key: 'ers_configuration_id', label: 'ERS Configuration', fieldType: 'ers_config_ref', required: true, hint: 'Pick from your ERS configurations — the internal ID is stored automatically' },
      { key: 'branches', label: 'Routes (primary / secondary / full)', fieldType: 'branches_map', required: true, hint: 'primary: Level 1 free · secondary: Level 2 free · full: both occupied' },
    ],
    luaHandler: `
local function exec_ers_overflow_check(s, node)
  local br = node.branches or {}
  local d = get("/ers/tier-status?configuration_id=" .. tostring(node.ers_configuration_id or 0))
  if not d or not d.success then
    freeswitch.consoleLog("ERR", "[ivr_executor] ers_overflow_check: tier-status failed — routing to full branch\\n")
    return br["full"]
  end
  if d.primary and not d.primary.occupied then
    return br["primary"]
  elseif d.secondary and not d.secondary.occupied then
    return br["secondary"]
  end
  return br["full"]
end`,
    apiEndpoint: { method: 'GET', path: '/api/v1/internal/ers/tier-status' },
  },

  {
    type: 'ers_overflow_wait',
    label: 'ERS Overflow Wait',
    icon: '⏳',
    bg: '#3b331e', border: '#8a742a', color: '#fde68a',
    category: 'Emergency',
    description: 'Hold in queue until a tier frees up (Level 1 priority)',
    ports: 'next',
    footnote: 'Plays the hold announcement, enqueues the caller, and polls tier occupancy (live member count). When a tier frees, the caller auto-connects with Level 1 priority. The Next Node is the FALLBACK when the wait cap is hit or the queue entry is cancelled.',
    summaryTemplate: 'Wait ${max_wait_seconds}s · ERS: ${ers_configuration_id}',
    summaryResolve: { ers_configuration_id: 'ers_config' },
    configSchema: [
      { key: 'ers_configuration_id', label: 'ERS Configuration', fieldType: 'ers_config_ref', required: true, hint: 'Pick from your ERS configurations — the internal ID is stored automatically' },
      {
        key: 'hold_source_type', label: 'Hold Announcement Source', fieldType: 'select',
        options: [
          { value: 'tts',   label: 'Text to Speech' },
          { value: 'audio', label: 'Audio File' },
        ],
        hint: 'Audio File: plays the selected media library file. Text to Speech: speaks the configured text. Selected source is used exclusively — no silent fallback.',
      },
      { key: 'hold_audio_url', label: 'Hold audio file', fieldType: 'audio_url', placeholder: '/media/hold.wav', showWhen: { field: 'hold_source_type', value: 'audio' } },
      { key: 'hold_prompt_text', label: 'Hold announcement text', fieldType: 'textarea', placeholder: 'All emergency responders are currently engaged. Please remain on the line.', showWhen: { field: 'hold_source_type', value: 'tts' } },
      { key: 'max_wait_seconds', label: 'Max wait (seconds)', fieldType: 'number', min: 10, max: 3600, hint: 'After this, routes to the fallback Next Node' },
      { key: 'next', label: 'Fallback Node (wait cap / cancelled)', fieldType: 'node_ref', required: true },
    ],
    luaHandler: `
local function exec_ers_overflow_wait(s, node)
  local enq = post("/ers/overflow/enqueue", {
    configuration_id   = node.ers_configuration_id or 0,
    caller_number      = s:getVariable("caller_id_number") or "",
    caller_name        = s:getVariable("caller_id_name") or nil,
    destination_number = s:getVariable("destination_number") or nil,
  })
  if not enq or not enq.queue_id then
    freeswitch.consoleLog("ERR", "[ivr_executor] ers_overflow_wait: enqueue failed — falling back\\n")
    return node.next
  end

  local hold_src = node.hold_source_type or "tts"
  if hold_src == "audio" then
    local hold_file = resolve_audio(node.hold_audio_url)
    if hold_file then
      s:streamFile(hold_file)
    else
      freeswitch.consoleLog("ERR", "[ivr_executor] ers_overflow_wait: hold_source_type=audio but audio_url is missing/unresolvable (audio_url=" .. tostring(node.hold_audio_url) .. ")\\n")
    end
  else
    local hold_text = interp(s, node.hold_prompt_text)
    if hold_text ~= "" then speak(s, hold_text) end
  end

  local max_wait = node.max_wait_seconds or 300
  local deadline = os.time() + max_wait

  while s:ready() and os.time() < deadline do
    local d = get("/ers/overflow/poll?queue_id=" .. tostring(enq.queue_id))
    if d and d.ready and d.conference_room then
      s:execute("conference", d.conference_room .. "@default")
      if d.incident_uuid then
        post("/ers/incidents/" .. d.incident_uuid .. "/complete", {})
      end
      return nil
    end
    if d and d.cancelled then return node.next end
    -- brief hold-tone loop between polls
    s:execute("playback", "silence_stream://3000")
  end

  return node.next
end`,
    apiEndpoint: { method: 'POST', path: '/api/v1/internal/ers/overflow/enqueue' },
  },

  {
    type: 'ens_blast_record',
    label: 'ENS Blast (PIN + Record)',
    icon: '📣',
    bg: '#1e333b', border: '#2a6a8a', color: '#93e3fd',
    category: 'Emergency',
    description: 'PIN-gate, record a message, broadcast to all contacts',
    ports: 'next',
    footnote: 'Full blast trigger in one node: collects and verifies the PIN (3 attempts), records the initiator\'s message, and broadcasts to every contact\'s extension AND mobile number. Next Node runs after the blast is confirmed started.',
    summaryTemplate: 'ENS: ${ens_configuration_id}',
    summaryResolve: { ens_configuration_id: 'ens_config' },
    configSchema: [
      { key: 'ens_configuration_id', label: 'ENS Configuration', fieldType: 'ens_config_ref', hint: 'Leave blank to resolve from the dialed number' },
      {
        key: 'pin_prompt_source_type', label: 'PIN Prompt Source', fieldType: 'select',
        options: [
          { value: 'tts',   label: 'Text to Speech' },
          { value: 'audio', label: 'Audio File' },
        ],
        hint: 'Explicit source for the PIN collection prompt. Selected source is used exclusively — no silent fallback.',
      },
      { key: 'pin_prompt_audio_url', label: 'PIN prompt — Audio File', fieldType: 'audio_url', hint: 'Played to ask the caller for their PIN.', showWhen: { field: 'pin_prompt_source_type', value: 'audio' } },
      { key: 'pin_prompt_text', label: 'PIN prompt — Text', fieldType: 'textarea', placeholder: 'Please enter your authorization PIN followed by pound.', showWhen: { field: 'pin_prompt_source_type', value: 'tts' } },
      {
        key: 'record_prompt_source_type', label: 'Record Prompt Source', fieldType: 'select',
        options: [
          { value: 'tts',   label: 'Text to Speech' },
          { value: 'audio', label: 'Audio File' },
        ],
        hint: 'Explicit source for the recording instruction prompt. Selected source is used exclusively — no silent fallback.',
      },
      { key: 'record_prompt_audio_url', label: 'Record prompt — Audio File', fieldType: 'audio_url', hint: 'Played to instruct the caller to record their message.', showWhen: { field: 'record_prompt_source_type', value: 'audio' } },
      { key: 'record_prompt_text', label: 'Record prompt — Text', fieldType: 'textarea', placeholder: 'Record your emergency message after the tone. Press pound when finished.', showWhen: { field: 'record_prompt_source_type', value: 'tts' } },
      { key: 'max_record_seconds', label: 'Max recording (seconds)', fieldType: 'number', min: 5, max: 300, hint: 'Recording also stops immediately when the caller presses # or silence is detected.' },
      { key: 'silence_threshold', label: 'Silence threshold (ms)', fieldType: 'number', min: 10, max: 2000, hint: 'Energy below which audio is considered silence. Default 500.' },
      { key: 'silence_hits', label: 'Silence hits', fieldType: 'number', min: 1, max: 10, hint: 'Consecutive silence chunks required to auto-stop. Default 3.' },
      { key: 'next', label: 'Next Node (after blast starts)', fieldType: 'node_ref', required: true },
    ],
    luaHandler: `
local function exec_ens_blast_record(s, node)
  local dest = s:getVariable("destination_number") or ""

  -- PIN gate — /ens/verify-pin is the single source of truth (handles the
  -- "no PIN configured -> always authorized" case internally). The caller is
  -- always asked, as before. W0 PR-A: the PIN is checked against the service
  -- this node starts (its configuration when set, else the dialled number),
  -- the backend counts wrong PINs across calls, and the PIN never goes on a
  -- command line.
  local pin_src = node.pin_prompt_source_type or "tts"
  local function pin_prompt()
    if pin_src == "audio" then
      local pin_audio = resolve_audio(node.pin_prompt_audio_url)
      if pin_audio then
        s:streamFile(pin_audio)
      else
        freeswitch.consoleLog("ERR", "[ivr_executor] ens_blast_record: pin_prompt_source_type=audio but audio_url is missing/unresolvable (audio_url=" .. tostring(node.pin_prompt_audio_url) .. ")\\n")
      end
    else
      local prompt = interp(s, node.pin_prompt_text)
      if prompt == "" then prompt = "Please enter your authorization PIN followed by pound." end
      speak(s, prompt)
    end
  end
  local verify_base = node.ens_configuration_id
    and { configuration_id = node.ens_configuration_id, ivr_number = CALL_NUMBER }
    or  { trigger_number = dest }
  verify_base.caller_number = s:getVariable("caller_id_number") or ""
  local verified_pin, why = SVC.ask_pin(s, "/ens/verify-pin", verify_base, pin_prompt)
  if not verified_pin then
    SVC.say_refusal(s, why)
    s:hangup("CALL_REJECTED")
    return nil
  end

  -- Resolve configuration_id (node value, else lookup by dialed number)
  local cfg_id = node.ens_configuration_id
  if not cfg_id then
    local lookup = get("/ens/lookup?number=" .. url_encode(dest) .. "&ivr_number=" .. url_encode(CALL_NUMBER))
    if lookup and lookup.success and lookup.data then
      cfg_id = lookup.data.configuration_id
    end
  end
  if not cfg_id then
    freeswitch.consoleLog("ERR", "[ivr_executor] ens_blast_record: could not resolve configuration_id\\n")
    speak(s, "This notification service is not configured. Goodbye.")
    return nil
  end

  -- Record the initiator's message.
  -- execute("record") is used, not the Lua session recording API, because only the
  -- application variant supports a DTMF stop key (5th positional argument).
  -- The session API always runs until duration/silence regardless of keys pressed.
  local rec_dir = _api:execute("global_getvar", "recordings_dir") or "/var/lib/freeswitch/recordings"
  local fpath = rec_dir .. "/ens/ens_" .. tostring(cfg_id) .. "_" .. os.time() .. ".wav"
  os.execute("mkdir -p '" .. rec_dir .. "/ens'")
  local rec_src = node.record_prompt_source_type or "tts"
  if rec_src == "audio" then
    local rec_audio = resolve_audio(node.record_prompt_audio_url)
    if rec_audio then
      s:streamFile(rec_audio)
    else
      freeswitch.consoleLog("ERR", "[ivr_executor] ens_blast_record: record_prompt_source_type=audio but audio_url is missing/unresolvable (audio_url=" .. tostring(node.record_prompt_audio_url) .. ")\\n")
    end
  else
    local rprompt = interp(s, node.record_prompt_text)
    if rprompt == "" then rprompt = "Record your emergency message after the tone. Press pound when finished." end
    speak(s, rprompt)
  end
  s:execute("playback", "tone_stream://%(500,0,640)")
  local max_rec  = node.max_record_seconds or 120
  local sil_thr  = node.silence_threshold  or 500
  local sil_hits = node.silence_hits        or 3
  s:execute("record", fpath .. " " .. max_rec .. " " .. sil_thr .. " " .. sil_hits .. " #")

  -- Broadcast — reaches every contact's extension AND mobile (see
  -- resolveEnsContacts in ensInternalController.js).
  local d = post("/ens/notifications", {
    configuration_id = cfg_id,
    triggered_via    = "PHONE",
    caller_number    = s:getVariable("caller_id_number") or nil,
    recording_file   = fpath,
  })

  if d and d.notification_uuid then
    s:setVariable("ens_notification_uuid", d.notification_uuid)
    speak(s, "Your emergency notification is now being sent to all contacts.")
  else
    freeswitch.consoleLog("ERR", "[ivr_executor] ens_blast_record: blast failed — " .. tostring(d and d.error or "no response") .. "\\n")
    speak(s, "There was a problem starting your notification. Please contact your administrator.")
  end

  return node.next
end`,
    apiEndpoint: { method: 'POST', path: '/api/v1/internal/ens/notifications' },
  },

  {
    type: 'ens_playback',
    label: 'ENS Playback',
    icon: '🔊',
    bg: '#1e3b33', border: '#2a8a6a', color: '#99f6e4',
    category: 'Emergency',
    description: 'Resolve ENS config from inbound number, authorize caller, play latest campaign recording',
    ports: 'branches',
    footnote: 'Routes by authorization state: active (authorized + playable campaign found — audio plays before routing), unauthorized (caller not in any campaign destination for this number), no_campaign (authorized but no campaign exists yet), expired (authorized but retention window passed). ENS configuration is resolved automatically from the dialled number via emergency_numbers — no manual config selection.',
    summaryTemplate: 'Play latest ENS message',
    portLabels: { active: 'Played', unauthorized: 'Not authorized', no_campaign: 'No message', expired: 'Expired' },
    configSchema: [
      { key: 'branches', label: 'Routes (active / unauthorized / no_campaign / expired)', fieldType: 'branches_map', required: true, hint: 'active: caller heard audio · unauthorized: not in campaign list · no_campaign: no blast sent yet · expired: retention window passed' },
    ],
    luaHandler: `
-- Play an ENS announcement using source_type from the ENS configuration.
-- source_type=="audio": play resolved media file.
--   If the URL is missing/unresolvable (configuration error): log ERR,
--   speak a hardcoded system error string. Do NOT speak the configured
--   TTS text — that is the TTS-selected content, not a fallback for audio.
-- source_type=="tts":  speak configured text; use fallback_text if empty.
--   Never switches to audio.
-- No cross-type fallback in either direction.
local function ens_announce(s, source_type, audio_url, text, fallback_text)
  local st = source_type or "tts"
  if st == "audio" then
    local resolved = audio_url and resolve_audio(audio_url)
    if resolved then
      s:execute("playback", resolved)
    else
      freeswitch.consoleLog("ERR",
        "[ivr_executor] ens_playback: source_type=audio but audio_url is missing/unresolvable" ..
        " (audio_url=" .. tostring(audio_url) .. ") — announcement cannot be played\\n")
      speak(s, "An announcement is not available. Please contact your administrator.")
    end
  else
    -- source_type == "tts" (or unset)
    local msg = (text and text ~= "") and text or fallback_text
    if msg and msg ~= "" then
      speak(s, msg)
    else
      freeswitch.consoleLog("WARN",
        "[ivr_executor] ens_playback: source_type=tts but no text configured and no fallback\\n")
    end
  end
end

local function exec_ens_playback(s, node)
  local br     = node.branches or {}
  local dest   = s:getVariable("destination_number") or ""
  local caller = s:getVariable("caller_id_number")   or ""

  -- 1. Resolve ENS configuration from the inbound emergency number.
  --    All announcement source_type/audio_url fields come from the ENS
  --    configuration, keyed by inbound number — guaranteed per-config isolation.
  local lookup = get("/ens/lookup?number=" .. url_encode(dest) .. "&ivr_number=" .. url_encode(CALL_NUMBER))
  if not lookup or not lookup.success or not lookup.data then
    freeswitch.consoleLog("ERR", "[ivr_executor] ens_playback: lookup failed for number=" .. dest .. "\\n")
    speak(s, "This playback number is not configured. Please contact your system administrator.")
    return br["unauthorized"]
  end

  local cfg    = lookup.data
  local cfg_id = tostring(cfg.configuration_id or "")

  -- 2. Authorize caller and fetch latest campaign (scoped to this ENS config only).
  local latest = get("/ens/campaigns/latest?configuration_id=" .. url_encode(cfg_id) ..
                     "&caller=" .. url_encode(caller))

  if not latest then
    freeswitch.consoleLog("ERR", "[ivr_executor] ens_playback: no response from campaigns/latest config=" .. cfg_id .. "\\n")
    ens_announce(s,
      cfg.no_pending_source_type, cfg.no_pending_audio_url, cfg.no_pending_msg,
      "There are no pending emergency notifications at this time.")
    return br["no_campaign"]
  end

  -- 3. Route by authorization state, playing the per-ENS-config announcement.
  if latest.authorized == false or latest.status == "UNAUTHORIZED" then
    freeswitch.consoleLog("INFO", "[ivr_executor] ens_playback: unauthorized caller=" .. caller .. " config=" .. cfg_id .. "\\n")
    ens_announce(s,
      cfg.unauthorized_source_type, cfg.unauthorized_audio_url, cfg.unauthorized_msg,
      "You are not authorized to access this message.")
    return br["unauthorized"]
  end

  if latest.status == "NO_CAMPAIGN" then
    freeswitch.consoleLog("INFO", "[ivr_executor] ens_playback: no campaign caller=" .. caller .. " config=" .. cfg_id .. "\\n")
    ens_announce(s,
      cfg.no_pending_source_type, cfg.no_pending_audio_url, cfg.no_pending_msg,
      "There are no pending emergency notifications at this time.")
    return br["no_campaign"]
  end

  if latest.status == "EXPIRED" then
    freeswitch.consoleLog("INFO", "[ivr_executor] ens_playback: expired campaign caller=" .. caller .. " config=" .. cfg_id .. "\\n")
    ens_announce(s,
      cfg.expiry_source_type, cfg.expiry_audio_url, cfg.expiry_announcement,
      "This emergency notification has expired.")
    return br["expired"]
  end

  if latest.status == "ACTIVE" then
    -- The campaign audio is stored in ens_campaigns (recording_file or message_audio_url).
    -- This is distinct from the ENS-config announcement audio: it is whatever was
    -- recorded or uploaded when the blast was created, not a node config field.
    local audio_file = nil
    if latest.source_type == "recording" and latest.recording_file then
      audio_file = latest.recording_file
    elseif latest.source_type == "url" and latest.message_audio_url then
      audio_file = latest.message_audio_url
    end

    if audio_file then
      s:execute("playback", no_api_expand(audio_file))
      get("/ens/campaigns/" .. url_encode(tostring(latest.campaign_id or "")) ..
          "/playback-log?caller=" .. url_encode(caller))
    else
      freeswitch.consoleLog("ERR", "[ivr_executor] ens_playback: ACTIVE campaign has no audio — campaign_id=" .. tostring(latest.campaign_id) .. " config=" .. cfg_id .. "\\n")
      ens_announce(s,
        cfg.no_pending_source_type, cfg.no_pending_audio_url, cfg.no_pending_msg,
        "There are no pending emergency notifications at this time.")
    end
    return br["active"]
  end

  freeswitch.consoleLog("WARN", "[ivr_executor] ens_playback: unexpected status=" .. tostring(latest.status) .. " config=" .. cfg_id .. "\\n")
  return br["no_campaign"]
end`,
    apiEndpoint: { method: 'GET', path: '/api/v1/internal/ens/campaigns/latest' },
  },
];

export function getNodeType(type) {
  return NODE_TYPE_REGISTRY.find(n => n.type === type) || null;
}

// Public shape for the frontend — never leak Lua handler source over the API.
export function publicNodeTypes() {
  return NODE_TYPE_REGISTRY.map(({ type, label, icon, bg, border, color, category, description, ports, branchKeys, digitBranches, portLabels, summaryResolve, configSchema, footnote, summaryTemplate, panelIntro }) =>
    ({ type, label, icon, bg, border, color, category, description, ports, branchKeys, digitBranches, portLabels, summaryResolve, configSchema, footnote, summaryTemplate, panelIntro }));
}
