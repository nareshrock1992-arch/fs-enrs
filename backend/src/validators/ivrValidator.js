import { z } from 'zod';
import { isProtectedVarName } from '../utils/ivrProtectedVars.js';
import { REPORT_CATEGORY_RE, REPORT_KEY_RE, CONTROL_CHARS_RE, reportCategoryKey } from '../utils/ivrReportTags.js';

// ── Shared helpers ────────────────────────────────────────────────────────────

const nodeId = z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/i, 'Node ID must be alphanumeric/underscore/hyphen');

// audio_url must be a local media path — no absolute URLs (SSRF prevention)
const localAudioUrl = z.string()
  .max(512)
  .regex(/^\/media\//, 'audio_url must start with /media/ (no external URLs)');

// session variable name — alphanumeric/underscore
const varName = z.string().min(1).max(128).regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'variable name must start with a letter/underscore');

// ── Per-type node schemas ─────────────────────────────────────────────────────

// Plain ZodObject — no .refine() here.
// Cross-field check (audio_file_id OR audio_url required when source_type='url')
// is enforced by the .superRefine() on AnyNodeSchema below.
const PlayNodeSchema = z.object({
  type:              z.literal('play'),
  next:              nodeId,
  audio_file_id:     z.number().int().positive().optional(),
  audio_url:         localAudioUrl.optional(),
  // Dynamic audio source support — when audio_source_type = 'variable', the play
  // node reads the file path from a session variable (e.g. set by record_message).
  audio_source_type: z.enum(['url', 'variable']).optional().default('url'),
  audio_variable:    varName.optional(),
});

const SayNodeSchema = z.object({
  type:     z.literal('say'),
  text:     z.string().min(1).max(1000),
  // Optional spoken fallback used when a ${variable} in `text` has no usable
  // value at runtime (empty/garbage). Cosmetic personalization only.
  fallback_text: z.string().max(1000).optional(),
  next:     nodeId,
  language: z.string().max(10).optional().default('en-US'),
  voice:    z.string().max(64).optional(),
  // Optional per-node pause between sentences/lines (ms). Omitted → Piper service default.
  sentence_silence_ms: z.number().int().min(0).max(5000).optional(),
});

