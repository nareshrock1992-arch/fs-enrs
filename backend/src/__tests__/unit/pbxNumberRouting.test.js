// PBX REL-1 — "Test a number" explanation builder and server-number extraction.
// The inspection comes from the REAL DialplanInspector over a fake FreeSWITCH (read commands only), so the routing
// fields it adds (conditions, actions, anti-actions, continue) are covered together with the explanation.
import { describe, it, expect, vi } from 'vitest';
import { DialplanInspector, assertAllowedCommand } from '../../../platform/configuration/inspector/DialplanInspector.js';
import {
  explainNumber, serverNumbers, literalNumber, routeInContext, routingGaps, registryItem, destinationOf, describeActions,
  normalizeNumber, NUMBER_RE, platformHandoff, startContexts,
} from '../../services/pbx/numberRouting.js';

const FLOW_1222 = 'd7397d3e-41ff-4f58-b87f-48598d828cc1';
const FLOW_7661 = '11111111-2222-3333-4444-555555555555';
const ivrEntry = (n, uuid) => `<extension name="enrs_ivr_${n}" continue="false"><condition field="destination_number" expression="^${n}$">` +
  `<action application="set" data="enrs_flow_uuid=${uuid}"/><action application="lua" data="ivr_executor.lua"/></condition></extension>`;
const ext = (name, expr, actions, attrs = '') => `<extension name="${name}"${attrs}><condition field="destination_number" expression="${expr}">${actions}</condition></extension>`;
const act = (app, data) => `<action application="${app}" data="${data}"/>`;

const DEFAULT_CTX = [
  // stock loop guard: only acts on a call that loops back into itself — not a caveat
  '<extension name="unloop"><condition field="${unroll_loops}" expression="^true$"/><condition field="${sip_looped_call}" expression="^true$"><action application="deflect" data="${destination_number}"/></condition></extension>',
  // stock-like continuing entries that only set variables — not caveats
  '<extension name="tod_example" continue="true"><condition wday="2-6" hour="9-18"><action application="set" data="open=true"/></condition></extension>',
  ext('set_vars', '^(\\d+)$', act('set', 'x=1'), ' continue="true"'),
  // a time-dependent rule that does something: a caveat for 5000
  '<extension name="office_hours"><condition wday="2-6" hour="9-17"/><condition field="destination_number" expression="^5000$"><action application="transfer" data="1000 XML default"/></condition></extension>',
  ext('shadow_1333', '^1333$', act('bridge', 'sofia/gateway/carrier1/1333')),
  ivrEntry('1222', FLOW_1222),
  ivrEntry('7661', 'ffffffff-0000-0000-0000-000000000000'), // deployed with an older flow
  ivrEntry('1333', FLOW_1222),
  // hand-written FS-ENRS rules (docs/10_CONFIGURATION_GUIDE.md): the platform's own scripts, full path on purpose
  ext('ers_main_gate', '^4222$', act('lua', '/usr/share/freeswitch/scripts/ers_conference_bridge.lua')),
  ext('ens_blast', '^4333$', act('lua', 'ens_blast_trigger.lua')),
  ext('ers_rejoin', '^4912$', act('lua', 'ers_conference_bridge.lua rejoin')),
  // an old IVR rule FS-ENRS no longer lists as generated (number switched off)
  ivrEntry('4444', FLOW_1222),
  // alias: 2222 is passed on to 1222 in the same context (followed)
  ext('alias_2222', '^2222$', act('transfer', '1222 XML default')),
  // dynamic transfer (not followed)
  ext('dyn_3333', '^3333$', act('transfer', '${target} XML default')),
  // anti-action: a failed condition that runs something — a caveat
  '<extension name="night_mode"><condition field="${night}" expression="^on$"><action application="set" data="y=1"/><anti-action application="bridge" data="user/1000"/></condition></extension>',
  // continuing rule that already handles the call for 6000
  ext('record_6000', '^6000$', act('bridge', 'user/1001'), ' continue="true"'),
  ext('final_6000', '^6000$', act('voicemail', 'default 1001')),
  // PCRE-only expression: cannot be read exactly in JavaScript — a caveat for every number
  ext('pcre_rule', '\\A7000\\z', act('hangup', '')),
  // match without actions does not stop the search
  ext('empty_8000', '^8000$', ''),
  ext('real_8000', '^8000$', act('playback', 'x.wav')),
  ext('old_fax', '^\\+966114102999$', act('bridge', '{sip_auth_password=s3cret-pw}sofia/gateway/carrier1/2999')),
  ext('local_phones', '^(10[0-9][0-9])$', act('bridge', 'user/$1@${domain_name}')),
].join('');
const PUBLIC_CTX = ext('did_main', '^\\+966114102000$', act('transfer', '1222 XML default'));

