import { z } from 'zod';
import { query } from '../db/pool.js';
import { guardedQuery } from '../services/mediaDependencyService.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { withoutPin, clearLockouts } from '../services/pinGuard.js';
import { syncScheduleUsage } from '../services/scheduleUsageSync.js';
import { effectiveTenantId, requireTenantForWrite } from '../middleware/tenantScope.js';

const emptyToNull = z.preprocess(v => (v === '' ? null : v), z.string().nullable().optional());
// W0 PR-A: a service PIN is 4–12 digits (callers enter it on a phone keypad). Blank / null = keep the current PIN.
const pinField = z.preprocess(v => (v === '' ? null : v),
  z.string().regex(/^\d{4,12}$/, 'PIN must be 4 to 12 digits').nullable().optional());
const intDef = (def, min = 0, max = 9999) => z.number().int().min(min).max(max).default(def);
const numDef = (def) => z.number().min(0).default(def);

// Accepts empty string or null as null; trims and validates allowed chars.
const gatewayOverride = z.preprocess(
  v => {
    if (v === '' || v === null || v === undefined) return null;
    return typeof v === 'string' ? v.trim() : v;
  },
  z.string().regex(/^[a-zA-Z0-9\-_.]+$/, 'Only letters, numbers, -, _, . allowed').max(255).nullable()
);

// Base object — used for partial() in updateConfiguration.
// Full schema adds cross-field refinements on top.
const EnsConfigBase = z.object({
  organization_id:           z.number().int().positive(),
  name:                      z.string().min(1).max(128),
  description:               emptyToNull,

  // Caller ID
  blast_clid:                emptyToNull,
  reply_clid:                emptyToNull,

  // Auth
  pin:                       pinField,

  // Campaign engine
  max_concurrent_calls:      intDef(30, 1),
  calls_per_second:          numDef(2.0),
  batch_size:                intDef(30, 1),
  retry_interval_sec:        intDef(60, 0),
  max_attempts:              intDef(3, 0, 10),
  campaign_timeout_min:      intDef(60, 1),
  recording_retention_hours: intDef(24, 1),
  retry_failed_only:         z.boolean().default(false),
  adaptive_throttling:       z.boolean().default(false),
  campaign_priority:         intDef(5, 1, 10),
  max_active_campaigns:      intDef(1, 1),

  // Gateway (stored as name string — FreeSWITCH uses sofia/gateway/<name>)
  sip_gateway:               emptyToNull,
  // Override: takes precedence over sip_gateway at dial time
  gateway_override:          gatewayOverride,

  // Routing policy (migration 034)
  routing_mode:    z.enum(['auto','internal_only','gateway_only']).default('auto'),
  dial_preference: z.enum(['extension_only','mobile_only','extension_mobile','mobile_extension']).default('extension_mobile'),
  fallback_mode:   z.enum(['none','extension_mobile','mobile_extension']).default('none'),
  skip_behavior:   z.enum(['skip','fail','warn']).default('skip'),

  // Mobile dialing rules (migration 035)
  allow_mobile:              z.boolean().default(true),
  mobile_normalize_enabled:  z.boolean().default(false),
  mobile_strip_leading_zero: z.boolean().default(false),
  mobile_prefix:             emptyToNull,
  mobile_suffix:             emptyToNull,

  // Extension dialing rules (migration 035)
  allow_extension:           z.boolean().default(true),
  ext_normalize_enabled:     z.boolean().default(false),
  ext_prefix:                emptyToNull,
  ext_suffix:                emptyToNull,

  // Messages — each announcement supports source_type: 'tts' | 'audio'
  no_pending_source_type:    z.enum(['tts', 'audio']).default('tts'),
  no_pending_msg:            emptyToNull,
  no_pending_audio_url:      emptyToNull,

  expiry_source_type:        z.enum(['tts', 'audio']).default('tts'),
  expiry_announcement:       emptyToNull,
  expiry_audio_url:          emptyToNull,

  unauthorized_source_type:  z.enum(['tts', 'audio']).default('tts'),
  unauthorized_msg:          emptyToNull,
  unauthorized_audio_url:    emptyToNull,

  // Destinations (junction references)
  group_ids:                 z.array(z.number().int().positive()).default([]),
  contact_ids:               z.array(z.number().int().positive()).default([]),

  is_active: z.boolean().default(true),

  // When to call (migration 052, M4c): 'any' = at once (default, as before);
  // 'hours' = calls and retries wait for the opening hours of fs-cc schedule_id.
  // Phone-triggered (emergency) blasts always call at once (campaignEngine).
  call_window: z.enum(['any', 'hours']).default('any'),
  schedule_id: z.number().int().positive().nullable().optional(),
});