// gather now supports: digit branches, _default catch-all, timeout, invalid
// and optional variable_name so downstream condition nodes can read digits
const GatherNodeSchema = z.object({
  type:                  z.literal('gather'),
  // v2 marker. New Menu/DTMF nodes carry config_version:2; nodes without it are
  // treated as legacy (runtime legacy gate + legacy branch semantics preserved).
  config_version:        z.literal(2).optional(),
  // Explicit retry-handling mode. 'internal' = node owns the retry loop (exits to
  // max_attempts_exceeded); 'external' = one attempt, failures route to the
  // timeout/invalid graph branches. Absent = legacy behavior (gated by max_attempts).
  retry_mode:            z.enum(['internal', 'external']).optional(),
  // Key length must admit the longest reserved outcome key
  // ('max_attempts_exceeded' = 21 chars) alongside digit keys and _default.
  branches:              z.record(z.string().max(24), nodeId).refine(
    b => Object.keys(b).length >= 1,
    'gather node requires at least one branch'
  ),
  min_digits:            z.number().int().min(1).max(11).optional().default(1),
  max_digits:            z.number().int().min(1).max(11).optional().default(1),
  timeout_seconds:       z.number().int().min(1).max(60).optional().default(5),
  // inter_digit_timeout: seconds allowed between consecutive digits; 0=FS default.
  inter_digit_timeout:   z.number().int().min(0).max(30).optional().default(2),
  // Empty string means "no terminator — stop at max_digits or timeout".
  // Kept as string (not null) so the Lua handler's nil check works correctly.
  terminators:           z.string().max(4).optional().default(''),
  variable_name:         varName.optional().default('gather_result'),
  // Interruptible pause (ms) after a retry prompt and before the menu replays,
  // so re-prompts don't sound rushed. Configurable-retry path only.
  reprompt_pause_ms:     z.number().int().min(0).max(5000).optional().default(700),
  // Barge-in: first DTMF stops the prompt and is collected. Default on. Accepts
  // boolean or the 'yes'/'no' the select stores (matches the retry toggles).
  allow_barge_in:        z.union([z.boolean(), z.enum(['yes', 'no'])]).optional(),
  prompt_source_type:    z.enum(['tts', 'audio', 'none']).optional().default('tts'),
  prompt_audio_file_id:  z.number().int().positive().optional(),
  prompt_text:           z.string().max(1000).optional(),
  prompt_audio_url:      localAudioUrl.optional(),

  // ── Configurable retry model (OPT-IN) ──────────────────────────────────────
  // Presence of max_attempts activates the new failure-reason-aware retry path
  // in exec_gather. Absent → legacy behavior is preserved verbatim. All fields
  // optional so legacy Gather JSON continues to validate unchanged.
  max_attempts:            z.number().int().min(1).max(10).optional(),
  // Retry toggles accept boolean or the 'yes'/'no' the select field stores.
  retry_on_no_input:       z.union([z.boolean(), z.enum(['yes', 'no'])]).optional(),
  retry_on_invalid_length: z.union([z.boolean(), z.enum(['yes', 'no'])]).optional(),
  retry_on_invalid_option: z.union([z.boolean(), z.enum(['yes', 'no'])]).optional(),

  // Replay the (single) menu prompt after the exception prompt before the next
  // collection. Default ON in the executor (nil → true). Accepts boolean or
  // 'yes'/'no'. Distinct from the exception prompt; reuses node.prompt_* — there
  // is no second menu-prompt slot.
  no_input_replay_menu:        z.union([z.boolean(), z.enum(['yes', 'no'])]).optional(),
  invalid_length_replay_menu:  z.union([z.boolean(), z.enum(['yes', 'no'])]).optional(),
  invalid_option_replay_menu:  z.union([z.boolean(), z.enum(['yes', 'no'])]).optional(),

  // Per-reason retry prompt slots — each an independent TTS / Audio / None
  // source. Language-neutral: the engine only reads source_type and plays.
  // NOTE (R2): audio mode is satisfied ONLY by <slot>_audio_url. There is no
  // audio_file_id → audio_url resolution in the runtime path, so these slots
  // deliberately have no *_audio_file_id field (the media picker writes the
  // /media/... value straight into *_audio_url).
  no_input_source_type:        z.enum(['tts', 'audio', 'none']).optional(),
  no_input_text:               z.string().max(1000).optional(),
  no_input_audio_url:          localAudioUrl.optional(),
  invalid_length_source_type:  z.enum(['tts', 'audio', 'none']).optional(),
  invalid_length_text:         z.string().max(1000).optional(),
  invalid_length_audio_url:    localAudioUrl.optional(),
  invalid_option_source_type:  z.enum(['tts', 'audio', 'none']).optional(),
  invalid_option_text:         z.string().max(1000).optional(),
  invalid_option_audio_url:    localAudioUrl.optional(),
  max_attempts_exceeded_source_type: z.enum(['tts', 'audio', 'none']).optional(),
  max_attempts_exceeded_text:        z.string().max(1000).optional(),
  max_attempts_exceeded_audio_url:   localAudioUrl.optional(),

  // ── Business reporting (OPTIONAL) ─────────────────────────────────────────
  // "Report this choice as" <category>, plus a label per option key. Empty/absent =
  // not reported. Nothing about the call flow changes; see utils/ivrReportTags.js.
  report_category: z.string().trim().max(40)
    .regex(REPORT_CATEGORY_RE, 'category may use letters, digits, spaces, - and & only')
    .optional(),
  report_labels: z.record(
    z.string().regex(REPORT_KEY_RE, 'label keys must be a single key: 0-9, * or #'),
    z.string().trim().min(1).max(64).refine(v => !CONTROL_CHARS_RE.test(v), 'label must not contain control characters'),
  ).optional(),
});

const GotoNodeSchema = z.object({
  type:           z.literal('goto'),
  target_node_id: nodeId,
});

// ens node: either hardcoded ens_configuration_id OR ens_config_var (session var)
// recording_file_var: session variable holding the recorded file path (from record_message node)
// Plain ZodObject — no .refine() here.
// Cross-field check (ens_configuration_id OR ens_config_var required)
// is enforced by the .superRefine() on AnyNodeSchema below.
const EnsNodeSchema = z.object({
  type:                 z.literal('ens'),
  ens_configuration_id: z.number().int().positive().optional(),
  ens_config_var:       varName.optional(),
  recording_file_var:   varName.optional(),
  next:                 nodeId.optional(),
});

const ErsNodeSchema = z.object({
  type:                  z.literal('ers'),
  ers_configuration_id:  z.number().int().positive(),
  // Responder tier. The executor reads node.group_type (defaulting to 'primary')
  // and the /ers/incidents endpoint requires it — so it MUST be persisted, not
  // stripped. Optional here: absent → runtime default 'primary'.
  group_type:            z.enum(['primary', 'secondary']).optional(),
});

const HangupNodeSchema = z.object({
  type:                  z.literal('hangup'),
  goodbye_source_type:   z.enum(['none', 'audio', 'tts']).optional().default('none'),
  play_audio_file_id:    z.number().int().positive().optional(),
  play_audio_url:        localAudioUrl.optional(),
  goodbye_text:          z.string().max(1000).optional(),
});

