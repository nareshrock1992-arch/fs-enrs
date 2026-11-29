// R1 T3 — read-only dialplan inspector (R1 review §10.2 completeness, §10.4 read-only guarantee).
// Mocked FreeSWITCH answers shaped like the lab (FreeSWITCH 1.10.12), no secrets, no network, no file writes.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import {
  DialplanInspector, assertAllowedCommand, evaluateNumber, parseTransferTarget, splitContexts,
} from '../../../platform/configuration/inspector/DialplanInspector.js';

const STOCK = readFileSync(new URL('../fixtures/dialplan/stock-default.xml', import.meta.url), 'utf8');
const STOCK_DEFAULT_INNER = /<context name="default">([\s\S]*)<\/context>/.exec(STOCK)[1];

const ext = (name, expr, app, data = '', extra = '') =>
  `<extension name="${name}"${extra}><condition field="destination_number" expression="${expr}"><action application="${app}" data="${data}"/></condition></extension>`;
const section = (contexts) => sectionRaw({ public: '', features: '', ...contexts });
const sectionRaw = (contexts) =>
  `<document type="freeswitch/xml"><section name="dialplan" description="">${
    Object.entries(contexts).map(([n, body]) => `<context name="${n}">${body}</context>`).join('')}</section></document>`;
const PROFILES = '<profiles><profile><name>internal</name><type>profile</type></profile><profile><name>external</name><type>profile</type></profile></profiles>';
const profile = (dialplan = 'XML', context = 'public') => `<profile><dialplan>${dialplan}</dialplan><context>${context}</context></profile>`;
const DIRECTORY = '<document><section name="directory"><domain name="d"><user id="1000"><params><param name="password" value="secretpw-1000"/></params>' +
  '<variables><variable name="user_context" value="default"/></variables></user></domain></section></document>';

function fakeFs({ dialplan = section({ default: STOCK_DEFAULT_INNER, public: ext('public_did', '^(5551212)$', 'transfer', '1000 XML default') }),
  profiles = PROFILES, internal = profile(), external = profile(), directory = DIRECTORY, xmlCurl = 'false', luaConf = "can't find anything", fail = {} } = {}) {
  const answers = {
    'xml_locate dialplan': dialplan, 'sofia xmlstatus': profiles, 'sofia xmlstatus profile internal': internal,
    'sofia xmlstatus profile external': external, 'xml_locate directory': directory, 'module_exists mod_xml_curl': xmlCurl,
    'module_exists mod_xml_ldap': 'false', 'module_exists mod_xml_scgi': 'false', 'module_exists mod_xml_radius': 'false',
    'xml_locate configuration configuration name lua.conf': luaConf,
    // stock default.xml runs `ivr demo_ivr`; the inspector reads ivr.conf for it (QA INSP-5)
    'xml_locate configuration configuration name ivr.conf': '<configuration name="ivr.conf"><menus><menu name="demo_ivr"><entry action="menu-exec-app" digits="1" param="transfer 9996 XML default"/></menu></menus></configuration>',
  };
  return vi.fn(async (cmd) => {
    if (fail[cmd]) throw new Error(fail[cmd]);
    if (!(cmd in answers)) throw new Error(`unexpected command ${cmd}`);
    return answers[cmd];
  });
}
const inspector = (command, opts = {}) => new DialplanInspector({
  command,
  readFile: opts.readFile ?? vi.fn(async () => { const e = new Error('missing'); e.code = 'ENOENT'; throw e; }),
  scriptDir: '/fs/scripts',
  loadGeneratedNames: opts.loadGeneratedNames ?? (async () => new Set(opts.generated || [])),
  scriptsLocal: opts.scriptsLocal ?? true,
  now: () => new Date('2026-11-28T12:00:00Z'),
});