// 'hours' needs a schedule. On update, schedule_id is only accepted together with
// call_window so the pair is always written together.
function refineCallWindow(d, ctx) {
  if (d.call_window === 'hours' && !d.schedule_id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schedule_id'],
      message: 'Only during opening hours: choose a schedule.' });
  }
}

function refineAnnouncementSources(d, ctx) {
  const pairs = [
    { st: d.no_pending_source_type,   url: d.no_pending_audio_url,  label: 'No Pending Message' },
    { st: d.expiry_source_type,       url: d.expiry_audio_url,      label: 'Expiry Announcement' },
    { st: d.unauthorized_source_type, url: d.unauthorized_audio_url,label: 'Unauthorized Message' },
  ];
  for (const { st, url, label } of pairs) {
    if (st === 'audio' && !url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom,
        message: `${label}: an Audio File must be selected when source type is "audio".` });
    }
  }
}

// Full schema for CREATE (all fields present, cross-field rules apply)
const EnsConfigSchema = EnsConfigBase.superRefine((d, ctx) => {
  refineAnnouncementSources(d, ctx);
  refineCallWindow(d, ctx);
});

// ── Sync helpers ──────────────────────────────────────────────────────────────

async function syncGroups(configId, groupIds) {
  await query(`DELETE FROM ens_configuration_groups WHERE ens_configuration_id = $1`, [configId]);
  for (const gid of groupIds) {
    await query(
      `INSERT INTO ens_configuration_groups (ens_configuration_id, responder_group_id)
       VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [configId, gid]
    );
  }
}

async function syncContacts(configId, contactIds) {
  await query(`DELETE FROM ens_configuration_contacts WHERE ens_configuration_id = $1`, [configId]);
  for (const cid of contactIds) {
    await query(
      `INSERT INTO ens_configuration_contacts (ens_configuration_id, emergency_contact_id)
       VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [configId, cid]
    );
  }
}

async function loadMappings(configId) {
  const [{ rows: groups }, { rows: contacts }] = await Promise.all([
    query(
      `SELECT rg.id, rg.name, rg.organization_id,
              COUNT(m.id)::INT AS member_count
       FROM responder_groups rg
       JOIN ens_configuration_groups ecg ON ecg.responder_group_id = rg.id
       LEFT JOIN responder_group_members m ON m.responder_group_id = rg.id
       WHERE ecg.ens_configuration_id = $1
       GROUP BY rg.id
       ORDER BY rg.name`,
      [configId]
    ),
    query(
      `SELECT c.id, c.first_name, c.last_name, c.mobile_number, c.role
       FROM emergency_contacts c
       JOIN ens_configuration_contacts ecc ON ecc.emergency_contact_id = c.id
       WHERE ecc.ens_configuration_id = $1
       ORDER BY c.last_name, c.first_name`,
      [configId]
    ),
  ]);
  return { groups, contacts };
}

// ── List ─────────────────────────────────────────────────────────────────────