const section = (def = DEFAULT_CTX) =>
  `<document><section name="dialplan"><context name="default">${def}</context><context name="public">${PUBLIC_CTX}</context></section></document>`;
const ANSWERS = {
  'xml_locate dialplan': section(),
  'sofia xmlstatus': '<profiles><profile><name>internal</name><type>profile</type></profile><profile><name>external</name><type>profile</type></profile></profiles>',
  'sofia xmlstatus profile internal': '<profile><info><dialplan>XML</dialplan><context>default</context></info></profile>',
  'sofia xmlstatus profile external': '<profile><info><dialplan>XML</dialplan><context>public</context></info></profile>',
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
const svc = (number, type, name, over = {}) => registryItem({ id: 9, number, type, is_active: true, tenant_id: 2,
  ...(type === 'ENS' ? { ens_configuration_id: 5, ens_name: name } : { ers_configuration_id: 7, ers_name: name }), ...over });
const text = (r) => r.steps.map((s) => s.text).join('\n');
const notes = (r) => r.notices.join(' ');

describe('inspector routing view', () => {
  it('routing:true adds conditions (with anti-action counts), actions, anti-actions and continue; default output unchanged', async () => {
    const { inspection } = await inspect();
    const e = inspection.contexts[0].entries.find((x) => x.name === 'enrs_ivr_1222');
    expect(e.conditions).toEqual([{ field: 'destination_number', expression: '^1222$', break: null, antiActions: 0 }]);
    expect(e.actions.map((a) => a.application)).toEqual(['set', 'lua']);
    const night = inspection.contexts[0].entries.find((x) => x.name === 'night_mode');
    expect(night.antiActions).toEqual([{ application: 'bridge', data: 'user/1000' }]);
    const plain = await new DialplanInspector({ command: async (c) => ANSWERS[c] ?? '' }).inspect();
    expect(plain.contexts[0].entries[0]).not.toHaveProperty('conditions');
    expect(plain.contexts[0].entries[0]).not.toHaveProperty('actions');
  });

  it('start contexts: phones from the directory, outside lines from the SIP profiles', async () => {
    const { inspection } = await inspect();
    const s = startContexts(inspection);
    expect(s).toMatchObject({ known: true, phone: { name: 'default' }, outside: { name: 'public' } });
  });
});

describe('explainNumber — platform numbers', () => {
  it('IVR number: registry → FS-ENRS rule → the IVR and its version; stock loop guard and set-only rules are no caveat', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: true });
    expect(r.verdict).toBe('ok');
    expect(r.found).toBe(true);
    expect(text(r)).toMatch(/set up on the platform for ZZ Hospital: calls go to IVR “ERS 1222”/);
    expect(text(r)).toMatch(/“set_vars” looks at the call first and lets it continue/);
    expect(text(r)).toMatch(/FreeSWITCH finds the rule “enrs_ivr_1222” in its call rules for “default”; FS-ENRS created it/);
    expect(text(r)).toMatch(/The IVR “ERS 1222” \(published version 3\) answers the call/);
    expect(text(r)).toMatch(/From outside lines \(“public”\): no rule answers this number/);
    expect(r.summary).toBe('Calls to 1222 from phones on this server go to IVR “ERS 1222”.');
    expect(r.determinate).toBe(true);
    expect(r.notices).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/<extension|<condition|destination_number/);
  });

  it('hand-written ERS rule running ers_conference_bridge.lua (full path) → ok, never "shadowed", no advice to change it', async () => {
    const { inspection } = await inspect();
    for (const platform of [true, false]) {
      const r = explainNumber({ number: '4222', registry: svc('4222', 'ERS', 'Main gate'), inspection, platform });
      expect(r.verdict).toBe('ok');
      expect(text(r)).toMatch(/emergency response script, which answers with ERS response “Main gate”/);
      expect(notes(r)).not.toMatch(/Remove|change that rule|check that rule/i);
    }
    const sa = explainNumber({ number: '4222', registry: svc('4222', 'ERS', 'Main gate'), inspection, platform: true });
    expect(text(sa)).toMatch(/“ers_main_gate”.*set up on the server and hands the call to FS-ENRS/);
  });

  it('hand-written ENS rule → ok; ERS rejoin number on the ERS script → ok', async () => {
    const { inspection } = await inspect();
    expect(explainNumber({ number: '4333', registry: svc('4333', 'ENS', 'Fire'), inspection, platform: true }).verdict).toBe('ok');
    expect(explainNumber({ number: '4912', registry: svc('4912', 'REJOIN', 'Main gate'), inspection, platform: true }).verdict).toBe('ok');
  });

  it('a rule that starts another FS-ENRS service than the one set up → out of date, no removal advice', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '4333', registry: svc('4333', 'ERS', 'Main gate'), inspection, platform: true });
    expect(r.verdict).toBe('out_of_date');
    expect(notes(r)).toMatch(/check which rule should answer/);
  });

  it('deployed IVR rule starts another flow → out of date, deploy again', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '7661', registry: reg({ number: '7661', flow_uuid: FLOW_7661 }), inspection, platform: true });
    expect(r.verdict).toBe('out_of_date');
    expect(notes(r)).toMatch(/Deploy again/);
  });

  it('number switched off but its old IVR rule still deployed → "inactive", FS-ENRS rule (not "someone on the server")', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '4444', registry: reg({ number: '4444', is_active: false }), inspection, platform: true });
    expect(r.verdict).toBe('inactive');
    expect(text(r)).toMatch(/“enrs_ivr_4444”.*FS-ENRS created it/);
    expect(r.summary).toMatch(/switched off on the platform, but the phone system still sends its calls to FS-ENRS/);
    expect(notes(r)).toMatch(/Deploy again/);
  });

  it('ENS number with no rule on the server → not routed, asks for a rule that hands it to the broadcast script', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '7700', registry: svc('7700', 'ENS', 'Fire evacuation'), inspection, platform: false });
    expect(r.verdict).toBe('not_routed');
    expect(text(r)).toMatch(/calls go to ENS broadcast “Fire evacuation”/);
    expect(notes(r)).toMatch(/broadcast script/);
  });

  it('ERS number answered first by a server rule: Super Admin sees the rule, a tenant admin only that another rule answers', async () => {
    const { inspection } = await inspect();
    const registry = svc('1333', 'ERS', 'Fire response');
    const sa = explainNumber({ number: '1333', registry, inspection, platform: true });
    expect(sa.verdict).toBe('shadowed');
    expect(text(sa)).toMatch(/rule “shadow_1333”.*set up by someone directly on the server/);
    expect(text(sa)).toMatch(/sends the call out through trunk “carrier1”/);
    expect(notes(sa)).not.toMatch(/Remove/);
    const ta = explainNumber({ number: '1333', registry, inspection, platform: false });
    expect(ta.verdict).toBe('shadowed');
    expect(JSON.stringify(ta)).not.toMatch(/shadow_1333|carrier1|unloop|“default”|“public”/);
    expect(text(ta)).toMatch(/Another rule on the phone system answers this number first/);
    expect(notes(ta)).not.toMatch(/not deployed/);          // an ERS number: deploying an IVR would not help
  });

  it('IVR number added but not deployed, answered by another rule: says the deploy is the step left (lab catch-all case)', async () => {
    const { inspection: full } = await inspect();
    // The same server without the FS-ENRS rule for 1333 (number added, IVR not deployed yet)
    const inspection = { ...full, contexts: full.contexts.map((c) => ({ ...c, entries: (c.entries || []).filter((e) => e.name !== 'enrs_ivr_1333') })) };
    const registry = reg({ number: '1333' });
    // deployed but still answered first by a server rule: the deploy would not help, so no deploy advice
    expect(notes(explainNumber({ number: '1333', registry, inspection: full, platform: false }))).not.toMatch(/not deployed/);
    const ta = explainNumber({ number: '1333', registry, inspection, platform: false });
    expect(ta.verdict).toBe('shadowed');
    expect(notes(ta)).toMatch(/The IVR for this number is not deployed yet: deploy it on the Deployment page/);
    expect(notes(ta)).not.toMatch(/Ask your platform administrator to check the phone system/);
    const sa = explainNumber({ number: '1333', registry, inspection, platform: true });
    expect(notes(sa)).toMatch(/not deployed yet/);
    // the server check was not complete: an existing rule may have been missed, so no "not deployed" claim
    const partial = { ...inspection, incompleteReasons: [{ code: 'include_unreadable', detail: 'A file could not be read.' }] };
    expect(notes(explainNumber({ number: '1333', registry, inspection: partial, platform: false }))).not.toMatch(/not deployed/);
    // the IVR is gone: choose a new destination, not deploy
    const gone = reg({ number: '1333', ivr_name: null });
    expect(notes(explainNumber({ number: '1333', registry: gone, inspection, platform: false }))).not.toMatch(/not deployed/);
    // switched off: says so (lab check), no deploy advice
    const off = notes(explainNumber({ number: '1333', registry: reg({ number: '1333', is_active: false }), inspection, platform: false }));
    expect(off).toMatch(/switched off on the platform; another rule on the phone system still answers it/);
    expect(off).not.toMatch(/not deployed/);
    // deployed (its own rule exists): no deploy advice
    expect(notes(explainNumber({ number: '1222', registry: reg(), inspection, platform: false }))).not.toMatch(/not deployed/);
  });
});