// ── NEW: condition node ───────────────────────────────────────────────────────
// Evaluates session.getVariable(variable) against expected_value using operator.
// operator 'ens_pin_valid' makes an HTTP call to /internal/ens/lookup and compares PIN,
// then stores ens_configuration_id + metadata as session variables.

const ConditionNodeSchema = z.object({
  type:           z.literal('condition'),
  variable:       varName,                // session variable to read
  operator:       z.enum([
    // String comparisons
    '==', '!=', 'contains', 'starts_with', 'ends_with',
    // Existence checks (expected_value ignored)
    'exists', 'not_exists',
    // Numeric comparisons
    'gt', 'gte', 'lt', 'lte',
    // ENS-specific
    'ens_pin_valid', 'ens_callback_valid',
    // Temporal
    'time_of_day', 'day_of_week',
  ]),
  expected_value: z.string().max(256),    // static value or ${var_name} interpolation
  true_node:      nodeId,
  false_node:     nodeId,
});

// ── record_message node ───────────────────────────────────────────────────────
// Records caller audio until # pressed or silence detected.
// Saves file path into variable_name for use by downstream ens node.
// The executor resolves the recording directory from FreeSWITCH's recordings_dir
// global variable at call time — record_dir is kept only for backward compatibility
// with pre-existing saved flows and is silently ignored by the executor.

const RecordMessageNodeSchema = z.object({
  type:               z.literal('record_message'),
  variable_name:      varName,
  record_dir:         z.string().max(512).optional(),  // ignored — path resolved from FS global var
  max_seconds:        z.number().int().min(1).max(300).optional().default(60),
  // dtmf_stop_key: '#' (default), '*', or '' (none — duration/silence only).
  // Stored as a string to match FreeSWITCH's record application argument.
  dtmf_stop_key:      z.string().max(1).optional().default('#'),
  silence_threshold:  z.number().int().min(10).max(2000).optional().default(500),
  silence_hits:       z.number().int().min(1).max(500).optional().default(20),
  prompt_source_type: z.enum(['tts', 'audio']).optional().default('tts'),
  prompt_text:        z.string().max(1000).optional(),
  prompt_audio_url:   localAudioUrl.optional(),
  next:               nodeId,
});

// ── NEW: set_variable node ────────────────────────────────────────────────────
// Sets a FreeSWITCH channel variable. value supports ${other_var} interpolation.

const SetVariableNodeSchema = z.object({
  type:     z.literal('set_variable'),
  variable: varName,
  value:    z.string().max(1024),   // may contain ${var_name} references
  next:     nodeId,
});

// ── NEW: transfer node ────────────────────────────────────────────────────────
// Transfers the call to another extension/context. Ends executor control (no next).

const unset = (v) => (v === null || v === '' ? undefined : v);

// PR-C (B-4): the routing context is decided by the server, never by the flow. Only the
// values every existing flow already stores are accepted; anything else is refused on save.
const TransferNodeSchema = z.object({
  type:        z.literal('transfer'),
  destination: z.string().min(1).max(128),          // one plain number (checked at Validate / Publish / Deploy)
  // An empty or null stored value means "not set" (the default), so such a draft still saves.
  dialplan:    z.preprocess(unset, z.literal('XML', { errorMap: () => ({ message: 'Transfer always uses the XML dialplan now — delete this Transfer step and add it again' }) }).optional().default('XML')),
  context:     z.preprocess(unset, z.literal('default', { errorMap: () => ({ message: 'Transfer routing is now chosen by the system — delete this Transfer step and add it again' }) }).optional().default('default')),
});