describe('read-only guarantee', () => {
  it('only allow-listed read commands can be sent', () => {
    for (const c of ['xml_locate dialplan', 'xml_locate directory', 'sofia xmlstatus', 'sofia xmlstatus profile internal', 'module_exists mod_xml_curl']) {
      expect(assertAllowedCommand(c)).toBe(c);
    }
    for (const c of ['reloadxml', 'xml_locate dialplan context name default', 'sofia xmlstatus profile internal; reloadxml',
      'sofia profile internal restart', 'uuid_kill x', 'originate loopback/779 &park', 'system rm -rf /']) {
      expect(() => assertAllowedCommand(c)).toThrow(/not allowed/);
    }
  });

  it('a full inspection sends only allow-listed commands and never writes', async () => {
    const command = fakeFs();
    const readFile = vi.fn(async () => { const e = new Error('x'); e.code = 'ENOENT'; throw e; });
    await inspector(command, { readFile }).inspect();
    for (const [c] of command.mock.calls) expect(() => assertAllowedCommand(c)).not.toThrow();
    // readFile is the only file access and is read-only by contract; no writer is injected at all
    expect(readFile.mock.calls.every(([p]) => p.startsWith('/fs/scripts/'))).toBe(true);
  });

  it('directory secrets never appear in the result', async () => {
    const r = await inspector(fakeFs()).inspect();
    expect(JSON.stringify(r)).not.toContain('secretpw');
  });
});


// The stock FreeSWITCH default.xml arms call takeover in "mad_boss_intercom" (0911/0912) through
// execute_on_answer='bind_meta_app … transfer::intercept:${uuid} inline' — reported since QA INSP-3, so a stock
// dialplan is honestly *incomplete* with exactly that reason.
const STOCK_HIDDEN = (r) => r.incompleteReasons.filter((x) => x.code === 'unsafe_text_unverified' && /mad_boss_intercom/.test(x.detail));
const nonStock = (r) => r.incompleteReasons.filter((x) => !STOCK_HIDDEN(r).includes(x));
describe('stock dialplan', () => {
  it('flags the verified eavesdrop and intercept entries as unsafe FreeSWITCH samples; hidden mad_boss takeover reported', async () => {
    const r = await inspector(fakeFs()).inspect();
    expect(r.complete).toBe(false);
    expect(nonStock(r)).toEqual([]);
    expect(STOCK_HIDDEN(r)).toHaveLength(2);
    expect(r.findings.filter((f) => f.name === 'mad_boss_intercom')).toEqual([
      expect.objectContaining({ severity: 'unverified', applications: ['intercept'] }), expect.objectContaining({ severity: 'unverified', applications: ['intercept'] })]);
    const unsafe = r.findings.filter((f) => f.severity === 'unsafe');
    expect(unsafe.map((f) => [f.name, f.applications[0], f.owner])).toEqual([
      ['global-intercept', 'intercept', 'sample'], ['group-intercept', 'intercept', 'sample'],
      ['intercept-ext', 'intercept', 'sample'], ['eavesdrop', 'eavesdrop', 'sample'], ['eavesdrop', 'eavesdrop', 'sample'],
    ]);
    expect(unsafe.find((f) => f.numbers.includes('^779$'))).toMatchObject({ classes: ['call_listening'] });
  });

  it('a 779 that only bridges to a phone is NOT unsafe (decided by application, not number)', async () => {
    const dialplan = section({ default: ext('reception', '^779$', 'bridge', 'user/1000') });
    const r = await inspector(fakeFs({ dialplan })).inspect();
    expect(r.findings).toEqual([]);
    expect(r.contexts.find((c) => c.name === 'default').entries[0]).toMatchObject({ name: 'reception', owner: 'customer', unsafe: [] });
  });

  it('a variable merely named like eavesdrop settings is not unsafe', async () => {
    const dialplan = section({ default: ext('x', '^1$', 'set', 'eavesdrop_indicate_failed=tone_stream://%(500,0,320)') });
    const r = await inspector(fakeFs({ dialplan })).inspect();
    expect(r.summary.unsafe).toBe(0);
  });

  it('unsafe entries in a context nothing reaches are reported as unreachable and do not block completeness', async () => {
    const dialplan = section({ default: ext('a', '^1$', 'bridge', 'user/1000'), lab_only: ext('spy', '^779$', 'eavesdrop', 'all') });
    const r = await inspector(fakeFs({ dialplan })).inspect();
    expect(r.complete).toBe(true);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'unreachable', context: 'lab_only', name: 'spy' })]);
  });

  it('an entry that transfers to an unsafe entry is flagged indirect', async () => {
    const dialplan = section({ default: ext('shortcut', '^500$', 'transfer', '779 XML default') + ext('spy', '^779$', 'eavesdrop', 'all') });
    const r = await inspector(fakeFs({ dialplan })).inspect();
    expect(r.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: 'indirect', name: 'shortcut', via: { context: 'default', entry: 'spy', number: '779' } }),
    ]));
  });

  it('enrs_* entries are FS-ENRS only when generated; others are customer with a flag', async () => {
    const dialplan = section({ default: ext('enrs_ivr_1234', '^1234$', 'set', 'x=1') + ext('enrs_ivr_5555', '^5555$', 'set', 'x=1') });
    const r = await inspector(fakeFs({ dialplan }), { generated: ['enrs_ivr_1234'] }).inspect();
    const [a, b] = r.contexts.find((c) => c.name === 'default').entries;
    expect(a).toMatchObject({ owner: 'enrs-legacy' });
    expect(b).toMatchObject({ owner: 'customer', flags: ['unverified-managed-name'] });
  });
});