export const listConfigurations = asyncHandler(async (req, res) => {
  const page   = Math.max(1, Number(req.query.page)  || 1);
  const limit  = Math.min(200, Number(req.query.limit) || 50);
  const offset = (page - 1) * limit;
  const orgId  = req.query.organization_id || null;

  const { rows } = await query(
    `SELECT e.*, o.name AS organization_name,
       (SELECT COUNT(*) FROM ens_configuration_groups   WHERE ens_configuration_id = e.id)::INT AS group_count,
       (SELECT COUNT(*) FROM ens_configuration_contacts WHERE ens_configuration_id = e.id)::INT AS contact_count,
       (SELECT COUNT(*) FROM ens_campaigns c
        WHERE c.ens_configuration_id = e.id AND c.status IN ('queued','running'))::INT AS active_campaigns,
       COALESCE(
         (SELECT json_agg(json_build_object('number', en.number, 'service_name', en.service_name)
                          ORDER BY en.sort_order, en.number)
          FROM emergency_numbers en
          WHERE en.ens_configuration_id = e.id
            AND en.tenant_id IS NOT DISTINCT FROM e.tenant_id   -- F-3: only the number's own tenant's service
            AND en.deleted_at IS NULL
            AND en.is_active = true
            AND en.type = 'ENS'),
         '[]'::json
       ) AS bound_numbers
     FROM ens_configurations e
     LEFT JOIN organizations o ON o.id = e.organization_id
     WHERE e.deleted_at IS NULL
       AND ($4::int IS NULL OR e.tenant_id = $4)
       AND ($1::int IS NULL OR e.organization_id = $1)
     ORDER BY e.name
     LIMIT $2 OFFSET $3`,
    [orgId, limit, offset, effectiveTenantId(req)]
  );
  const { rows: cnt } = await query(
    `SELECT COUNT(*)::INT AS total FROM ens_configurations
     WHERE deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2) AND ($1::int IS NULL OR organization_id = $1)`,
    [orgId, effectiveTenantId(req)]
  );
  res.json({ configurations: rows.map(withoutPin), total: cnt[0].total, page, limit });
});

// ── Get ──────────────────────────────────────────────────────────────────────