describe('explainNumber — paths', () => {
  it('a static transfer is followed to the platform rule (alias 2222 → 1222)', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '2222', inspection, platform: true });
    expect(text(r)).toMatch(/“alias_2222”.*passes the call on to “default”/);
    expect(text(r)).toMatch(/“enrs_ivr_1222”/);
    expect(r.verdict).toBe('unlisted');
  });

  it('outside lines: a DID in "public" passed on to the IVR rule is followed and reported', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '+966114102000', inspection, platform: true });
    expect(text(r)).toMatch(/From outside lines \(“public”\): the call is passed on and reaches the rule “enrs_ivr_1222”, which hands it to FS-ENRS/);
    // The headline must not contradict the outside step.
    expect(r.verdict).toBe('server');
    expect(r.summary).not.toMatch(/no rule on the phone system answers it/);
    expect(r.summary).toMatch(/calls from outside lines are handled on the server/);
  });

  it('a transfer to a number known only during the call is not followed, and says so', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '3333', inspection, platform: true });
    expect(r.determinate).toBe(false);
    expect(notes(r)).toMatch(/passed on.*where it goes from there was not checked/);
  });

  it('anti-actions and call-dependent rules are caveats; the path shown is when they do not apply', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '5000', inspection, platform: true });
    expect(r.determinate).toBe(false);
    expect(notes(r)).toMatch(/“office_hours”/);
    expect(notes(r)).toMatch(/“night_mode”/);
    expect(r.verdict).toBe('not_found');
  });

  it('a continuing rule that already handles the call is reported', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '6000', inspection, platform: true });
    expect(r.determinate).toBe(false);
    expect(notes(r)).toMatch(/“record_6000” may already handle the call/);
    expect(text(r)).toMatch(/“final_6000”/);
  });

  it('PCRE-only expressions are caveats, not silent "no match"', async () => {
    const { inspection } = await inspect();
    expect(notes(explainNumber({ number: '7000', inspection, platform: true }))).toMatch(/“pcre_rule”/);
  });

  it('a matching rule without actions does not stop the search', async () => {
    const { inspection } = await inspect();
    expect(text(explainNumber({ number: '8000', inspection, platform: true }))).toMatch(/“real_8000”/);
  });

  it('server-only number (Super Admin): read-only, no dial-string secrets', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '+966114102999', inspection, platform: true });
    expect(r.verdict).toBe('server');
    expect(text(r)).toMatch(/“old_fax”.*read-only here/);
    expect(JSON.stringify(r)).not.toContain('s3cret-pw');
  });

  it('pattern rule: a local phone number is explained through the pattern entry', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '1017', inspection, platform: true });
    expect(r.verdict).toBe('server');
    expect(text(r)).toMatch(/“local_phones”.*\n.*rings the dialled phone/);
  });

  it('unknown number: not found', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '9999', inspection, platform: true });
    expect(r).toMatchObject({ verdict: 'not_found', found: false });
    expect(r.summary).toMatch(/not set up on the platform, and no rule/);
  });

  it('no start contexts known → phones\' usual rules checked, not determinate', async () => {
    const { inspection } = await inspect({ ...ANSWERS, 'sofia xmlstatus': '<profiles></profiles>', 'xml_locate directory': '<document></document>' });
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: true });
    expect(r.verdict).toBe('ok');
    expect(r.determinate).toBe(false);
    expect(notes(r)).toMatch(/did not say where its calls start/);
  });
});