// One extension or phone number: digits and the keypad keys * and #, optionally a leading +.
// No ${variables}, no spaces (a second word would pick a dialplan or context), no text.
export const TRANSFER_DESTINATION_RE = /^\+?[0-9*#]{1,32}$/;

function transferRules(node, issue) {
  if (node.type !== 'transfer') return;
  if (!TRANSFER_DESTINATION_RE.test(String(node.destination ?? ''))) {
    issue('destination', 'Transfer to: enter one extension or phone number (digits only; no variables, spaces or text)');
  }
  if (unset(node.dialplan) !== undefined && node.dialplan !== 'XML') issue('dialplan', 'Transfer always uses the XML dialplan now — delete this Transfer step and add it again');
  if (unset(node.context) !== undefined && node.context !== 'default') issue('context', 'Transfer routing is now chosen by the system — delete this Transfer step and add it again');
}

// ── Proof node type added via the Phase 3 registry — see
// backend/src/nodeTypes/registry.js and docs/EXTENDING_NODE_TYPES.md.
// The registry is not yet the source of truth for validation (see that
// file's header comment), so a new node type still needs one schema
// added here to be accepted on save/publish.
const WebhookNodeSchema = z.object({
  type:           z.literal('webhook'),
  url:            z.string().min(1).max(2048),
  body_template:  z.string().max(4000).optional(),
  next:           nodeId,
});

// rest_api: synchronous external REST call proxied through the backend
// (POST /internal/ivr/rest-call). The raw secret is NEVER stored here — only a
// credential_name that references backend env vars. headers_template and
// response_mappings are JSON-text fields parsed defensively by the proxy.
const RestApiNodeSchema = z.object({
  type:              z.literal('rest_api'),
  method:            z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional().default('GET'),
  url:               z.string().min(1).max(2048),
  headers_template:  z.string().max(4000).optional(),
  body_template:     z.string().max(8000).optional(),
  auth_type:         z.enum([
                       'none', 'api_key_header', 'api_key_query',
                       'basic', 'bearer_static', 'oauth2_client_credentials',
                     ]).optional().default('none'),
  // credential_name references env vars only — no raw secret field exists here.
  credential_name:   z.string().max(64).regex(/^[A-Za-z0-9_-]*$/, 'credential_name must be alphanumeric/underscore/hyphen').optional(),
  auth_param_name:   z.string().max(64).optional(),
  timeout_seconds:   z.number().int().min(1).max(15).optional().default(10),
  response_mappings: z.string().max(4000).optional(),   // JSON array text, parsed by the proxy
  branches:          z.record(z.string().max(24), nodeId).refine(
                       b => Object.keys(b).length >= 1,
                       'rest_api node requires at least one branch'
                     ),
});

// ── Phase 5 emergency-scenario node types ─────────────────────────────────────
// Connection fields deliberately reuse existing ref names (branches / next /
// true_node / false_node) so refsOf() and the canvas port strategies work
// with zero changes — see nodeTypes/registry.js.

// Coerce empty string / null / 0 → undefined so draft nodes with no
// config selected yet pass validation. The positive-integer constraint
// still applies when a value IS present.
const optionalConfigId = z.preprocess(
  v => (v === '' || v === null || v === 0 ? undefined : v),
  z.number().int().positive().optional()
);

// Branch target — accepts empty string (unconnected port on a draft canvas)
// as well as a valid node ID. The graph-structure validator checks
// connectivity separately; Zod only needs to accept the shape.
const branchTarget = z.string().max(64);

const ErsRingAllNodeSchema = z.object({
  type:                 z.literal('ers_ring_all'),
  ers_configuration_id: optionalConfigId,
  tier:                 z.enum(['primary', 'secondary']).default('primary'),
  ring_timeout_seconds: z.number().int().min(10).max(7200).optional(),
});

const ErsOverflowCheckNodeSchema = z.object({
  type:                 z.literal('ers_overflow_check'),
  ers_configuration_id: optionalConfigId,
  // Branches: keys are 'primary'|'secondary'|'full'; values may be '' while
  // the user is still wiring the canvas (validated for connectivity at publish).
  branches:             z.record(z.string().max(16), branchTarget).optional().default({}),
});

const ErsOverflowWaitNodeSchema = z.object({
  type:                 z.literal('ers_overflow_wait'),
  ers_configuration_id: optionalConfigId,
  hold_source_type:     z.enum(['tts', 'audio']).optional().default('tts'),
  hold_prompt_text:     z.string().max(1000).optional(),
  hold_audio_url:       localAudioUrl.optional(),
  max_wait_seconds:     z.number().int().min(10).max(3600).optional().default(300),
  next:                 nodeId,
});

const EnsBlastRecordNodeSchema = z.object({
  type:                     z.literal('ens_blast_record'),
  ens_configuration_id:     optionalConfigId,
  pin_prompt_source_type:   z.enum(['tts', 'audio']).optional().default('tts'),
  pin_prompt_audio_url:     localAudioUrl.optional(),
  pin_prompt_text:          z.string().max(1000).optional(),
  record_prompt_source_type: z.enum(['tts', 'audio']).optional().default('tts'),
  record_prompt_audio_url:  localAudioUrl.optional(),
  record_prompt_text:       z.string().max(1000).optional(),
  max_record_seconds:       z.number().int().min(5).max(300).optional().default(120),
  silence_threshold:        z.number().int().min(10).max(2000).optional().default(500),
  silence_hits:             z.number().int().min(1).max(10).optional().default(3),
  next:                     nodeId,
});

const EnsPlaybackNodeSchema = z.object({
  type:     z.literal('ens_playback'),
  branches: z.record(z.string(), nodeId).optional(),
});

// ── Discriminated union — validates any node by its type field ────────────────
//
// All members MUST be plain ZodObject instances.
// ZodEffects (from .refine() on the outer object) causes a TypeError during
// discriminatedUnion construction in Zod 3.x:
//   "Cannot read properties of undefined (reading 'type')"
//
// Two exports:
//   AnyNodeSchemaDraft — shape + field validation only; no cross-field rules.
//                        Used by DraftGraphSchema (autosave) so the designer
//                        can persist intermediate edit states.
//   AnyNodeSchema      — adds cross-field semantic validation via superRefine.
//                        Used by validateGraph and publishFlow.

// Base fields available on EVERY node type (Genericity Rule). Purely cosmetic
// authoring/display metadata — never read by the Lua/XML generator and never
// affecting call execution. Merged into every node schema via .extend() below
// so the field is explicitly accepted and length-bounded (not relying on
// implicit strip-mode / raw-graph persistence).
const BASE_NODE_FIELDS = {
  description: z.string().max(500).optional(),
  // Administrator's node name (canvas title, destination lists). Cosmetic: never
  // read by the Lua/XML generators. Without it the save step dropped the name.
  nickname:    z.string().max(200).optional(),
};

// Queue Eligibility decision node (Phase 2). Fixed outcome branch set; branches
// map outcome keys → target node ids (validated like other branch nodes).
const QueueEligibilityNodeSchema = z.object({
  type:            z.literal('queue_eligibility'),
  queue:           z.string().min(1).max(255),
  timeout_seconds: z.number().int().min(1).max(15).optional(),
  // Optional queue-full limit: callers already waiting ≥ this → QUEUE_FULL. 0 = off.
  max_waiting:     z.number().int().min(0).max(1000).optional(),
  branches:        z.record(z.string(), nodeId),
});

// Queue Wait — bounded pre-transfer eligibility wait (Phase 1). Reuses the same
// read-only eligibility endpoint as queue_eligibility at runtime; this schema
// only validates the node's own config. queue is REQUIRED (never inherited);
// max_wait_seconds is a positive bounded deadline; timing fields are bounded
// server-side (not UI-only). Cross-field source_type↔asset rules in superRefine.
const QueueWaitNodeSchema = z.object({
  type:                      z.literal('queue_wait'),
  queue:                     z.string().min(1).max(255),
  max_wait_seconds:          z.number().int().min(5).max(3600),
  recheck_interval_seconds:  z.number().int().min(1).max(60).optional(),
  check_timeout_seconds:     z.number().int().min(1).max(15).optional(),
  hold_source_type:          z.enum(['none', 'audio', 'tts']).optional(),
  hold_audio_url:            localAudioUrl.optional(),
  hold_prompt_text:          z.string().max(1000).optional(),
  announcement_source_type:  z.enum(['none', 'audio', 'tts']).optional(),
  announcement_audio_url:    localAudioUrl.optional(),
  announcement_text:         z.string().max(1000).optional(),
  announcement_every_seconds: z.number().int().min(0).max(3600).optional(),
  // Per-reason business policy. Recoverable reasons: wait|overflow. Structural
  // reasons: error|overflow (never "wait" — a missing/empty queue can't resolve).
  // All optional: an absent field means legacy/default behavior (see Lua + docs).
  policy_no_available_agents: z.enum(['wait', 'overflow']).optional(),
  policy_all_agents_paused:   z.enum(['wait', 'overflow']).optional(),
  policy_no_agents_logged_in: z.enum(['wait', 'overflow']).optional(),
  policy_no_members:          z.enum(['error', 'overflow']).optional(),
  policy_queue_not_found:     z.enum(['error', 'overflow']).optional(),
  // Queue-full limit + policy (absent policy with a limit set = overflow).
  max_waiting:                z.number().int().min(0).max(1000).optional(),
  policy_queue_full:          z.enum(['overflow', 'wait']).optional(),
  branches:                  z.record(z.string(), nodeId),
});

// Check opening hours (M4c). schedule_id is an fs-cc schedule id; optional in a
// draft (dropped on the canvas before a schedule is picked) and required at
// validate/publish (nodeRules). Exits are a fixed set; an unset holiday exit uses
// closed and an unset cant_check exit uses open (graph validator warns on no open).
export const BUSINESS_HOURS_EXITS = ['open', 'closed', 'holiday', 'cant_check'];
const BusinessHoursNodeSchema = z.object({
  type:        z.literal('business_hours'),
  schedule_id: optionalConfigId,
  branches:    z.record(z.enum(BUSINESS_HOURS_EXITS), nodeId).optional().default({}),
});

export const AnyNodeSchemaDraft = z.discriminatedUnion('type', [
  PlayNodeSchema.extend(BASE_NODE_FIELDS),          // ZodObject ✓
  SayNodeSchema.extend(BASE_NODE_FIELDS),           // ZodObject ✓
  GatherNodeSchema.extend(BASE_NODE_FIELDS),        // ZodObject ✓  (refine is on the branches field, not the outer object)
  GotoNodeSchema.extend(BASE_NODE_FIELDS),          // ZodObject ✓
  EnsNodeSchema.extend(BASE_NODE_FIELDS),           // ZodObject ✓
  ErsNodeSchema.extend(BASE_NODE_FIELDS),           // ZodObject ✓
  HangupNodeSchema.extend(BASE_NODE_FIELDS),        // ZodObject ✓
  ConditionNodeSchema.extend(BASE_NODE_FIELDS),     // ZodObject ✓
  RecordMessageNodeSchema.extend(BASE_NODE_FIELDS), // ZodObject ✓
  SetVariableNodeSchema.extend(BASE_NODE_FIELDS),   // ZodObject ✓
  TransferNodeSchema.extend(BASE_NODE_FIELDS),      // ZodObject ✓
  WebhookNodeSchema.extend(BASE_NODE_FIELDS),       // ZodObject ✓
  RestApiNodeSchema.extend(BASE_NODE_FIELDS),        // ZodObject ✓
  ErsRingAllNodeSchema.extend(BASE_NODE_FIELDS),        // ZodObject ✓
  ErsOverflowCheckNodeSchema.extend(BASE_NODE_FIELDS),  // ZodObject ✓  (refine is on the branches field)
  ErsOverflowWaitNodeSchema.extend(BASE_NODE_FIELDS),   // ZodObject ✓
  EnsBlastRecordNodeSchema.extend(BASE_NODE_FIELDS),    // ZodObject ✓
  EnsPlaybackNodeSchema.extend(BASE_NODE_FIELDS),       // ZodObject ✓
  QueueEligibilityNodeSchema.extend(BASE_NODE_FIELDS),  // ZodObject ✓
  QueueWaitNodeSchema.extend(BASE_NODE_FIELDS),         // ZodObject ✓
  BusinessHoursNodeSchema.extend(BASE_NODE_FIELDS),     // ZodObject ✓
]);

// Publish-time rules for values that reach SIPCommunication commands. These are not in
// the per-type schemas, so a draft that breaks them still saves and the designer shows
// the error at Validate / Publish. Kept as narrow as the risk: anything that could work
// before still publishes, except protected variable names (transfer steps: transferRules).
// Already-published flows are listed by scripts/ivr-compat-report.js; Deploy of such a
// version reports these rules as warnings instead (validateGraph alreadyPublished).

function checkSecurityRules(node, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  const writes = [];
  if (node.type === 'set_variable') writes.push(['variable', node.variable]);
  if (node.type === 'gather') writes.push(['variable_name', node.variable_name]);
  if (node.type === 'record_message') writes.push(['variable_name', node.variable_name]);
  if (node.type === 'rest_api' && node.response_mappings) {
    let mappings;
    try { mappings = JSON.parse(node.response_mappings); } catch { mappings = null; }
    if (Array.isArray(mappings)) {
      for (const m of mappings) if (m && typeof m.variable_name === 'string') writes.push(['response_mappings', m.variable_name]);
    }
  }
  for (const [field, name] of writes) {
    if (name !== undefined && isProtectedVarName(name)) {
      issue(field, `"${name}" is a protected channel variable (SIPCommunication runs its value as a command, or it is the call UUID) — choose another name`);
    }
  }
  // Transfer steps: see transferRules (PR-C), applied in nodeRules so Deploy refuses them too.
}

// The same rules as plain messages, for the compatibility report on stored flows.
export function nodeSecurityIssues(node) {
  const out = [];
  checkSecurityRules(node || {}, { addIssue: ({ path, message }) => out.push(`${path?.[0] ?? 'node'}: ${message}`) });
  return out;
}

// The per-node rules that applied before the security rules above. A version published
// earlier passed these, so Deploy re-checks it with them (see validateGraph).
function nodeRules(node, ctx) {
  // PR-C: a transfer step that is not one plain number is refused at Validate, Publish AND
  // Deploy (an already-published one too: the lab inventory of 2027-01-02 found none).
  transferRules(node, (path, message) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message }));
  if (node.type === 'gather') {
    const minD = node.min_digits ?? 1;
    const maxD = node.max_digits ?? 1;
    if (minD > maxD) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `min_digits (${minD}) must not exceed max_digits (${maxD})`,
      });
    }
    // Reporting labels: the category must produce a usable key, and every labelled
    // key must be an option of this node.
    if (node.report_category !== undefined && node.report_category.trim() !== ''
        && reportCategoryKey(node.report_category) === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['report_category'], message: 'category needs at least one letter a-z or digit' });
    }
    for (const key of Object.keys(node.report_labels ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(node.branches ?? {}, key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['report_labels'], message: `label for key "${key}" has no matching option` });
      }
    }
    // R1 — explicit new-mode opt-in contract. The configurable retry model is
    // activated ONLY by max_attempts. If any configurable field is supplied
    // without max_attempts, fail loudly rather than silently falling back to
    // legacy (which would ignore those fields). Legacy fields are NOT listed
    // here, so a genuinely legacy node is unaffected.
    const configurableFields = [
      'retry_on_no_input', 'retry_on_invalid_length', 'retry_on_invalid_option',
      'no_input_source_type', 'no_input_text', 'no_input_audio_url',
      'invalid_length_source_type', 'invalid_length_text', 'invalid_length_audio_url',
      'invalid_option_source_type', 'invalid_option_text', 'invalid_option_audio_url',
      'max_attempts_exceeded_source_type', 'max_attempts_exceeded_text', 'max_attempts_exceeded_audio_url',
    ];
    if (node.max_attempts === undefined) {
      const present = configurableFields.filter(f => node[f] !== undefined);
      if (present.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `configurable retry fields (${present.join(', ')}) require max_attempts to be set — set max_attempts to enable configurable retry behavior, or remove these fields to use legacy Gather`,
        });
      }
    }
    // R2 — per-reason prompt slots: source=audio needs <slot>_audio_url (audio_file_id
    // is NOT accepted, as there is no runtime file_id → url resolution); source=tts
    // needs non-empty text; source=none (or unset) needs nothing. No hidden fallback.
    for (const slot of ['no_input', 'invalid_length', 'invalid_option', 'max_attempts_exceeded']) {
      const st = node[`${slot}_source_type`];
      if (st === 'audio' && (!node[`${slot}_audio_url`] || String(node[`${slot}_audio_url`]).trim() === '')) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${slot}_source_type=audio requires ${slot}_audio_url` });
      }
      if (st === 'tts' && (!node[`${slot}_text`] || String(node[`${slot}_text`]).trim() === '')) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${slot}_source_type=tts requires ${slot}_text` });
      }
    }
  }
  if (node.type === 'rest_api') {
    const at = node.auth_type ?? 'none';
    if (at !== 'none' && (!node.credential_name || node.credential_name.trim() === '')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `auth_type "${at}" requires credential_name (references backend env vars; never the raw secret)` });
    }
    if ((at === 'api_key_header' || at === 'api_key_query') && (!node.auth_param_name || node.auth_param_name.trim() === '')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `auth_type "${at}" requires auth_param_name (the header or query-param name for the API key)` });
    }
  }
  if (node.type === 'play') {
    const srcType = node.audio_source_type ?? 'url';
    if (srcType === 'url' && node.audio_file_id === undefined && node.audio_url === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'requires audio_file_id or audio_url when source type is static',
      });
    }
    if (srcType === 'variable' && !node.audio_variable) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'requires audio_variable (session variable name) when source type is dynamic',
      });
    }
  }
  if (
    node.type === 'ens' &&
    node.ens_configuration_id === undefined &&
    (node.ens_config_var === undefined || node.ens_config_var === '')
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'requires ens_configuration_id or ens_config_var',
    });
  }

  // Explicit source_type enforcement — source_type=audio requires audio_url;
  // source_type=tts requires non-empty text. No cross-type silent fallbacks.
  if (node.type === 'gather' || node.type === 'record_message') {
    const st = node.prompt_source_type ?? 'tts';
    if (st === 'audio' && !node.prompt_audio_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'prompt_source_type=audio requires prompt_audio_url' });
    }
  }
  if (node.type === 'ers_overflow_wait') {
    const st = node.hold_source_type ?? 'tts';
    if (st === 'audio' && !node.hold_audio_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'hold_source_type=audio requires hold_audio_url' });
    }
  }
  if (node.type === 'hangup') {
    const st = node.goodbye_source_type ?? 'none';
    if (st === 'audio' && !node.play_audio_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'goodbye_source_type=audio requires play_audio_url or play_audio_file_id' });
    }
    if (st === 'tts' && !node.goodbye_text) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'goodbye_source_type=tts requires goodbye_text' });
    }
  }
  if (node.type === 'queue_wait') {
    // Hold / announcement source must have the matching asset; and an
    // announcement source is pointless without a positive cadence.
    const hs = node.hold_source_type ?? 'none';
    if (hs === 'audio' && !node.hold_audio_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'hold_source_type=audio requires hold_audio_url' });
    }
    if (hs === 'tts' && (!node.hold_prompt_text || String(node.hold_prompt_text).trim() === '')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'hold_source_type=tts requires hold_prompt_text' });
    }
    const as = node.announcement_source_type ?? 'none';
    if (as === 'audio' && !node.announcement_audio_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'announcement_source_type=audio requires announcement_audio_url' });
    }
    if (as === 'tts' && (!node.announcement_text || String(node.announcement_text).trim() === '')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'announcement_source_type=tts requires announcement_text' });
    }
    if (as !== 'none' && !(node.announcement_every_seconds > 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an announcement source requires announcement_every_seconds > 0 (cadence)' });
    }
  }
  if (node.type === 'business_hours' && node.schedule_id === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schedule_id'], message: 'Check opening hours: choose a schedule' });
  }
  if (node.type === 'ens_blast_record') {
    const pinSt  = node.pin_prompt_source_type  ?? 'tts';
    const recSt  = node.record_prompt_source_type ?? 'tts';
    if (pinSt === 'audio' && !node.pin_prompt_audio_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'pin_prompt_source_type=audio requires pin_prompt_audio_url' });
    }
    if (recSt === 'audio' && !node.record_prompt_audio_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'record_prompt_source_type=audio requires record_prompt_audio_url' });
    }
  }
}