describe('completeness — never "successful" when something cannot be verified', () => {
  const reasonsOf = async (opts, inspOpts) => (await inspector(fakeFs(opts), inspOpts).inspect());

  it('ESL unavailable', async () => {
    const r = await reasonsOf({ fail: { 'xml_locate dialplan': 'ESL not connected' } });
    expect(r.complete).toBe(false);
    expect(r.incompleteReasons[0].code).toBe('esl_unavailable');
  });

  it('empty / unparsable response', async () => {
    const r = await reasonsOf({ dialplan: "can't find anything" });
    expect(r).toMatchObject({ complete: false, incompleteReasons: [expect.objectContaining({ code: 'no_dialplan' })] });
    // an "-ERR" reply is a failed request, not an empty dialplan (checkpoint I2)
    const e = await reasonsOf({ dialplan: '-ERR no reply' });
    expect(e).toMatchObject({ complete: false, incompleteReasons: [expect.objectContaining({ code: 'esl_unavailable' })] });
  });

  it('a SIP profile routes with a non-XML dialplan', async () => {
    const r = await reasonsOf({ internal: profile('XML,enum') });
    expect(r.incompleteReasons.map((x) => x.code)).toContain('non_xml_dialplan');
  });

  it('an XML binding module we do not own is loaded', async () => {
    const r = await reasonsOf({ xmlCurl: 'true' });
    expect(r.incompleteReasons.map((x) => x.code)).toContain('xml_binding_active');
  });

  it('a context used by phones or profiles is missing', async () => {
    const directory = DIRECTORY.replace('value="default"', 'value="office"');
    const r = await reasonsOf({ directory });
    expect(r.incompleteReasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'context_missing' })]));
  });

  it('a transfer to a context chosen at runtime', async () => {
    const dialplan = section({ default: ext('dyn', '^9$', 'transfer', '1000 XML ${target_ctx}') });
    const r = await reasonsOf({ dialplan });
    expect(r.incompleteReasons.map((x) => x.code)).toContain('dynamic_context');
  });

  it('a reachable entry runs a script that cannot be read; a missing script is information only', async () => {
    const dialplan = section({ default: ext('s1', '^1$', 'lua', 'locked.lua') + ext('s2', '^2$', 'javascript', 'gone.js') });
    const readFile = vi.fn(async (p) => {
      const e = new Error('x'); e.code = p.endsWith('locked.lua') ? 'EACCES' : 'ENOENT'; throw e;
    });
    const r = await reasonsOf({ dialplan }, { readFile });
    expect(r.complete).toBe(false);
    expect(r.incompleteReasons.map((x) => x.code)).toEqual(['script_unverified']);
    expect(r.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 's1', severity: 'unverified' }),
      expect.objectContaining({ name: 's2', severity: 'info' }),
    ]));
  });

  it('a script that calls eavesdrop is unsafe; system commands are always unverified', async () => {
    const dialplan = section({ default: ext('s', '^1$', 'lua', 'spy.lua') + ext('sys', '^2$', 'system', 'whoami') });
    const r = await reasonsOf({ dialplan }, { readFile: vi.fn(async () => 'session:execute("eavesdrop", "all")') });
    expect(r.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 's', severity: 'unsafe-script', applications: ['eavesdrop'] }),
      expect.objectContaining({ name: 'sys', severity: 'unverified' }),
    ]));
    expect(r.complete).toBe(false);
  });

  it('a script chosen at runtime is unverified', async () => {
    const dialplan = section({ default: ext('s', '^1$', 'lua', '${script_name}') });
    expect((await reasonsOf({ dialplan })).complete).toBe(false);
  });
});

