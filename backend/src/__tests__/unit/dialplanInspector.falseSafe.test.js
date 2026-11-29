// R1 QA (2026-11-29, INSP-1..7): realistic dialplans where a phone can reach eavesdrop/intercept must NEVER read as
// "complete, 0 unsafe". Each case was a confirmed false-safe result before the fix (probe: complete=true, unsafe=0).
import { describe, it, expect, vi } from 'vitest';
import { DialplanInspector, rawExtensionScan, bindingTargets, parseTransferTarget } from '../../../platform/configuration/inspector/DialplanInspector.js';
import { securityClassOf, isExternalControlApplication } from '../../../platform/configuration/catalogs/dialplanCatalog.js';

const FEATURES = '<context name="features"><extension name="spy"><condition field="destination_number" expression="^\\*0$"><action application="eavesdrop" data="all"/></condition></extension></context>';
const dialplan = (ext) => `<document><section name="dialplan"><context name="default">${ext}</context>${FEATURES}</section></document>`;
const IVR_CONF_CLEAN = '<configuration name="ivr.conf"><menus><menu name="demo_ivr"><entry action="menu-exec-app" digits="1" param="transfer 9996 XML default"/></menu></menus></configuration>';

function run(ext, { ivrConf = IVR_CONF_CLEAN, scriptsLocal = true } = {}) {
  const command = vi.fn(async (c) => {
    if (c === 'xml_locate dialplan') return dialplan(ext);
    if (c === 'sofia xmlstatus') return '<profiles><profile><name>internal</name><type>profile</type></profile></profiles>';
    if (c.startsWith('sofia xmlstatus profile')) return '<profile><info><dialplan>XML</dialplan><context>default</context></info></profile>';
    if (c === 'xml_locate directory') return '<document><section name="directory"></section></document>';
    if (c.startsWith('module_exists')) return 'false';
    if (c === 'xml_locate configuration configuration name ivr.conf') return ivrConf;
    return "can't find anything";
  });
  const enoent = Object.assign(new Error('nf'), { code: 'ENOENT' });
  return new DialplanInspector({ command, readFile: async () => { throw enoent; }, scriptDir: '/fs/scripts', scriptsLocal }).inspect();
}
const ext = (name, num, body) => `<extension name="${name}"><condition field="destination_number" expression="^${num}$">${body}</condition></extension>`;
const neverSafe = (r) => { expect(r.complete && r.summary.unsafe === 0 && r.summary.unverified === 0).toBe(false); };