export const AnyNodeSchema = AnyNodeSchemaDraft.superRefine((node, ctx) => {
  checkSecurityRules(node, ctx);
  nodeRules(node, ctx);
});
export const PublishedNodeSchema = AnyNodeSchemaDraft.superRefine(nodeRules);

// ── Full graph schema (used for publish — requires ≥1 node) ──────────────────

const graphSchemaOf = (nodeSchema) => z.object({
  entry_node_id: nodeId,
  nodes:         z.record(nodeId, nodeSchema).refine(
    n => Object.keys(n).length >= 1,
    'graph must have at least one node'
  ),
}).refine(
  g => g.nodes[g.entry_node_id] !== undefined,
  { message: 'entry_node_id must reference an existing node', path: ['entry_node_id'] }
);
export const GraphSchema = graphSchemaOf(AnyNodeSchema);
export const PublishedGraphSchema = graphSchemaOf(PublishedNodeSchema);

// ── Draft graph schema (used for save — allows empty canvas) ─────────────────
// Accepts entry_node_id = '' and nodes = {} so the user can save after deleting
// all nodes without the backend rejecting an otherwise-valid empty draft.

export const DraftGraphSchema = z.object({
  entry_node_id: z.string().max(64),
  nodes:         z.record(z.string().max(64), AnyNodeSchemaDraft),
  _layout:   z.record(z.any()).optional(),  // per-node {x,y} — stored, restores canvas positions
  _viewport: z.object({ x: z.number(), y: z.number(), scale: z.number() }).optional(), // pan+zoom
}).passthrough();  // ignore any extra top-level keys the frontend might add

