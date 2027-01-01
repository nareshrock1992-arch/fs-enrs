// PBX REL-1 — "Test a number" explanation builder and server-number extraction.
// The inspection comes from the REAL DialplanInspector over a fake FreeSWITCH (read commands only), so the routing
// fields it adds (conditions, actions, continue) are covered together with the explanation.
import { describe, it, expect, vi } from 'vitest';
import { DialplanInspector, assertAllowedCommand } from '../../../platform/configuration/inspector/DialplanInspector.js';
import {
  explainNumber, serverNumbers, literalNumber, routeInContext, routingGaps, registryItem, destinationOf, describeActions, normalizeNumber, NUMBER_RE,
} from '../../services/pbx/numberRouting.js';

const FLOW_1222 = 'd7397d3e-41ff-4f58-b87f-48598d828cc1';
const FLOW_7661 = '11111111-2222-3333-4444-555555555555';
const ivrEntry = (n, uuid) => `<extension name="enrs_ivr_${n}" continue="false"><condition field="destination_number" expression="^${n}$">` +
  `<action application="set" data="enrs_flow_uuid=${uuid}"/><action application="lua" data="ivr_executor.lua"/></condition></extension>`;

const DEFAULT_CTX = [
  // stock-like entry that depends on call variables, before everything else
  '<extension name="unloop"><condition field="${unroll_loops}" expression="^true$"/><condition field="${sip_looped_call}" expression="^true$"><action application="deflect" data="${destination_number}"/></condition></extension>',
  '<extension name="set_vars" continue="true"><condition field="destination_number" expression="^(\\d+)$"><action application="set" data="x=1"/></condition></extension>',
  '<extension name="office_hours"><condition wday="2-6" hour="9-17"/><condition field="destination_number" expression="^5000$"><action application="transfer" data="1000 XML default"/></condition></extension>',
  '<extension name="shadow_1333"><condition field="destination_number" expression="^1333$"><action application="bridge" data="sofia/gateway/carrier1/1333"/></condition></extension>',
  ivrEntry('1222', FLOW_1222),
  ivrEntry('7661', 'ffffffff-0000-0000-0000-000000000000'), // deployed with an older flow
  ivrEntry('1333', FLOW_1222),
  '<extension name="old_fax"><condition field="destination_number" expression="^\\+966114102999$"><action application="bridge" data="{sip_auth_password=s3cret-pw}sofia/gateway/carrier1/2999"/></condition></extension>',
  '<extension name="local_phones"><condition field="destination_number" expression="^(10[0-9][0-9])$"><action application="bridge" data="user/$1@${domain_name}"/></condition></extension>',
].join('');

const SECTION = `<document><section name="dialplan"><context name="default">${DEFAULT_CTX}</context></section></document>`;
const ANSWERS = {
  'xml_locate dialplan': SECTION,
  'sofia xmlstatus': '<profiles></profiles>',
  'xml_locate directory': '<document><variable name="user_context" value="default"/></document>',
  'module_exists mod_xml_curl': 'false',
  'module_exists mod_xml_ldap': 'false',
  'module_exists mod_xml_scgi': 'false',
  'module_exists mod_xml_radius': 'false',
  'xml_locate configuration configuration name lua.conf': "can't find anything",
};

async function inspect(answers = ANSWERS) {
  const sent = [];
  const command = vi.fn(async (cmd) => { sent.push(cmd); assertAllowedCommand(cmd); return answers[cmd] ?? ''; });
  const inspector = new DialplanInspector({
    command,
    loadGeneratedNames: async () => new Set(['enrs_ivr_1222', 'enrs_ivr_7661', 'enrs_ivr_1333']),
  });
  return { inspection: await inspector.inspect({ routing: true }), sent };
}

const reg = (over = {}) => ({
  ...registryItem({ id: 1, number: '1222', type: 'IVR', description: 'Medical emergency', is_active: true, tenant_id: 2,
    tenant_name: 'ZZ Hospital', ivr_flow_id: 10, ivr_name: 'ERS 1222', flow_uuid: FLOW_1222, ...over }),
  flowUuid: over.flow_uuid ?? FLOW_1222, version: 3,
});
const text = (r) => r.steps.map((s) => s.text).join('\n');

describe('inspector routing view', () => {
  it('routing:true adds conditions, actions and continue; the default output is unchanged', async () => {
    const { inspection } = await inspect();
    const e = inspection.contexts[0].entries.find((x) => x.name === 'enrs_ivr_1222');
    expect(e.conditions).toEqual([{ field: 'destination_number', expression: '^1222$', break: null }]);
    expect(e.actions.map((a) => a.application)).toEqual(['set', 'lua']);
    const plain = await new DialplanInspector({ command: async (c) => ANSWERS[c] ?? '' }).inspect();
    expect(plain.contexts[0].entries[0]).not.toHaveProperty('conditions');
    expect(plain.contexts[0].entries[0]).not.toHaveProperty('actions');
  });
});

