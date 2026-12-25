// 0c (owner decision C-D2): the generated executor takes the internal API key from FreeSWITCH's environment
// (FS_INTERNAL_KEY) at call time, like the ENS/ERS scripts. Run against the REAL generated executor (Fengari).
import { describe, it, expect } from 'vitest';
import { runExecutor } from './executorHarness.js';

const graph = { entry_node_id: 'bye', nodes: { bye: { type: 'hangup' } } };
const internal = (httpLog) => httpLog.filter(h => h.url.includes('/api/v1/internal'));

describe('executor: internal key from the FreeSWITCH environment', () => {
  it('every internal request carries the key FreeSWITCH has', () => {
    const { httpLog } = runExecutor({ graph, vars: { destination_number: '2222' }, internalKey: 'key-from-fs-env' });
    expect(internal(httpLog).length).toBeGreaterThan(0);
    for (const h of internal(httpLog)) expect(h.cmd).toContain('X-Internal-Key: key-from-fs-env');
  });

  it('FreeSWITCH without the key: one ERR log line per call, no secret; requests go out with an empty key as before', () => {
    const { httpLog, logs } = runExecutor({ graph, vars: { destination_number: '2222' }, internalKey: null });
    for (const h of internal(httpLog)) expect(h.cmd).toMatch(/X-Internal-Key: ["']/);
    // The harness hands dot-syntax consoleLog arguments over shifted (see executorHarness): the message is the
    // first entry here; the ERR level is pinned by the golden test on the generated text.
    const hits = logs.filter(l => l.some(x => String(x).includes('FS_INTERNAL_KEY is not set')));
    expect(hits).toHaveLength(1);
    expect(hits[0].join(' ')).toContain('[ivr_executor] FS_INTERNAL_KEY is not set in the FreeSWITCH environment');
  });

  it('with the key set there is no such log line', () => {
    const { logs } = runExecutor({ graph, vars: { destination_number: '2222' }, internalKey: 'key-from-fs-env' });
    expect(logs.some(l => l.some(x => String(x).includes('FS_INTERNAL_KEY is not set')))).toBe(false);
  });
});