// ── Request body schemas ──────────────────────────────────────────────────────

export const CreateFlowSchema = z.object({
  name:            z.string().min(1).max(128).trim(),
  description:     z.string().max(1000).optional(),
  organization_id: z.number().int().positive().optional(),
});

export const UpdateFlowSchema = z.object({
  name:         z.string().min(1).max(128).trim().optional(),
  description:  z.string().max(1000).optional(),
  graph:        DraftGraphSchema.optional(),
  is_test_flow: z.boolean().optional(),
  // Draft conflict check (KF-26 follow-up): fingerprint of the draft the client last
  // loaded or saved (`draft_hash`). When sent, the save is refused with 409
  // DRAFT_CONFLICT if the stored draft has changed since. Optional: clients that do
  // not send it keep the previous behaviour.
  expected_draft_hash: z.string().regex(/^[0-9a-f]{32}$/, 'expected_draft_hash must be an md5 hex string').optional(),
});

export const PublishFlowSchema = z.object({
  change_notes: z.string().max(500).optional(),
  // KF-31: fingerprint of the draft the publishing tab shows. When sent, publish is
  // refused with 409 DRAFT_CONFLICT if the stored draft differs. Optional: clients
  // that do not send it keep the previous behaviour.
  expected_draft_hash: z.string().regex(/^[0-9a-f]{32}$/, 'expected_draft_hash must be an md5 hex string').optional(),
});

export const BindFlowSchema = z.object({
  emergency_number_id: z.number().int().positive(),
});

export const UnbindFlowSchema = z.object({
  emergency_number_id: z.number().int().positive(),
});

// PR-C transfer rules as plain messages, for the compatibility report on stored flows.
export function transferIssues(node) {
  const out = [];
  transferRules(node || {}, (path, message) => out.push(`${path}: ${message}`));
  return out;
}
