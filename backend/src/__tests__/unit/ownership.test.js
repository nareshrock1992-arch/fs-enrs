// R1 T1/T2 — dialplan ownership model, stock sample catalog and security tags.
// Decisions 1, 2, 5, 6; R1 review §10.1/§10.2. Pure tests: no FreeSWITCH, no DB, no files written.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { parse } from '../../../platform/configuration/parsers/DialplanParser.js';
import {
  OWNER, formatMarker, parseMarker, bodyOf, classifyFile, classifyEntry, isDialplanPath, readOnlyError,
} from '../../../platform/configuration/ownership/ownership.js';
import { entrySignature, isStockEntry, matchStockFile } from '../../../platform/configuration/catalogs/freeswitchSampleCatalog.js';
import { STOCK_FILES } from '../../../platform/configuration/catalogs/freeswitchSampleData.js';
import { securityClassOf, isScriptApplication, securityApplicationNames } from '../../../platform/configuration/catalogs/dialplanCatalog.js';

const STOCK_DEFAULT = readFileSync(new URL('../fixtures/dialplan/stock-default.xml', import.meta.url), 'utf8');
const enabledExts = (xml, ctx = 'default') =>
  parse(xml, { contextName: ctx }).nodes.filter((n) => n.type === 'extension' && n.enabled !== false);
const ext = (name, expression, apps, field = 'destination_number') => ({
  type: 'extension', name, enabled: true,
  conditions: [{ field, expression, actions: apps.map((a) => ({ application: a, data: '' })), antiActions: [] }],
});

describe('ownership marker', () => {
  const body = '<include>\n  <extension name="enrs_policy_x"><condition field="destination_number" expression="^x$"/></extension>\n</include>';
  const marked = `${formatMarker({ kind: 'policy', version: '7', generated: '2026-11-28T00:00:00Z', body })}\n${body}`;

  it('round-trips and verifies its checksum', () => {
    const m = parseMarker(marked);
    expect(m).toMatchObject({ owner: 'fs-enrs', kind: 'policy', version: '7', checksumValid: true });
    expect(bodyOf(marked)).toBe(body);
  });

  it('a hand edit after generation is drift (checksum invalid)', () => {
    const edited = marked.replace('^x$', '^y$');
    expect(parseMarker(edited).checksumValid).toBe(false);
  });

  it('a marker that is not the first comment is ignored (cannot be smuggled into a customer file)', () => {
    expect(parseMarker(`<include>\n<!-- x -->\n${marked}`)).toBeNull();
    expect(parseMarker('<include></include>')).toBeNull();
  });

  it('an XML declaration before the marker is allowed', () => {
    expect(parseMarker(`<?xml version="1.0"?>\n${marked}`)?.owner).toBe('fs-enrs');
  });
});

describe('classifyFile — default is customer; only a valid FS-ENRS marker is writable', () => {
  it('valid FS-ENRS marker → enrs, writable', () => {
    const body = '<include></include>';
    const c = classifyFile('/etc/fs/dialplan/default/enrs_routes.xml',
      `${formatMarker({ kind: 'internal', version: '1', generated: 't', body })}\n${body}`);
    expect(c).toMatchObject({ owner: OWNER.ENRS, writable: true });
  });

  it('FS-ENRS marker with a bad checksum → not writable (drift)', () => {
    const body = '<include></include>';
    const c = classifyFile('/x/dialplan/default/enrs_routes.xml',
      `${formatMarker({ kind: 'internal', version: '1', generated: 't', body })}\n<include><extension name="hand"/></include>`);
    expect(c).toMatchObject({ owner: OWNER.ENRS, writable: false, drift: true });
  });

  it('FS-CC marker → fscc, never writable by FS-ENRS', () => {
    const body = '<include></include>';
    const c = classifyFile('/x/dialplan/default/fscc_queues.xml',
      `${formatMarker({ owner: 'fs-cc', kind: 'queue', version: '1', generated: 't', body })}\n${body}`);
    expect(c).toMatchObject({ owner: OWNER.FSCC, writable: false });
  });

  it('callcenter.conf.xml → FS-CC by path (decision 6)', () => {
    expect(classifyFile('C:\\fs\\conf\\autoload_configs\\callcenter.conf.xml', '<configuration/>'))
      .toMatchObject({ owner: OWNER.FSCC, writable: false });
  });

  it('legacy enrs_ivr.xml → enrs-legacy, NOT writable (stays operational through its own pipeline)', () => {
    expect(classifyFile('/x/dialplan/default/enrs_ivr.xml', '<include/>'))
      .toMatchObject({ owner: OWNER.ENRS_LEGACY, writable: false });
  });

  it('gateway file of a known FS-ENRS gateway → enrs-legacy, not writable; unknown gateway → customer', () => {
    const ctx = { gatewayNames: new Set(['avaya']) };
    expect(classifyFile('/x/sip_profiles/external/avaya.xml', '<include/>', ctx)).toMatchObject({ owner: OWNER.ENRS_LEGACY, writable: false });
    expect(classifyFile('/x/sip_profiles/external/carrier.xml', '<include/>', ctx)).toMatchObject({ owner: OWNER.CUSTOMER, writable: false });
  });

  it('stock sample file with identical entries → sample; same name but edited → customer (based on sample)', () => {
    const key = 'dialplan/default/00_pizza_demo.xml';
    const stockEntries = STOCK_FILES[key].map(([name, conds, apps]) => ({
      name, conditions: conds.map(([field, expression], i) => ({
        field, expression, actions: i === 0 ? apps.map((a) => ({ application: a })) : [], antiActions: [],
      })),
    }));
    expect(classifyFile(`/x/${key}`, '<include/>', { entries: stockEntries })).toMatchObject({ owner: OWNER.SAMPLE, writable: false });
    const edited = [{ ...stockEntries[0], name: 'pizza_demo_custom' }];
    expect(classifyFile(`/x/${key}`, '<include/>', { entries: edited })).toMatchObject({ owner: OWNER.CUSTOMER, writable: false });
  });

  it('stock default.xml with a customer addition → customer (only whole-file matches are sample)', () => {
    const c = classifyFile('/x/dialplan/default.xml', STOCK_DEFAULT, { entries: enabledExts(STOCK_DEFAULT) });
    expect(c.owner).toBe(OWNER.CUSTOMER);           // default.xml is not a catalogued stock FILE
    expect(c.writable).toBe(false);
  });

  it('unknown file → customer, not writable', () => {
    expect(classifyFile('/x/dialplan/default/7350.xml', '<include/>')).toMatchObject({ owner: OWNER.CUSTOMER, writable: false });
  });

  it('isDialplanPath', () => {
    expect(isDialplanPath('/opt/fs/etc/freeswitch/dialplan/default.xml')).toBe(true);
    expect(isDialplanPath('C:\\fs\\dialplan\\public\\x.xml')).toBe(true);
    expect(isDialplanPath('/opt/fs/etc/freeswitch/vars.xml')).toBe(false);
  });

  it('refusal error is 403 READ_ONLY_CUSTOMER_FILE with a plain message', () => {
    const err = readOnlyError('/opt/fs/dialplan/default.xml', { owner: OWNER.SAMPLE });
    expect(err).toMatchObject({ status: 403, code: 'READ_ONLY_CUSTOMER_FILE' });
    expect(err.message).toMatch(/^dialplan\/default\.xml is a FreeSWITCH sample dialplan file and is view-only/);
  });
});