describe('explainNumber', () => {
  it('IVR number: registry → FS-ENRS rule → the IVR and its version; caveat for the call-dependent rule', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: true });
    expect(r.verdict).toBe('ok');
    expect(r.found).toBe(true);
    expect(text(r)).toMatch(/set up on the platform for ZZ Hospital: calls go to IVR “ERS 1222”/);
    expect(text(r)).toMatch(/“set_vars” looks at the call first and lets it continue/);
    expect(text(r)).toMatch(/FreeSWITCH finds the rule “enrs_ivr_1222” in its call rules for “default”; FS-ENRS created it/);
    expect(text(r)).toMatch(/The IVR “ERS 1222” \(published version 3\) answers the call/);
    expect(r.determinate).toBe(false);
    expect(r.notices.join(' ')).toMatch(/depend on the call itself.*“unloop”/);
    expect(r.summary).toBe('Calls to 1222 go to IVR “ERS 1222”.');
    expect(JSON.stringify(r)).not.toMatch(/<extension|<condition|destination_number/);
  });

  it('deployed rule starts another IVR → out of date, deploy again', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '7661', registry: reg({ number: '7661', flow_uuid: FLOW_7661 }), inspection, platform: true });
    expect(r.verdict).toBe('out_of_date');
    expect(r.notices.join(' ')).toMatch(/Deploy again/);
  });

  it('ENS number with no rule on the server → not routed', async () => {
    const { inspection } = await inspect();
    const registry = registryItem({ id: 2, number: '7700', type: 'ENS', is_active: true, tenant_id: 2, ens_configuration_id: 5, ens_name: 'Fire evacuation' });
    const r = explainNumber({ number: '7700', registry, inspection, platform: false });
    expect(r.verdict).toBe('not_routed');
    expect(text(r)).toMatch(/calls go to ENS broadcast “Fire evacuation”/);
    expect(text(r)).toMatch(/FreeSWITCH has no rule for this number/);
  });

  it('ERS number answered first by a server rule: Super Admin sees the rule, a tenant admin only that another rule answers', async () => {
    const { inspection } = await inspect();
    const registry = { ...registryItem({ id: 3, number: '1333', type: 'ERS', is_active: true, tenant_id: 2, ers_configuration_id: 7, ers_name: 'Fire response' }) };
    const sa = explainNumber({ number: '1333', registry, inspection, platform: true });
    expect(sa.verdict).toBe('shadowed');
    expect(text(sa)).toMatch(/rule “shadow_1333”.*set up by someone directly on the server/);
    expect(text(sa)).toMatch(/sends the call out through trunk “carrier1”/);
    const ta = explainNumber({ number: '1333', registry, inspection, platform: false });
    expect(ta.verdict).toBe('shadowed');
    expect(JSON.stringify(ta)).not.toMatch(/shadow_1333|carrier1|unloop|default”/);
    expect(text(ta)).toMatch(/Another rule on the phone system answers this number first/);
  });

  it('server-only number (Super Admin): read-only, no dial-string secrets', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '+966114102999', inspection, platform: true });
    expect(r.verdict).toBe('server');
    expect(r.found).toBe(true);
    expect(text(r)).toMatch(/“old_fax”.*read-only here/);
    expect(JSON.stringify(r)).not.toContain('s3cret-pw');
  });

  it('pattern rule: a local phone number is explained through the pattern entry', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '1017', inspection, platform: true });
    expect(r.verdict).toBe('server');
    expect(text(r)).toMatch(/“local_phones”/);
    expect(text(r)).toMatch(/rings phone \$1|connects the call/);
  });

  it('unknown number: not found', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '9999', inspection, platform: true });
    expect(r.verdict).toBe('not_found');
    expect(r.found).toBe(false);
    expect(r.summary).toMatch(/not set up on the platform, and no rule/);
  });

  it('tenant admin, number not theirs → not set up for your organisation, nothing else', () => {
    const r = explainNumber({ number: '1222', registry: null, inspection: null, platform: false });
    expect(r).toMatchObject({ found: false, verdict: 'not_found', summary: 'This number is not set up for your organisation.', steps: [] });
  });

  it('FreeSWITCH down → registry answer only, "unchecked"', () => {
    const r = explainNumber({ number: '1222', registry: reg(), inspection: null, inspectorError: 'FreeSWITCH is not reachable', platform: true });
    expect(r.verdict).toBe('unchecked');
    expect(r.determinate).toBe(false);
    expect(r.notices[0]).toMatch(/could not be checked right now \(FreeSWITCH is not reachable\)/);
    expect(text(r)).toMatch(/calls go to IVR “ERS 1222”/);
  });

  it('undetermined: a call-dependent rule in front of the number → not determinate, path shown when it does not apply', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '5000', inspection, platform: true });
    expect(r.determinate).toBe(false);
    expect(r.notices.join(' ')).toMatch(/“office_hours”/);
    expect(r.verdict).toBe('not_found');
  });

  it('inactive and incomplete registry rows get a plain notice', async () => {
    const { inspection } = await inspect();
    const off = explainNumber({ number: '1222', registry: reg({ is_active: false }), inspection, platform: true });
    expect(off.notices.join(' ')).toMatch(/switched off/);
    const gone = registryItem({ id: 4, number: '4444', type: 'ERS', is_active: true, tenant_id: 2, ers_configuration_id: 9, ers_name: null });
    expect(gone.status).toBe('incomplete');
    expect(explainNumber({ number: '4444', registry: gone, inspection, platform: true }).notices.join(' ')).toMatch(/no longer exists/);
  });

  it('script-safety gaps (scripts not readable) do not make a routing answer uncertain', () => {
    const inspection = { complete: false, contexts: [], incompleteReasons: [
      { code: 'script_unverified', detail: 'x' }, { code: 'unsafe_text_unverified', detail: 'y' }] };
    expect(routingGaps(inspection)).toEqual([]);
    expect(routingGaps({ incompleteReasons: [{ code: 'xml_binding_active', detail: 'z' }] })).toHaveLength(1);
    const r = explainNumber({ number: '9', inspection, platform: true });
    expect(r.determinate).toBe(true);
    expect(r.notices).toEqual([]);
  });

  it('incomplete inspection → not determinate; tenant admin gets no server details', async () => {
    const { inspection } = await inspect({ ...ANSWERS, 'module_exists mod_xml_curl': 'true' });
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: false });
    expect(r.determinate).toBe(false);
    expect(r.notices.join(' ')).toMatch(/was not complete, so the real path may differ/);
    expect(r.notices.join(' ')).not.toMatch(/mod_xml_curl/);
  });
});