describe('completeness — checkpoint 2026-11-29 fixes (I1–I6, I8, I10)', () => {
  const run = async (opts, inspOpts) => (await inspector(fakeFs(opts), inspOpts).inspect());
  const codes = (r) => r.incompleteReasons.map((x) => x.code);

  it('I1: FreeSWITCH on another host → a script missing here is unverified, not information', async () => {
    const dialplan = section({ default: ext('s2', '^2$', 'javascript', 'gone.js') });
    const r = await run({ dialplan }, { scriptsLocal: false });
    expect(r.complete).toBe(false);
    expect(codes(r)).toEqual(['script_unverified']);
    expect(r.findings).toEqual([expect.objectContaining({ name: 's2', severity: 'unverified' })]);
  });

  it('I2: "-ERR" replies count as failures, never as empty data', async () => {
    const r = await run({ profiles: '-ERR no reply', directory: '-ERR timeout' });
    expect(r.complete).toBe(false);
    expect(codes(r)).toEqual(expect.arrayContaining(['profiles_unavailable', 'directory_unavailable']));
    const m = await run({ xmlCurl: '-ERR unknown' });
    expect(codes(m)).toContain('modules_unavailable');
  });

  it('I2: a directory reply that is not XML is a failure', async () => {
    expect(codes(await run({ directory: 'can\'t find anything' }))).toContain('directory_unavailable');
  });

  it('I3: no SIP profiles → incomplete; no profile or phone context at all → incomplete', async () => {
    expect(codes(await run({ profiles: '<profiles></profiles>' }))).toContain('no_profiles');
    const none = await run({ internal: '<profile></profile>', external: '<profile></profile>', directory: '<document></document>' });
    expect(codes(none)).toEqual(['no_entry_contexts']);
  });

  it('I4: a transfer to a number known only during the call is listed as unverified (inspection stays usable)', async () => {
    const dialplan = section({ default: ext('redial', '^870$', 'transfer', '${last_dial} XML default') + ext('cap', '^7(\\d+)$', 'transfer', '$1 XML default') });
    const r = await run({ dialplan });
    expect(r.findings.filter((f) => f.severity === 'unverified').map((f) => f.name)).toEqual(['redial', 'cap']);
    expect(r.summary.unverified).toBe(2);
  });

  it('I5: a transfer whose landing depends on call data is listed as unverified', async () => {
    const dialplan = section({
      default: ext('go', '^5$', 'transfer', '779 XML features'),
      features: '<extension name="maybe"><condition field="${sip_has_crypto}" expression="^true$"><action application="answer"/></condition></extension>'
        + ext('spy', '^779$', 'eavesdrop', 'all'),
    });
    const r = await run({ dialplan });
    expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'go', severity: 'unverified' })]));
  });

  it('I6: bridge loopback/<dest>/<context> is followed like a transfer (reachability and indirect)', async () => {
    const dialplan = section({ default: ext('lb', '^6$', 'bridge', 'loopback/779/hidden'), hidden: ext('spy', '^779$', 'eavesdrop', 'all') });
    const r = await run({ dialplan });
    expect(r.contexts.find((c) => c.name === 'hidden').reachable).toBe(true);
    expect(r.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: 'unsafe', name: 'spy', context: 'hidden' }),
      expect.objectContaining({ severity: 'indirect', name: 'lb', via: { context: 'hidden', entry: 'spy', number: '779' } }),
    ]));
  });

  it('I8: other XML binding modules and a mod_lua dialplan handler make it incomplete', async () => {
    const cmd = fakeFs({ luaConf: '<configuration name="lua.conf"><settings><param name="xml-handler-script" value="dp.lua"/><param name="xml-handler-bindings" value="dialplan"/></settings></configuration>' });
    const r = await inspector(cmd).inspect();
    expect(nonStock(r)).toEqual([expect.objectContaining({ code: 'xml_binding_active', detail: expect.stringContaining('mod_lua') })]);
    const all = cmd.mock.calls.map(([c]) => c);
    expect(all).toEqual(expect.arrayContaining(['module_exists mod_xml_ldap', 'module_exists mod_xml_scgi', 'module_exists mod_xml_radius']));
  });

  it('I10: FS-ENRS generated-name lookup failing is a reason, not silence', async () => {
    const r = await run({}, { loadGeneratedNames: async () => { throw new Error('db down'); } });
    expect(nonStock(r).map((x) => x.code)).toEqual(['generated_names_unavailable']);
  });

  it('the stock dialplan on a local FreeSWITCH has no reason other than the hidden mad_boss takeover', async () => {
    expect(nonStock(await run({}))).toEqual([]);
  });
});