describe('explainNumber — access and failures', () => {
  it('tenant admin, number not theirs → not set up for your organisation, nothing else', () => {
    const r = explainNumber({ number: '1222', registry: null, inspection: null, platform: false });
    expect(r).toMatchObject({ found: false, verdict: 'not_found', summary: 'This number is not set up for your organisation.', steps: [] });
  });

  it('FreeSWITCH down → registry answer only, "unchecked"', () => {
    const r = explainNumber({ number: '1222', registry: reg(), inspection: null, inspectorError: 'FreeSWITCH is not reachable', platform: true });
    expect(r).toMatchObject({ verdict: 'unchecked', determinate: false });
    expect(r.notices[0]).toMatch(/could not be checked right now \(FreeSWITCH is not reachable\)/);
    expect(text(r)).toMatch(/calls go to IVR “ERS 1222”/);
  });

  it('incomplete registry row gets a plain notice', async () => {
    const { inspection } = await inspect();
    const gone = registryItem({ id: 4, number: '4445', type: 'ERS', is_active: true, tenant_id: 2, ers_configuration_id: 9, ers_name: null });
    expect(gone.status).toBe('incomplete');
    expect(gone.destination.id).toBeNull();
    expect(notes(explainNumber({ number: '4445', registry: gone, inspection, platform: true }))).toMatch(/no longer exists/);
  });

  it('script-safety gaps (scripts not readable) do not make a routing answer uncertain', () => {
    const inspection = { complete: false, contexts: [], incompleteReasons: [
      { code: 'script_unverified', detail: 'x' }, { code: 'unsafe_text_unverified', detail: 'y' }] };
    expect(routingGaps(inspection)).toEqual([]);
    expect(routingGaps({ incompleteReasons: [{ code: 'xml_binding_active', detail: 'z' }] })).toHaveLength(1);
  });

  it('incomplete inspection → not determinate; tenant admin gets no server details', async () => {
    const { inspection } = await inspect({ ...ANSWERS, 'module_exists mod_xml_curl': 'true' });
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: false });
    expect(r.determinate).toBe(false);
    expect(notes(r)).toMatch(/was not complete, so the real path may differ/);
    expect(notes(r)).not.toMatch(/mod_xml_curl/);
  });
});