describe('serverNumbers', () => {
  it('lists literal numbers of entries the platform does not own; skips registry numbers and platform entries; counts patterns', async () => {
    const { inspection } = await inspect();
    const { items, patterns } = serverNumbers(inspection, new Set(['1333']));
    expect(items.map((i) => i.number)).toEqual(['5000', '+966114102999']);
    expect(items.every((i) => i.managedBy === 'server' && i.status === 'read-only' && i.tenant === null)).toBe(true);
    expect(items.find((i) => i.number === '+966114102999')).toMatchObject({ label: 'old_fax', serverOwner: 'customer', destination: { kind: 'SERVER' } });
    expect(patterns).toBe(2); // set_vars ^(\d+)$ and local_phones
  });

  it('only read-only commands were sent', async () => {
    const { sent } = await inspect();
    expect(sent.every((c) => /^(xml_locate|sofia xmlstatus|module_exists)/.test(c))).toBe(true);
  });
});

describe('helpers', () => {
  it.each([
    ['^1222$', '1222'], ['^\\+966114102999$', '+966114102999'], ['^\\*98$', '*98'], ['^#1$', '#1'],
    ['^(10[0-9][0-9])$', null], ['1222', null], ['^12.2$', null], ['^$', null], [null, null],
  ])('literalNumber(%s) → %s', (expr, out) => expect(literalNumber(expr)).toBe(out));

  it('number input: formatting removed, then digits / + / * / # only', () => {
    expect(normalizeNumber(' +966 11 (410)-2000 ')).toBe('+966114102000');
    expect(NUMBER_RE.test('+966114102000')).toBe(true);
    for (const bad of ['', 'abc', '12;rm', '1'.repeat(33), '++1', '1+2']) expect(NUMBER_RE.test(bad)).toBe(false);
  });

  it('destinationOf: names per kind; a missing configuration has no name', () => {
    expect(destinationOf({ type: 'ERS', ers_configuration_id: 3, ers_name: 'A' })).toEqual({ kind: 'ERS', id: 3, name: 'A' });
    expect(destinationOf({ type: 'REJOIN', ers_configuration_id: 3, ers_name: 'A' })).toEqual({ kind: 'REJOIN', id: 3, name: 'A' });
    expect(destinationOf({ type: 'ENS', ens_configuration_id: null })).toEqual({ kind: 'ENS', id: null, name: null });
  });

  it('describeActions uses plain words and never repeats raw dial strings', () => {
    expect(describeActions([{ application: 'answer' }, { application: 'bridge', data: '{sip_auth_password=x}sofia/gateway/gw1/123' }]))
      .toEqual(['sends the call out through trunk “gw1”']);
    expect(describeActions([{ application: 'transfer', data: '1000 XML default' }])).toEqual(['passes the call on to 1000']);
    expect(describeActions([{ application: 'lua', data: 'ivr_executor.lua' }])).toEqual(['runs the FS-ENRS IVR']);
  });

  it('routeInContext: continue=true entries are kept, the walk stops at the first final entry', () => {
    const e = (name, expr, cont) => ({ name, continue: cont ? 'true' : null, conditions: [{ field: 'destination_number', expression: expr }] });
    const r = routeInContext([e('a', '^\\d+$', true), e('b', '^12$'), e('c', '^12$')], '12');
    expect(r.matches.map((x) => x.name)).toEqual(['a', 'b']);
    expect(r.final.name).toBe('b');
  });
});