describe('classifyEntry — live entries', () => {
  it('stock eavesdrop entries are recognised as FreeSWITCH sample by full signature', () => {
    const spy = enabledExts(STOCK_DEFAULT).filter((e) => e.name === 'eavesdrop');
    expect(spy).toHaveLength(2);
    for (const e of spy) expect(classifyEntry(e, { context: 'default' }).owner).toBe(OWNER.SAMPLE);
  });

  it('same name and number but a different application → customer (never by name/number alone)', () => {
    const lookalike = ext('eavesdrop', '^779$', ['bridge']);
    expect(classifyEntry(lookalike, { context: 'default' }).owner).toBe(OWNER.CUSTOMER);
  });

  it('enrs_* counts as managed only when FS-ENRS generated it', () => {
    const ivr = ext('enrs_ivr_1234', '^1234$', ['lua']);
    expect(classifyEntry(ivr, { generatedNames: new Set(['enrs_ivr_1234']) }).owner).toBe(OWNER.ENRS_LEGACY);
    const fake = classifyEntry(ext('enrs_ivr_9999', '^9999$', ['eavesdrop']), { generatedNames: new Set(['enrs_ivr_1234']) });
    expect(fake.owner).toBe(OWNER.CUSTOMER);
    expect(fake.flags).toContain('unverified-managed-name');
  });

  it('fscc_* without FS-CC confirmation → customer with flag', () => {
    const c = classifyEntry(ext('fscc_q1', '^7350$', ['callcenter']));
    expect(c).toMatchObject({ owner: OWNER.CUSTOMER, flags: ['unverified-managed-name'] });
  });

  it('signatures are context-aware', () => {
    const spy = enabledExts(STOCK_DEFAULT).find((e) => e.name === 'eavesdrop');
    expect(isStockEntry(spy, 'default')).toBe(true);
    expect(isStockEntry(spy, 'public')).toBe(false);     // stock public has no eavesdrop entry
    expect(entrySignature(spy)).toContain('eavesdrop');
  });

  it('matchStockFile ignores names that are not stock files', () => {
    expect(matchStockFile('/x/dialplan/default/7350.xml', [])).toBeNull();
  });
});

describe('security tags (detection only)', () => {
  it('listening and takeover applications', () => {
    expect(securityClassOf('eavesdrop')).toMatchObject({ class: 'call_listening' });
    expect(securityClassOf('intercept')).toMatchObject({ class: 'call_takeover' });
    expect(securityClassOf('three_way')).toMatchObject({ class: 'call_takeover' });
    expect(securityClassOf('bridge')).toBeNull();
    expect(securityApplicationNames().sort()).toEqual(['eavesdrop', 'intercept', 'three_way']);
  });

  it('script applications are recognised (their actions are invisible to the dialplan)', () => {
    for (const a of ['lua', 'javascript', 'python', 'perl', 'system']) expect(isScriptApplication(a)).toBe(true);
    expect(isScriptApplication('playback')).toBe(false);
  });
});