describe('serverNumbers', () => {
  it('lists literal numbers of entries the platform does not own; skips registry numbers and platform entries; counts patterns', async () => {
    const { inspection } = await inspect();
    const { items, patterns } = serverNumbers(inspection, new Set(['1333', '4222', '4333', '4912', '4444']));
    expect(items.map((i) => i.number)).toEqual(['5000', '2222', '3333', '6000', '8000', '+966114102999', '+966114102000']);
    expect(items.every((i) => i.managedBy === 'server' && i.status === 'read-only' && i.tenant === null)).toBe(true);
    expect(items.find((i) => i.number === '+966114102999')).toMatchObject({ label: 'old_fax', serverOwner: 'customer', destination: { kind: 'SERVER' } });
    expect(patterns).toBe(3); // set_vars ^(\d+)$, pcre_rule, local_phones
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

  it('destinationOf: names per kind; a missing configuration has no name and no id; an IVR binding wins', () => {
    expect(destinationOf({ type: 'ERS', ers_configuration_id: 3, ers_name: 'A' })).toEqual({ kind: 'ERS', id: 3, name: 'A' });
    expect(destinationOf({ type: 'REJOIN', ers_configuration_id: 3, ers_name: 'A' })).toEqual({ kind: 'REJOIN', id: 3, name: 'A' });
    expect(destinationOf({ type: 'ENS', ens_configuration_id: 8, ens_name: null })).toEqual({ kind: 'ENS', id: null, name: null });
    expect(destinationOf({ type: 'ENS', ens_configuration_id: 8, ens_name: 'E', ivr_flow_id: 4, ivr_name: 'Menu' })).toEqual({ kind: 'IVR', id: 4, name: 'Menu' });
  });

  it('platformHandoff recognises the FS-ENRS scripts by file name', () => {
    const l = (data) => ({ actions: [{ application: 'lua', data }] });
    expect(platformHandoff(l('ivr_executor.lua'))).toBe('IVR');
    expect(platformHandoff(l('/opt/fs/scripts/ers_conference_bridge.lua'))).toBe('ERS');
    expect(platformHandoff(l('ens_playback_handler.lua'))).toBe('ENS');
    expect(platformHandoff(l('my_script.lua'))).toBeNull();
    expect(platformHandoff({ actions: [{ application: 'bridge', data: 'ers_x.lua' }] })).toBeNull();
  });

  it('describeActions uses plain words and never repeats raw dial strings', () => {
    expect(describeActions([{ application: 'answer' }, { application: 'bridge', data: '{sip_auth_password=x}sofia/gateway/gw1/123' }]))
      .toEqual(['sends the call out through trunk “gw1”']);
    expect(describeActions([{ application: 'transfer', data: '1000 XML default' }])).toEqual(['passes the call on to 1000']);
    expect(describeActions([{ application: 'lua', data: '/usr/share/fs/ers_conference_bridge.lua' }])).toEqual(['runs the FS-ENRS emergency response script']);
    expect(describeActions([{ application: 'bridge', data: 'user/$1@x' }])).toEqual(['rings the dialled phone']);
  });

  it('routeInContext: continue=true entries are kept, the walk stops at the first final entry with actions', () => {
    const e = (name, expr, cont, actions = [{ application: 'playback', data: 'x' }]) =>
      ({ name, continue: cont ? 'true' : null, actions, conditions: [{ field: 'destination_number', expression: expr }] });
    const r = routeInContext([e('a', '^\\d+$', true, [{ application: 'set', data: 'x=1' }]), e('b', '^12$'), e('c', '^12$')], '12');
    expect(r.matches.map((x) => x.name)).toEqual(['a', 'b']);
    expect(r.final.name).toBe('b');
    expect(r.early).toEqual([]);
  });
});

describe('second review round: hand-off rules, execute_extension, tenant visibility', () => {
  const extra = [
    ext('hw_pre_4601', '^4601$', act('lua', 'ers_conference_bridge.lua pre'), ' continue="true"'),
    ext('hw_main_4601', '^4601$', act('lua', 'ers_conference_bridge.lua')),
    ext('hw_exec_4700', '^4700$', act('execute_extension', '9999 XML default') + act('lua', 'ers_conference_bridge.lua')),
    ext('hw_exec_4800', '^4800$', act('execute_extension', '1222 XML default')),
    '<extension name="hw_night_4900"><condition wday="1-7" hour="0-6"/><condition field="destination_number" expression="^4900$"><action application="lua" data="ens_blast_trigger.lua"/></condition></extension>',
  ].join('');
  const answers = { ...ANSWERS, 'xml_locate dialplan': section(DEFAULT_CTX + extra) };

  it('a tenant admin never sees names of hand-written server rules, even continuing ones', async () => {
    const { inspection } = await inspect(answers);
    const ta = explainNumber({ number: '4601', registry: svc('4601', 'ERS', 'Gate'), inspection, platform: false });
    expect(JSON.stringify(ta)).not.toMatch(/hw_pre_4601|hw_main_4601/);
    const sa = explainNumber({ number: '4601', registry: svc('4601', 'ERS', 'Gate'), inspection, platform: true });
    expect(text(sa)).toMatch(/hw_main_4601/);
  });

  it('a hand-off rule that also runs execute_extension still hands the call to FS-ENRS', async () => {
    const { inspection } = await inspect(answers);
    const r = explainNumber({ number: '4700', registry: svc('4700', 'ERS', 'Gate'), inspection, platform: true });
    expect(r.verdict).toBe('ok');
  });

  it('execute_extension alone is not followed (it returns to the rule) and says so', async () => {
    const { inspection } = await inspect(answers);
    const r = explainNumber({ number: '4800', inspection, platform: true });
    expect(r.determinate).toBe(false);
    expect(notes(r)).toMatch(/passed on to 1222.*not checked/);
    const ta = explainNumber({ number: '4800', registry: svc('4800', 'ERS', 'Gate'), inspection, platform: false });
    expect(notes(ta)).not.toMatch(/1222/);
  });

  it('a time-dependent hand-off rule: says calls may still reach FS-ENRS', async () => {
    const { inspection } = await inspect(answers);
    const r = explainNumber({ number: '4900', registry: svc('4900', 'ENS', 'Night blast'), inspection, platform: true });
    expect(r.determinate).toBe(false);
    expect(notes(r)).toMatch(/may still reach FS-ENRS/);
  });

  it('an inactive number answered by a server rule is not told the platform answers later', async () => {
    const { inspection } = await inspect();
    const r = explainNumber({ number: '1333', registry: svc('1333', 'ERS', 'Fire', { is_active: false }), inspection, platform: true });
    expect(notes(r)).toMatch(/switched off on the platform; a rule set up on the server still answers it/);
    expect(notes(r)).not.toMatch(/before the platform does/);
  });
});

// Lab check 2027-01-01: on Ubuntu-FS, 7665/7999 matched the stock "enum" rule (${module_exists(mod_enum)} true) and
// were handed to the ENUM lookup (480), while Test a number said "acknowledge_call" answers. The unevaluable rule that
// would take the call first must be said, and the headline hedged unless it is a server rule on a server verdict.
describe('lab check: a rule that cannot be evaluated may take the call first', () => {
  const ENUM = '<extension name="enum"><condition field="${module_exists(mod_enum)}" expression="true"/>' +
    `<condition field="destination_number" expression="^(.*)$">${act('transfer', '$1 enum')}</condition></extension>`;
  const ACK = ext('acknowledge_call', '^(.*)$', act('acknowledge_call', '') + act('playback', 'local_stream://moh'));
  const GLOBAL = '<extension name="global" continue="true"><condition field="${default_password}" expression="^1234$" break="never">' +
    `${act('log', 'CRIT change it')}</condition></extension>`;
  const lab = (pre = '') => ({ ...ANSWERS, 'xml_locate dialplan': section(GLOBAL + ivrEntry('1222', FLOW_1222) + pre + ENUM + ACK) });

  it('unknown number: says the ENUM rule may take it first; "handled on the server" stays (both are server rules)', async () => {
    const { inspection } = await inspect(lab());
    const r = explainNumber({ number: '7999', registry: null, inspection, platform: true });
    expect(r.verdict).toBe('server');
    expect(r.determinate).toBe(false);
    expect(text(r)).toMatch(/The rule “enum” may take the call first.*hands the call to an ENUM number lookup \(the call ends if nothing is found\)\. Only when it does not apply:/);
    expect(text(r)).toMatch(/acknowledge_call/);
    expect(r.summary).not.toMatch(/unless/);
  });

  it('tenant admin: own number before the ENUM rule is not hedged; server numbers stay hidden', async () => {
    const { inspection } = await inspect(lab());
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: false });
    expect(text(r)).not.toMatch(/may take the call first/);
    const other = explainNumber({ number: '7999', registry: null, inspection, platform: false });
    expect(other.verdict).toBe('not_found');
  });

  it('platform number whose own rule comes after the ENUM rule: hedged headline', async () => {
    const { inspection } = await inspect({ ...ANSWERS, 'xml_locate dialplan': section(GLOBAL + ENUM + ivrEntry('1222', FLOW_1222) + ACK) });
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: true });
    expect(text(r)).toMatch(/The rule “enum” may take the call first/);
    expect(r.summary).toMatch(/unless a rule that cannot be checked here takes the call first\.$/);
    const t = explainNumber({ number: '1222', registry: reg(), inspection, platform: false });
    expect(text(t)).toMatch(/A rule on the phone system may take the call first/);
    expect(text(t)).not.toMatch(/“enum”/);
    expect(text(t)).not.toMatch(/ENUM/);
  });

  it('rules without a number condition, continuing rules and rules whose number does not match are not reported', async () => {
    const OTHER = '<extension name="night"><condition field="${strftime(%H)}" expression="^2[0-3]$"/>' +
      `<condition field="destination_number" expression="^8000$">${act('bridge', 'user/1000')}</condition></extension>`;
    const { inspection } = await inspect({ ...ANSWERS, 'xml_locate dialplan': section(GLOBAL + OTHER + ivrEntry('1222', FLOW_1222) + ACK) });
    const r = explainNumber({ number: '1222', registry: reg(), inspection, platform: true });
    expect(text(r)).not.toMatch(/may take the call first/);
    expect(r.verdict).toBe('ok');
  });

  it('tenant admin: an unchecked hand-off rule shows only the FS-ENRS hand-off, never its trunk or transfer target', async () => {
    const MIXED = '<extension name="zz_secret_mixed"><condition field="$' + '{strftime(%H)}" expression="^0[0-6]$"/>' +
      `<condition field="destination_number" expression="^1222$">${act('lua', 'ivr_executor.lua')}${act('bridge', 'sofia/gateway/zz_carrier/1222')}${act('transfer', '4455 XML zz_ctx')}</condition></extension>`;
    const { inspection } = await inspect({ ...ANSWERS, 'xml_locate dialplan': section(GLOBAL + MIXED + ivrEntry('1222', FLOW_1222) + ACK) });
    const t = explainNumber({ number: '1222', registry: reg(), inspection, platform: false });
    expect(text(t)).toMatch(/A rule on the phone system may take the call first.*runs the FS-ENRS IVR/);
    expect(JSON.stringify(t)).not.toMatch(/zz_carrier|4455|zz_ctx|zz_secret_mixed/);
    const sa = explainNumber({ number: '1222', registry: reg(), inspection, platform: true });
    expect(text(sa)).toMatch(/zz_secret_mixed.*trunk “zz_carrier”/);
  });

  it('FreeSWITCH review: a continuing rule that transfers counts; a literal ENUM transfer is not followed as XML', async () => {
    const CONT = '<extension name="zz_cont" continue="true"><condition field="$' + '{strftime(%H)}" expression="^0[0-6]$"/>' +
      `<condition field="destination_number" expression="^(.*)$">${act('transfer', '$1 enum')}</condition></extension>`;
    const { inspection } = await inspect({ ...ANSWERS, 'xml_locate dialplan': section(GLOBAL + CONT + ACK) });
    const r = explainNumber({ number: '7999', registry: null, inspection, platform: true });
    expect(text(r)).toMatch(/The rule “zz_cont” may take the call first/);
    const LIT = ext('to_enum', '^5000$', act('transfer', '5000 enum'));
    const { inspection: i2 } = await inspect({ ...ANSWERS, 'xml_locate dialplan': section(GLOBAL + LIT + ACK) });
    const r2 = explainNumber({ number: '5000', registry: null, inspection: i2, platform: true });
    expect(r2.determinate).toBe(false);
    expect(text(r2)).toMatch(/ENUM number lookup/);
  });

  it('describes a transfer to the ENUM dialplan in words', () => {
    expect(describeActions([{ application: 'transfer', data: '$1 enum' }])).toEqual(['hands the call to an ENUM number lookup (the call ends if nothing is found)']);
    expect(describeActions([{ application: 'transfer', data: '1222 XML default' }])).toEqual(['passes the call on to 1222']);
  });
});
