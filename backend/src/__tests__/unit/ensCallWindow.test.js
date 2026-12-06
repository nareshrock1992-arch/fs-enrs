/**
 * ENS "When to call" (M4c) — engine gate. fs-cc is mocked at the fsccClient boundary,
 * the database with an ordered query mock (same scaffolding as campaignEngineTts).
 *   - 'any' campaigns and phone-triggered (emergency) blasts: never asked, dial as before
 *   - 'hours' + open: dial; closed/holiday: wait (queued stays queued; running defers
 *     every due call and retry to next_change, or +15 min); fs-cc error: dial (fail open)
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

vi.mock('../../services/piperClient.js', () => {
  class PiperError extends Error {}
  return { synthesize: vi.fn(), PiperError, PiperUnavailableError: PiperError, PiperTimeoutError: PiperError };
});
vi.mock('../../config/fsConfig.js', () => ({ fsConfig: { recordingDir: '/var/lib/freeswitch/recordings' } }));
vi.mock('../../db/pool.js',                () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../services/eslService.js',    () => ({ originateCampaignCall: vi.fn() }));
vi.mock('../../services/socketService.js', () => ({ emitInternal: vi.fn() }));
vi.mock('../../services/eventTenant.js',   () => ({ campaignTenant: vi.fn(async () => 10) }));
vi.mock('../../infrastructure/index.js',   () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../config/index.js', () => ({
  config: {
    freeswitch: { defaultGateway: 'default', ttsEngine: 'flite|kal' },
    esl:        { domain: '127.0.0.1' },
    piper:      { url: 'http://127.0.0.1:5002', defaultVoice: 'v', timeoutMs: 30000, sampleRate: 8000 },
  },
}));
vi.mock('../../services/fsccClient.js', () => {
  class FsccUnavailableError extends Error { constructor(r) { super(r); this.reason = r; this.code = 'FSCC_UNAVAILABLE'; } }
  return { scheduleStatus: vi.fn(), FsccUnavailableError };
});

import { query } from '../../db/pool.js';
import { originateCampaignCall } from '../../services/eslService.js';
import { logger } from '../../infrastructure/index.js';

let processCampaign, stopEngine, cw, fscc;
beforeAll(async () => {
  const engine = await import('../../services/campaignEngine.js');
  processCampaign = engine.processCampaign;
  stopEngine = engine.stopEngine;
  cw = await import('../../services/ensCallWindow.js');
  fscc = await import('../../services/fsccClient.js');
});

const BASE = {
  id: 'c-1', ens_configuration_id: 4, status: 'running', triggered_via: 'UI',
  campaign_timeout_min: null, started_at: null, max_concurrent: 5, calls_per_second: 1,
  adaptive_throttling: false, batch_size: 10, sip_caller_id: '5000', peak_concurrent: 0,
  campaign_priority: 0, recording_file: '/recordings/blast.wav', message_audio_url: null, message_text: null,
};
const HOURS = { call_window: 'hours', schedule_id: 3 };
const DEST = { id: 99, phone_number: '0501234567', contact_name: 'T', attempt_count: 1, max_attempts: 3, gateway_name: 'gw1' };
const NEXT = new Date(Date.now() + 8 * 3600_000);

// Running campaign: counts, claim, dialing_count++, call_uuid assign.
function queueDial() {
  query
    .mockResolvedValueOnce({ rows: [{ dialing: 0, ready: 1, pending: 0 }] })
    .mockResolvedValueOnce({ rows: [DEST] })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] });
}
const sqlCalls = () => query.mock.calls.map(c => c[0].replace(/\s+/g, ' '));

beforeEach(() => {
  vi.clearAllMocks();
  query.mockReset();
  stopEngine();
  cw._resetCallWindowCache();
  originateCampaignCall.mockResolvedValue(undefined);
});

describe('isHoursGated', () => {
  it('only non-phone campaigns with call_window hours and a schedule', () => {
    expect(cw.isHoursGated({ ...BASE })).toBe(false);                                       // 'any' (no column)
    expect(cw.isHoursGated({ ...BASE, call_window: 'any', schedule_id: 3 })).toBe(false);
    expect(cw.isHoursGated({ ...BASE, ...HOURS })).toBe(true);
    expect(cw.isHoursGated({ ...BASE, ...HOURS, triggered_via: 'PHONE' })).toBe(false);     // emergency blast
    expect(cw.isHoursGated({ ...BASE, call_window: 'hours', schedule_id: null })).toBe(false);
    for (const via of ['UI', 'API', 'SCHEDULE']) expect(cw.isHoursGated({ ...BASE, ...HOURS, triggered_via: via })).toBe(true);
  });
});

describe('checkCallWindow', () => {
  it('open → dial', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'open', next_change: NEXT });
    expect(await cw.checkCallWindow({ ...BASE, ...HOURS })).toEqual({ dial: true, state: 'open' });
  });

  it('closed → wait until next_change', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'closed', next_change: NEXT });
    const r = await cw.checkCallWindow({ ...BASE, ...HOURS });
    expect(r.dial).toBe(false);
    expect(r.until.getTime()).toBe(NEXT.getTime());
  });

  it('holiday without next_change → wait 15 minutes', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'holiday', next_change: null });
    const now = Date.now();
    const r = await cw.checkCallWindow({ ...BASE, ...HOURS }, now);
    expect(r).toMatchObject({ dial: false, state: 'holiday' });
    expect(r.until.getTime()).toBe(now + 15 * 60_000);
  });

  it('fs-cc error → dial anyway (fail open) and log', async () => {
    fscc.scheduleStatus.mockRejectedValue(new fscc.FsccUnavailableError('timeout'));
    expect(await cw.checkCallWindow({ ...BASE, ...HOURS })).toEqual({ dial: true, state: 'unknown' });
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(logger.warn.mock.calls[0])).toContain('fail open');
  });

  it('answers are cached (the 1 s tick does not call fs-cc every second)', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'closed', next_change: NEXT });
    const now = Date.now();
    await cw.checkCallWindow({ ...BASE, ...HOURS }, now);
    await cw.checkCallWindow({ ...BASE, ...HOURS }, now + 1000);
    expect(fscc.scheduleStatus).toHaveBeenCalledTimes(1);
    await cw.checkCallWindow({ ...BASE, ...HOURS }, now + 61_000);                   // re-checked within a minute
    expect(fscc.scheduleStatus).toHaveBeenCalledTimes(2);
  });
});

describe('attachCallWindows (engine tick)', () => {
  it("copies call_window/schedule_id only from 'hours' configurations", async () => {
    const engine = await import('../../services/campaignEngine.js');
    query.mockResolvedValueOnce({ rows: [{ id: 4, call_window: 'hours', schedule_id: 3 }] });
    const cs = [{ id: 'a', ens_configuration_id: 4 }, { id: 'b', ens_configuration_id: 5 }];
    await engine.attachCallWindows(cs);
    expect(cs[0]).toMatchObject({ call_window: 'hours', schedule_id: 3 });
    expect(cs[1]).not.toHaveProperty('call_window');
    expect(query.mock.calls[0][1]).toEqual([[4, 5]]);
  });

  it('lookup failure (migration 052 not applied) → nothing gated, engine keeps running', async () => {
    const engine = await import('../../services/campaignEngine.js');
    query.mockRejectedValueOnce(new Error('column "call_window" does not exist'));
    const cs = [{ id: 'a', ens_configuration_id: 4 }];
    await expect(engine.attachCallWindows(cs)).resolves.toBeUndefined();
    expect(cs[0]).not.toHaveProperty('call_window');
  });

  it('no campaigns → no query', async () => {
    const engine = await import('../../services/campaignEngine.js');
    await engine.attachCallWindows([]);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('processCampaign with "When to call"', () => {
  it("'any' campaign: fs-cc never asked, dials exactly as before", async () => {
    queueDial();
    await processCampaign({ ...BASE });
    expect(fscc.scheduleStatus).not.toHaveBeenCalled();
    expect(originateCampaignCall).toHaveBeenCalledOnce();
    expect(sqlCalls()).toHaveLength(4);
  });

  it('phone-triggered (emergency) blast with an hours config: never asked, dials at once', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'closed', next_change: NEXT });
    queueDial();
    await processCampaign({ ...BASE, ...HOURS, triggered_via: 'PHONE' });
    expect(fscc.scheduleStatus).not.toHaveBeenCalled();
    expect(originateCampaignCall).toHaveBeenCalledOnce();
  });

  it('hours + open: dials', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'open', next_change: NEXT });
    queueDial();
    await processCampaign({ ...BASE, ...HOURS });
    expect(originateCampaignCall).toHaveBeenCalledOnce();
  });

  it('hours + closed, not started: stays queued — no query, no call, timeout clock not started', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'closed', next_change: NEXT });
    await processCampaign({ ...BASE, ...HOURS, status: 'queued' });
    expect(query).not.toHaveBeenCalled();
    expect(originateCampaignCall).not.toHaveBeenCalled();
  });

  it('hours + holiday, running: due calls and retries deferred to next_change, nothing dialled', async () => {
    fscc.scheduleStatus.mockResolvedValue({ id: 3, state: 'holiday', next_change: NEXT });
    query
      .mockResolvedValueOnce({ rows: [{ dialing: 0, ready: 2, pending: 1 }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 2 });
    await processCampaign({ ...BASE, ...HOURS });
    expect(originateCampaignCall).not.toHaveBeenCalled();
    const [, defer] = query.mock.calls;
    expect(defer[0].replace(/\s+/g, ' ')).toContain("SET next_attempt_at = $2");
    expect(defer[0].replace(/\s+/g, ' ')).toContain("status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= now())");
    expect(defer[1]).toEqual(['c-1', NEXT]);
    expect(sqlCalls().some(s => s.includes("SET status = 'dialing'"))).toBe(false);   // no claim
  });

  it('hours + fs-cc unreachable: dials anyway (fail open)', async () => {
    fscc.scheduleStatus.mockRejectedValue(new fscc.FsccUnavailableError('network'));
    queueDial();
    await processCampaign({ ...BASE, ...HOURS });
    expect(originateCampaignCall).toHaveBeenCalledOnce();
  });
});
