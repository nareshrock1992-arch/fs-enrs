import { describe, it, expect } from 'vitest';
import { inspectionStatus, findingLabel, numberLabel, ownerCounts } from '../platform/config/inspectionView.js';

const complete = (unsafe) => ({ complete: true, incompleteReasons: [], summary: { unsafe, byOwner: { sample: 91, customer: 12, 'enrs-legacy': 1 } } });

describe('dialplan inspection — plain words, never over-claiming', () => {
  it('complete with unsafe entries → red, explains remediation comes later', () => {
    expect(inspectionStatus(complete(5))).toMatchObject({ tone: 'bad', title: '5 unsafe entries reachable' });
  });

  it('"no unsafe entries" only when the inspection is complete', () => {
    expect(inspectionStatus(complete(0))).toMatchObject({ tone: 'ok', title: 'No unsafe entries reachable' });
    const incomplete = { complete: false, incompleteReasons: [{ code: 'esl_unavailable' }], summary: { unsafe: 0 } };
    const s = inspectionStatus(incomplete);
    expect(s).toMatchObject({ tone: 'bad', title: 'Inspection incomplete' });
    expect(s.detail).toMatch(/No result can be given/);
    expect(s.title).not.toMatch(/No unsafe/);
  });

  it('not yet inspected', () => {
    expect(inspectionStatus(null)).toMatchObject({ tone: 'warn', title: 'Not inspected yet' });
  });

  it('finding labels separate ownership from safety', () => {
    expect(findingLabel({ severity: 'unsafe', owner: 'sample', classes: ['call_listening'], applications: ['eavesdrop'] }))
      .toBe('FreeSWITCH sample · call listening (eavesdrop)');
    expect(findingLabel({ severity: 'unreachable', owner: 'customer', classes: ['call_takeover'], applications: ['intercept'] }))
      .toBe('Customer · call takeover (intercept) — not reached from SIP phones or trunks (other entry points not checked)');
    expect(findingLabel({ severity: 'indirect', owner: 'customer', via: { entry: 'spy', context: 'default' } }))
      .toBe('Customer · leads to unsafe entry "spy" (default)');
    expect(findingLabel({ severity: 'unverified', owner: 'customer', script: 'x.lua' })).toBe('Customer · script not verifiable (x.lua)');
  });

  it('numbers and owner counts', () => {
    // admin form since R1 lab UAT N5 (was the raw regex)
    expect(numberLabel(['^779$', '^88(\\d{4})$|^\\*0(.*)$'])).toBe('779 · 88XXXX or *0<anything>');
    expect(numberLabel([])).toBe('—');
    expect(ownerCounts(complete(0))).toEqual([
      { owner: 'FreeSWITCH sample', count: 91 }, { owner: 'Customer', count: 12 }, { owner: 'FS-ENRS (legacy, unmarked)', count: 1 }]);
  });
});
