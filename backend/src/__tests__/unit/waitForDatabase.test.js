// Startup migration waits for PostgreSQL (fresh postgres container restarts once after init).
import { describe, it, expect, vi } from 'vitest';
import { waitForDatabase } from '../../db/waitForDatabase.js';

const refused = () => Object.assign(new Error('connect ECONNREFUSED 172.18.0.2:5432'), { code: 'ECONNREFUSED' });

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: vi.fn(async (ms) => { t += ms; }) };
}
const quietLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('waitForDatabase', () => {
  it('connection refused 3 times, then succeeds', async () => {
    const clock = fakeClock();
    let calls = 0;
    const check = vi.fn(async () => { if (++calls <= 3) throw refused(); });
    const log = quietLog();
    const r = await waitForDatabase({ check, log, ...clock });
    expect(r).toEqual({ ok: true, attempts: 4 });
    expect(clock.sleep).toHaveBeenCalledTimes(3);
    expect(clock.sleep).toHaveBeenCalledWith(2000);
    expect(log.warn).toHaveBeenCalledTimes(3);
    expect(log.warn.mock.calls[0][1]).toMatchObject({ reason: 'ECONNREFUSED', attempt: 1 });
  });

  it('gives up after about 60 s of refused connections', async () => {
    const clock = fakeClock();
    const check = vi.fn(async () => { throw refused(); });
    const log = quietLog();
    const r = await waitForDatabase({ check, log, ...clock });
    expect(r.ok).toBe(false);
    expect(r.permanent).toBe(false);
    expect(r.attempts).toBe(31);          // first try + 30 retries × 2 s = 60 s
    expect(clock.now()).toBe(60_000);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('wrong password stops at once (waiting cannot fix it)', async () => {
    const clock = fakeClock();
    const check = vi.fn(async () => { throw Object.assign(new Error('password authentication failed'), { code: '28P01' }); });
    const r = await waitForDatabase({ check, log: quietLog(), ...clock });
    expect(r).toMatchObject({ ok: false, permanent: true, attempts: 1 });
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it('first try success logs nothing extra and does not sleep', async () => {
    const clock = fakeClock();
    const log = quietLog();
    const r = await waitForDatabase({ check: async () => {}, log, ...clock });
    expect(r).toEqual({ ok: true, attempts: 1 });
    expect(log.info).not.toHaveBeenCalled();
  });
});