export const getConfiguration = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT e.*, o.name AS organization_name
     FROM ens_configurations e
     LEFT JOIN organizations o ON o.id = e.organization_id
     WHERE e.id = $1 AND e.deleted_at IS NULL AND ($2::int IS NULL OR e.tenant_id = $2)`,
    [req.params.id, effectiveTenantId(req)]
  );
  if (!rows[0]) return res.status(404).json({ error: 'ENS configuration not found' });

  const mappings = await loadMappings(req.params.id);
  res.json({ ...withoutPin(rows[0]), ...mappings });
});

// ── Create ───────────────────────────────────────────────────────────────────

export const createConfiguration = asyncHandler(async (req, res) => {
  const d = EnsConfigSchema.parse(req.body);
  const tenantId = requireTenantForWrite(req);

  const { rows } = await guardedQuery([d.no_pending_audio_url, d.expiry_audio_url, d.unauthorized_audio_url])(
    `INSERT INTO ens_configurations (
       organization_id, tenant_id, name, description,
       blast_clid, reply_clid, pin,
       max_concurrent_calls, calls_per_second,
       batch_size, retry_interval_sec,
       max_attempts, campaign_timeout_min, recording_retention_hours,
       retry_failed_only, adaptive_throttling, campaign_priority, max_active_campaigns,
       sip_gateway, gateway_override,
       routing_mode, dial_preference, fallback_mode, skip_behavior,
       allow_mobile, mobile_normalize_enabled, mobile_strip_leading_zero, mobile_prefix, mobile_suffix,
       allow_extension, ext_normalize_enabled, ext_prefix, ext_suffix,
       no_pending_source_type, no_pending_msg, no_pending_audio_url,
       expiry_source_type, expiry_announcement, expiry_audio_url,
       unauthorized_source_type, unauthorized_msg, unauthorized_audio_url,
       is_active, call_window, schedule_id
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
       $19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,
       $34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45
     ) RETURNING *`,
    [
      d.organization_id, tenantId, d.name, d.description,
      d.blast_clid, d.reply_clid, d.pin,
      d.max_concurrent_calls, d.calls_per_second,
      d.batch_size, d.retry_interval_sec,
      d.max_attempts, d.campaign_timeout_min, d.recording_retention_hours,
      d.retry_failed_only, d.adaptive_throttling, d.campaign_priority, d.max_active_campaigns,
      d.sip_gateway, d.gateway_override,
      d.routing_mode, d.dial_preference, d.fallback_mode, d.skip_behavior,
      d.allow_mobile, d.mobile_normalize_enabled, d.mobile_strip_leading_zero,
      d.mobile_prefix, d.mobile_suffix,
      d.allow_extension, d.ext_normalize_enabled, d.ext_prefix, d.ext_suffix,
      d.no_pending_source_type, d.no_pending_msg, d.no_pending_audio_url,
      d.expiry_source_type, d.expiry_announcement, d.expiry_audio_url,
      d.unauthorized_source_type, d.unauthorized_msg, d.unauthorized_audio_url,
      d.is_active,
      d.call_window, d.call_window === 'hours' ? d.schedule_id : null,
    ]
  );
  const cfg = rows[0];

  await Promise.all([
    syncGroups(cfg.id, d.group_ids),
    syncContacts(cfg.id, d.contact_ids),
  ]);

  const mappings = await loadMappings(cfg.id);
  if (cfg.call_window === 'hours') syncScheduleUsage('ens_create');   // fail-soft, not awaited (M4c)
  res.status(201).json({ ...withoutPin(cfg), ...mappings });
});

// ── Update ───────────────────────────────────────────────────────────────────

export const updateConfiguration = asyncHandler(async (req, res) => {
  // Use the base schema for partial() so ZodEffects doesn't block it.
  // Then apply cross-field validation only for the announcement pairs that
  // are both present in this payload.
  const d = EnsConfigBase.partial().superRefine((data, ctx) => {
    refineAnnouncementSources(data, ctx);
    refineCallWindow(data, ctx);
    if (data.schedule_id !== undefined && data.call_window === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['call_window'],
        message: 'call_window is required when schedule_id is sent.' });
    }
  }).parse(req.body);
  // gateway_override uses direct assignment (not COALESCE) so administrators
  // can clear it by sending an empty string or null.  When the field is absent
  // from the request body entirely, fall back to the existing DB value.
  const gatewayOverrideInBody = Object.prototype.hasOwnProperty.call(req.body, 'gateway_override');

  const { rows } = await guardedQuery([d.no_pending_audio_url, d.expiry_audio_url, d.unauthorized_audio_url])(
    `UPDATE ens_configurations SET
       name                      = COALESCE($2,  name),
       description               = COALESCE($3,  description),
       blast_clid                = COALESCE($4,  blast_clid),
       reply_clid                = COALESCE($5,  reply_clid),
       pin                       = COALESCE($6,  pin),
       max_concurrent_calls      = COALESCE($7,  max_concurrent_calls),
       calls_per_second          = COALESCE($8,  calls_per_second),
       batch_size                = COALESCE($9,  batch_size),
       retry_interval_sec        = COALESCE($10, retry_interval_sec),
       max_attempts              = COALESCE($11, max_attempts),
       campaign_timeout_min      = COALESCE($12, campaign_timeout_min),
       recording_retention_hours = COALESCE($13, recording_retention_hours),
       retry_failed_only         = COALESCE($14, retry_failed_only),
       adaptive_throttling       = COALESCE($15, adaptive_throttling),
       campaign_priority         = COALESCE($16, campaign_priority),
       max_active_campaigns      = COALESCE($17, max_active_campaigns),
       sip_gateway               = COALESCE($18, sip_gateway),
       routing_mode              = COALESCE($19, routing_mode),
       dial_preference           = COALESCE($20, dial_preference),
       fallback_mode             = COALESCE($21, fallback_mode),
       skip_behavior             = COALESCE($22, skip_behavior),
       allow_mobile              = COALESCE($23, allow_mobile),
       mobile_normalize_enabled  = COALESCE($24, mobile_normalize_enabled),
       mobile_strip_leading_zero = COALESCE($25, mobile_strip_leading_zero),
       mobile_prefix             = COALESCE($26, mobile_prefix),
       mobile_suffix             = COALESCE($27, mobile_suffix),
       allow_extension           = COALESCE($28, allow_extension),
       ext_normalize_enabled     = COALESCE($29, ext_normalize_enabled),
       ext_prefix                = COALESCE($30, ext_prefix),
       ext_suffix                = COALESCE($31, ext_suffix),
       no_pending_msg            = COALESCE($32, no_pending_msg),
       expiry_announcement       = COALESCE($33, expiry_announcement),
       unauthorized_msg          = COALESCE($34, unauthorized_msg),
       no_pending_source_type    = COALESCE($35, no_pending_source_type),
       no_pending_audio_url      = COALESCE($36, no_pending_audio_url),
       expiry_source_type        = COALESCE($37, expiry_source_type),
       expiry_audio_url          = COALESCE($38, expiry_audio_url),
       unauthorized_source_type  = COALESCE($39, unauthorized_source_type),
       unauthorized_audio_url    = COALESCE($40, unauthorized_audio_url),
       is_active                 = COALESCE($41, is_active),
       gateway_override          = CASE WHEN $42::boolean THEN $43 ELSE gateway_override END,
       tenant_id                 = COALESCE(tenant_id, $44),
       call_window               = COALESCE($45::varchar, call_window),
       schedule_id               = CASE WHEN $45::varchar IS NULL THEN schedule_id
                                        WHEN $45::varchar = 'hours' THEN $46::int ELSE NULL END,
       updated_at                = now()
     WHERE id = $1 AND deleted_at IS NULL AND ($44::int IS NULL OR tenant_id = $44) RETURNING *`,
    [
      req.params.id,
      d.name, d.description,
      d.blast_clid, d.reply_clid, d.pin,
      d.max_concurrent_calls, d.calls_per_second,
      d.batch_size, d.retry_interval_sec,
      d.max_attempts, d.campaign_timeout_min, d.recording_retention_hours,
      d.retry_failed_only, d.adaptive_throttling, d.campaign_priority, d.max_active_campaigns,
      d.sip_gateway,
      d.routing_mode, d.dial_preference, d.fallback_mode, d.skip_behavior,
      d.allow_mobile, d.mobile_normalize_enabled, d.mobile_strip_leading_zero,
      d.mobile_prefix, d.mobile_suffix,
      d.allow_extension, d.ext_normalize_enabled, d.ext_prefix, d.ext_suffix,
      d.no_pending_msg, d.expiry_announcement, d.unauthorized_msg,
      d.no_pending_source_type, d.no_pending_audio_url,
      d.expiry_source_type, d.expiry_audio_url,
      d.unauthorized_source_type, d.unauthorized_audio_url,
      d.is_active,
      gatewayOverrideInBody,   // $42 — boolean: was the key present in req.body?
      d.gateway_override,      // $43 — the validated value (null when cleared)
      effectiveTenantId(req),  // $44
      d.call_window ?? null,   // $45 — 'any' | 'hours' | null (unchanged)
      d.call_window === 'hours' ? d.schedule_id : null,  // $46
    ]
  );
  if (!rows[0]) return res.status(404).json({ error: 'ENS configuration not found' });

  const updates = [];
  if (d.group_ids   !== undefined) updates.push(syncGroups(req.params.id, d.group_ids));
  if (d.contact_ids !== undefined) updates.push(syncContacts(req.params.id, d.contact_ids));
  await Promise.all(updates);

  const mappings = await loadMappings(req.params.id);
  // The window, schedule or name may have changed: resend the usage list (M4c).
  if (d.call_window !== undefined || rows[0].call_window === 'hours') syncScheduleUsage('ens_update');
  res.json({ ...withoutPin(rows[0]), ...mappings });
});

// ── Toggle / Delete ───────────────────────────────────────────────────────────

export const toggleActive = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `UPDATE ens_configurations SET is_active = NOT is_active, updated_at = now()
     WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2) RETURNING id, is_active`,
    [req.params.id, effectiveTenantId(req)]
  );
  if (!rows[0]) return res.status(404).json({ error: 'ENS configuration not found' });
  res.json(rows[0]);
});

export const deleteConfiguration = asyncHandler(async (req, res) => {
  const { rowCount } = await query(
    `UPDATE ens_configurations SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2)`,
    [req.params.id, effectiveTenantId(req)]
  );
  if (!rowCount) return res.status(404).json({ error: 'ENS configuration not found' });
  syncScheduleUsage('ens_delete');   // fail-soft, not awaited (M4c)
  res.status(204).end();
});

// ── Notifications (legacy) ─────────────────────────────────────────────────

export const listNotifications = asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT n.*, e.name AS ens_name
     FROM ens_notifications n
     JOIN ens_configurations e ON e.id = n.ens_configuration_id
     WHERE n.deleted_at IS NULL AND ($3::int IS NULL OR e.tenant_id = $3)
     ORDER BY n.created_at DESC
     LIMIT $1 OFFSET $2`,
    [
      Number(req.query.limit) || 50,
      ((Number(req.query.page) || 1) - 1) * (Number(req.query.limit) || 50),
      effectiveTenantId(req),
    ]
  );
  res.json(rows);
});