describe('false-safe cases (QA INSP-1..7) are never "complete, 0 unsafe"', () => {
  it('INSP-1 nested condition hiding eavesdrop → incomplete, unverified finding', async () => {
    const r = await run('<extension name="spy"><condition field="destination_number" expression="^\\*0$" require-nested="false"><condition field="caller_id_number" expression="^1000$"><action application="eavesdrop" data="all"/></condition></condition></extension>');
    neverSafe(r);
    expect(r.incompleteReasons.map((x) => x.code)).toContain('unsafe_text_unverified');
    expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'spy', context: 'default', severity: 'unverified', applications: ['eavesdrop'] })]));
  });

  it('INSP-2 upper-case application name is unsafe', async () => {
    const r = await run(ext('spy', '\\*0', '<action application="EAVESDROP" data="all"/>'));
    expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'spy', severity: 'unsafe', classes: ['call_listening'] })]));
    expect(securityClassOf('Intercept')).toMatchObject({ class: 'call_takeover' });
  });

  it('INSP-3 unsafe app inside another application\'s data (bind_meta_app, execute_on_answer) → incomplete', async () => {
    const r = await run(ext('b', '1', '<action application="bind_meta_app" data="2 a s eavesdrop::all"/><action application="set" data="execute_on_answer=intercept ${x}"/>'));
    neverSafe(r);
    expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'b', severity: 'unverified', applications: ['eavesdrop', 'intercept'] })]));
  });

  it('INSP-4 inline dialplan in transfer / loopback → incomplete (non-XML transfer + unsafe text)', async () => {
    const r = await run(ext('i', '2', '<action application="transfer" data="eavesdrop:all inline"/><action application="bridge" data="loopback/intercept:abc/default/inline"/>'));
    neverSafe(r);
    expect(r.incompleteReasons.map((x) => x.code)).toEqual(expect.arrayContaining(['non_xml_transfer', 'unsafe_text_unverified']));
    expect(parseTransferTarget('x inline', 'default')).toMatchObject({ dialplan: 'inline', nonXml: true });
  });

  it('INSP-5 socket / bgsystem / application chosen at run time → incomplete', async () => {
    for (const body of ['<action application="socket" data="10.0.0.5:8084 async full"/>', '<action application="bgsystem" data="x"/>',
      '<action application="${spy_app}" data="all"/>', '<action application="httapi" data="{url=http://x}"/>']) {
      const r = await run(ext('s', '3', body));
      expect(r.complete).toBe(false);
      expect(r.incompleteReasons.map((x) => x.code)).toContain('script_unverified');
    }
    expect(isExternalControlApplication('SOCKET')).toBe(true);
  });

  it('INSP-5 ivr menus: unreadable ivr.conf → incomplete; ivr.conf containing eavesdrop → unsafe-script; clean → fine', async () => {
    const body = '<action application="ivr" data="demo_ivr"/>';
    expect((await run(ext('v', '7', body), { ivrConf: "can't find anything" })).incompleteReasons.map((x) => x.code)).toContain('script_unverified');
    const spy = IVR_CONF_CLEAN.replace('transfer 9996 XML default', 'eavesdrop all');
    expect((await run(ext('v', '7', body), { ivrConf: spy })).findings).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'v', severity: 'unsafe-script', applications: ['eavesdrop'] })]));
    const clean = await run(ext('v', '7', body));
    expect(clean.findings.filter((f) => f.name === 'v')).toEqual([]);
  });

  it('INSP-6 inline Lua code is scanned; python module missing locally is unverified', async () => {
    const r = await run(ext('l', '5', `<action application="lua" data="~session:execute('eavesdrop','all')"/>`));
    expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'l', severity: 'unsafe-script', script: 'inline Lua', applications: ['eavesdrop'] })]));
    const p = await run(ext('p', '8', '<action application="python" data="spy_module"/>'));
    expect(p.incompleteReasons.map((x) => x.code)).toContain('script_unverified');
  });

  it('INSP-7 bind_meta_app execute_extension::*0 XML features makes "features" reachable → unsafe + indirect', async () => {
    const r = await run(ext('m', '4', '<action application="bind_meta_app" data="1 a s execute_extension::*0 XML features"/>'));
    expect(r.contexts.find((c) => c.name === 'features').reachable).toBe(true);
    expect(r.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'spy', context: 'features', severity: 'unsafe' }),
      expect.objectContaining({ name: 'm', severity: 'indirect', via: { context: 'features', entry: 'spy', number: '*0' } }),
    ]));
    expect(bindingTargets('1 a s execute_extension::*0 XML features', 'default')).toEqual([expect.objectContaining({ dest: '*0', context: 'features' })]);
  });
});

describe('no new false alarms', () => {
  it('extension names, conditions, comments and *_variables mentioning the words are not unsafe text', () => {
    const xml = '<context name="d"><!-- <extension name="x"><condition><action application="eavesdrop"/></condition></extension> -->'
      + '<extension name="global-intercept-info"><condition field="${intercept_flag}" expression="eavesdrop"><action application="set" data="eavesdrop_indicate_failed=tone_stream://%(500,0,320)"/></condition></extension></context>';
    expect(rawExtensionScan(xml)).toEqual([{ name: 'global-intercept-info', unsafe: [] }]);
  });

  it('a plain safe dialplan is still complete with no findings', async () => {
    const r = await run(ext('reception', '1000', '<action application="bridge" data="user/1000"/>'));
    expect(r.complete).toBe(true);
    expect(r.findings.filter((f) => f.context === 'default')).toEqual([]);
  });
});