describe('helpers', () => {
  it('evaluateNumber: first match wins; continue="true" keeps going; other fields are undetermined', () => {
    const e = (name, expr, extra = {}) => ({ name, enabled: true, ...extra, conditions: [{ field: 'destination_number', expression: expr }] });
    expect(evaluateNumber([e('a', '^1$'), e('b', '^\\d$')], '1').matches.map((x) => x.name)).toEqual(['a']);
    expect(evaluateNumber([e('a', '^1$', { continue: 'true' }), e('b', '^\\d$')], '1').matches.map((x) => x.name)).toEqual(['a', 'b']);
    const other = { name: 'c', enabled: true, conditions: [{ field: '${sip_has_crypto}', expression: '^true$' }] };
    expect(evaluateNumber([other, e('d', '^1$')], '1')).toMatchObject({ determinate: false });
  });

  it('parseTransferTarget handles flags, defaults and runtime contexts', () => {
    expect(parseTransferTarget('-bleg ${digits} XML default', 'x')).toEqual({ dest: '${digits}', context: 'default', dynamicContext: false, dialplan: 'XML', nonXml: false });
    expect(parseTransferTarget('1000', 'public')).toEqual({ dest: '1000', context: 'public', dynamicContext: false, dialplan: null, nonXml: false });
    expect(parseTransferTarget('$1 enum', 'default')).toMatchObject({ dialplan: 'enum', nonXml: false });
    expect(parseTransferTarget('1 XML ${c}', 'p').dynamicContext).toBe(true);
  });

  it('splitContexts keeps order', () => {
    expect(splitContexts(sectionRaw({ b: '', a: '' })).map((c) => c.name)).toEqual(['b', 'a']);
  });
});