export const createNotification = asyncHandler(async (req, res) => {
  const { ens_configuration_id, recording_reference, triggered_via = 'API' } = req.body;

  // Verify the referenced ENS config belongs to the caller's tenant.
  const tenantId = effectiveTenantId(req);
  const { rows: [cfg] } = await query(
    `SELECT id FROM ens_configurations
     WHERE id = $1 AND deleted_at IS NULL
       AND ($2::int IS NULL OR tenant_id = $2)`,
    [ens_configuration_id, tenantId]
  );
  if (!cfg) return res.status(404).json({ error: 'ENS configuration not found' });

  const { rows: tgt } = await query(
    `SELECT COUNT(DISTINCT c.id)::INT AS total
     FROM emergency_contacts c
     WHERE c.deleted_at IS NULL AND c.is_active = true AND (
       c.id IN (SELECT emergency_contact_id FROM ens_configuration_contacts WHERE ens_configuration_id = $1)
       OR c.id IN (
         SELECT rgm.emergency_contact_id FROM responder_group_members rgm
         JOIN ens_configuration_groups ecg ON ecg.responder_group_id = rgm.responder_group_id
         WHERE ecg.ens_configuration_id = $1
       )
     )`,
    [ens_configuration_id]
  );

  const { rows } = await query(
    `INSERT INTO ens_notifications
       (ens_configuration_id, triggered_by_user_id, triggered_via,
        recording_reference, status, total_targets)
     VALUES ($1,$2,$3,$4,'PENDING',$5) RETURNING *`,
    [ens_configuration_id, req.user?.id, triggered_via, recording_reference, tgt[0].total]
  );

  res.status(201).json(rows[0]);
});

// ── PIN lockouts (W0 PR-A) ───────────────────────────────────────────────────

// POST /api/v1/ens/configurations/:id/pin-lockouts/clear — Super Admin only (route). Clears every wrong-PIN count
// and lockout of this service; audited. Tenant from the record (SUPER_ADMIN rule), scoped while a tenant is selected.
export const clearPinLockouts = asyncHandler(async (req, res) => {
  const { rows: [cfg] } = await query(
    `SELECT id, tenant_id FROM ens_configurations
      WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR tenant_id = $2)`,
    [req.params.id, effectiveTenantId(req)]
  );
  if (!cfg) return res.status(404).json({ error: 'ENS configuration not found' });
  const cleared = await clearLockouts({ serviceType: 'ENS', configurationId: cfg.id, tenantId: cfg.tenant_id, userId: req.user.id });
  res.json({ ok: true, cleared });
});
