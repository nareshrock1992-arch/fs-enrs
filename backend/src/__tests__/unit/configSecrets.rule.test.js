// D4 — the one secret-field rule (plan enrs-d4-config-center-secrets.md §2.1, §2.3; acceptance 1).
// Every provider's sample file: every dummy secret masked, every other byte unchanged; masking is idempotent; diff
// lines, parsed entries and error text are masked; a field left as •••• gets its live value back.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SAMPLES, expectedMasked } from '../fixtures/configSecrets/samples.js';

const {
  MASK, isSecretName, isSecretField, maskText, maskDiffLines, maskEntries, maskDeep, maskError, secretValuesOf,
  countMasks, restoreMaskedChanges, unmaskValue, maskValue, unmaskConferenceData, hasMaskedSecret,
} = await import('../../../platform/configuration/secrets/secretFields.js');
const { VarsProvider } = await import('../../../platform/configuration/providers/VarsProvider.js');
const { EventSocketProvider } = await import('../../../platform/configuration/providers/EventSocketProvider.js');
const { SwitchCoreProvider } = await import('../../../platform/configuration/providers/SwitchCoreProvider.js');
const { AclProvider } = await import('../../../platform/configuration/providers/AclProvider.js');
const { SofiaProvider } = await import('../../../platform/configuration/providers/SofiaProvider.js');
const { ConferenceProvider } = await import('../../../platform/configuration/providers/ConferenceProvider.js');
const { GatewayFileProvider } = await import('../../../platform/configuration/providers/GatewayFileProvider.js');
const { DialplanFileProvider } = await import('../../../platform/configuration/providers/DialplanFileProvider.js');
const { dialStringPattern } = await import('../../services/gatewayRemoval.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const STOCK_DEFAULT = readFileSync(path.join(here, '../fixtures/dialplan/stock-default.xml'), 'utf8');
const driver = { resolveConfigPath: (p) => p, resolveConfigurationPath: (a, b) => `${a}/${b}` };
const providers = {
  vars: new VarsProvider(driver),
  'event-socket': new EventSocketProvider(driver),
  'switch-core': new SwitchCoreProvider(driver),
  acl: new AclProvider(driver),
  'sip-profiles': new SofiaProvider(driver),
  conference: new ConferenceProvider(driver),
  'gateway:external:d4trunk': new GatewayFileProvider(driver, 'external', 'd4trunk'),
  'dialplan:default:d4_custom.xml': new DialplanFileProvider(driver, 'default/d4_custom.xml'),
};
const leaks = (value, secrets) => {
  const j = JSON.stringify(value);
  for (const s of secrets) expect(j).not.toContain(s);
};

describe('R-1 the name rule and the catalog flags', () => {
  it.each([
    'password', 'default_password', 'auth-password', 'sip_auth_password', 'tls-passphrase', 'client-secret',
    'pin', 'moderator-pin', 'conference_pin_number', 'api-key', 'ssl_key',
  ])('%s is secret', (n) => expect(isSecretName(n)).toBe(true));

  it.each(['ping', 'ping-max', 'spin', 'pinned', 'username', 'listen-ip', 'key', 'keyboard', 'monkey', 'caller-id-in-from'])(
    '%s is not secret', (n) => expect(isSecretName(n)).toBe(false));

  it('catalog first: sensitive flags win, catalog entries without the flag stay visible', () => {
    expect(isSecretField('event-socket', 'password')).toBe(true);
    expect(isSecretField('gateway:external:x', 'password')).toBe(true);
    expect(isSecretField('conference', 'default___pin')).toBe(true);
    expect(isSecretField('conference', 'default___moderator-pin')).toBe(true);
    expect(isSecretField('vars', 'default_password')).toBe(true);
    expect(isSecretField('conference', 'default___pin-retries')).toBe(false);   // catalog: not sensitive
    expect(isSecretField('conference', 'default___pin-sound')).toBe(false);
    expect(isSecretField('conference', 'default___bad-pin-sound')).toBe(false);
    expect(isSecretField('conference', 'secret-room___rate')).toBe(false);      // the profile name does not count
    expect(isSecretField(null, 'pin-retries')).toBe(true);                       // no catalog: name rule
  });

  it('the catalogs mark the four secret fields sensitive (UI masks them too)', () => {
    const e = (id, xml) => providers[id].parse(xml).entries;
    expect(e('event-socket', SAMPLES['event-socket'].xml).find((x) => x.key === 'password').sensitive).toBe(true);
    expect(e('gateway:external:d4trunk', SAMPLES['gateway:external:d4trunk'].xml).find((x) => x.key === 'password').sensitive).toBe(true);
    const conf = e('conference', SAMPLES.conference.xml);
    expect(conf.find((x) => x.key === 'default___pin').sensitive).toBe(true);
    expect(conf.find((x) => x.key === 'default___moderator-pin').sensitive).toBe(true);
    expect(e('vars', SAMPLES.vars.xml).find((x) => x.key === 'default_password').sensitive).toBe(true);
  });
});

describe('R-2 every provider sample: secrets masked, nothing else changed', () => {
  for (const [id, s] of Object.entries(SAMPLES)) {
    it(`${id}: exactly the dummy secrets are masked; idempotent`, () => {
      const pid = id.startsWith('raw:') ? null : id;
      const masked = maskText(s.xml, pid);
      expect(masked).toBe(expectedMasked(s.xml, s.secrets));
      expect(maskText(masked, pid)).toBe(masked);
      expect(countMasks(masked)).toBe(s.secrets.length);
      expect(secretValuesOf(s.xml, pid).sort()).toEqual([...s.secrets].sort());
    });
  }

  it('the stock FreeSWITCH default dialplan is unchanged (nothing in it is a secret)', () => {
    expect(maskText(STOCK_DEFAULT, 'dialplan:default:default.xml')).toBe(STOCK_DEFAULT);
  });

  it('attribute order, single quotes, an attribute named like a secret, and text in comments / CDATA', () => {
    const t = `<param value='x1Secret' name='password'/><user id="1000" password="x2Secret"/>
<!-- old: password=x3Secret -->
<action application="bridge"><![CDATA[{sip_auth_password=x4Secret}sofia/gateway/gw1/1]]></action>`;
    const m = maskText(t, null);
    for (const s of ['x1Secret', 'x2Secret', 'x3Secret', 'x4Secret']) expect(m).not.toContain(s);
    expect(m).toContain('sofia/gateway/gw1/1');
  });

  it('searches still find their references in masked text (gateway removal, media deletion)', () => {
    const s = SAMPLES['dialplan:default:d4_custom.xml'];
    const masked = maskText(s.xml, 'dialplan:default:d4_custom.xml').toLowerCase();
    expect(new RegExp(dialStringPattern('d4trunk')).test(masked)).toBe(true);     // gatewayRemoval DIAL_STRING_SQL
    expect(masked).toContain('/1700000000_d4_welcome.wav');                        // mediaDependencyService ILIKE %/<leaf>%
  });
});

describe('R-3 diff lines, entries, deep values and error text', () => {
  it('diff lines: "~ password: •••• (changed)", "+ key=••••", raw lines through the text rule', () => {
    const d = [
      '~ password: "D4old" → "D4new"', '~ listen-ip: "127.0.0.1" → "0.0.0.0"', '+ default_password=D4added [enabled]',
      '~ password: enabled → disabled', '- password', '+ <param name="password" value="D4raw"/>',
    ].join('\n');
    const m = maskDiffLines(d, 'event-socket');
    expect(m.split('\n')).toEqual([
      '~ password: •••• (changed)', '~ listen-ip: "127.0.0.1" → "0.0.0.0"', '+ default_password=•••• [enabled]',
      '~ password: enabled → disabled', '- password', '+ <param name="password" value="••••"/>',
    ]);
    expect(maskDiffLines(m, 'event-socket')).toBe(m);
    // conference: the catalog decides per parameter (pin masked, pin-retries visible)
    expect(maskDiffLines('~ default___pin: "D4pinA" → "D4pinB"\n~ default___pin-retries: "3" → "4"', 'conference'))
      .toBe('~ default___pin: •••• (changed)\n~ default___pin-retries: "3" → "4"');
  });

  it('parsed entries of every flat provider: secret values masked + flagged, others unchanged', () => {
    for (const id of ['vars', 'event-socket', 'switch-core', 'acl', 'sip-profiles', 'conference', 'gateway:external:d4trunk']) {
      const s = SAMPLES[id];
      const entries = providers[id].parse(s.xml).entries;
      const masked = maskEntries(entries, id);
      leaks(masked, s.secrets);
      masked.forEach((m, i) => {
        if (m.masked) {
          expect(m.value).toBe(MASK);
          expect(m.sensitive).toBe(true);
          expect(m.metadata?.sensitive ?? true).toBe(true);
        } else if (!s.secrets.some((x) => String(entries[i].value).includes(x))) {
          expect(m).toEqual(entries[i]);              // non-secret entries untouched (incl. catalog text)
        }
      });
    }
  });

  it('dialplan nodes: dial-string secrets masked, gateway name and media path kept', () => {
    const id = 'dialplan:default:d4_custom.xml';
    const nodes = maskEntries(providers[id].parse(SAMPLES[id].xml).entries, id);
    leaks(nodes, SAMPLES[id].secrets);
    expect(JSON.stringify(nodes)).toContain('sofia/gateway/d4trunk/$1');
    expect(JSON.stringify(nodes)).toContain('1700000000_d4_welcome.wav');
  });

  it('maskDeep: verification checks of a secret key, secret-named properties, nested strings', () => {
    const v = maskDeep({
      checks: [{ key: 'default_password', expected: 'D4exp', actual: 'D4act', passed: true }],
      password: 'D4prop', note: 'set default_password=D4note', when: new Date(0),
    }, 'vars');
    leaks(v, ['D4exp', 'D4act', 'D4prop', 'D4note']);
    expect(v.when).toBeInstanceOf(Date);
    expect(v.checks[0].passed).toBe(true);
  });

  it('maskError: name rule + known values (>= 4 characters) scrubbed', () => {
    expect(maskError("reloadxml failed near password=D4errPw and 'D4known1'", { secrets: ['D4known1', 'abc'] }))
      .toBe("reloadxml failed near password=•••• and '••••'");
    expect(maskError(null)).toBeNull();
  });
});

describe('R-4 "unchanged" for a masked field keeps the live value (never invents one)', () => {
  it('flat provider: value •••• for a secret key → the live value', () => {
    const p = providers['event-socket'];
    const raw = SAMPLES['event-socket'].xml;
    const parsed = p.parse(raw);
    const out = restoreMaskedChanges([{ op: 'set', key: 'password', value: MASK }, { op: 'set', key: 'listen-ip', value: '127.0.0.2' }],
      parsed, raw, 'event-socket');
    expect(out).toEqual([{ op: 'set', key: 'password', value: 'D4dummyEslPw31' }, { op: 'set', key: 'listen-ip', value: '127.0.0.2' }]);
    // A key that is not in the file has no live value: stays masked (the deploy guard refuses it).
    expect(restoreMaskedChanges([{ op: 'set', key: 'auth-password', value: MASK }], parsed, raw, 'event-socket')[0].value).toBe(MASK);
  });

  it('dialplan update_action: an unchanged leg gets its live value; any other change to that leg keeps •••• (re-enter it)', () => {
    const id = 'dialplan:default:d4_custom.xml';
    const p = providers[id];
    const raw = SAMPLES[id].xml;
    const parsed = p.parse(raw);
    const shown = maskEntries(parsed.entries, id);
    const act = shown[0].conditions[0].actions[2];
    expect(act.data).toBe('{sip_auth_password=••••,origination_caller_id_number=1000}sofia/gateway/d4trunk/$1');
    const upd = (data) => restoreMaskedChanges([{ op: 'update_action', extensionId: shown[0].id, conditionId: shown[0].conditions[0].id, id: act.id, data }],
      parsed, raw, id)[0].data;
    expect(upd(act.data)).toBe('{sip_auth_password=D4dummyDialPw16,origination_caller_id_number=1000}sofia/gateway/d4trunk/$1');
    // Review round 2: the whole segment is the context — another variable of that leg changed → not restored.
    const changed = act.data.replace('1000', '2000');
    expect(upd(changed)).toBe(changed);
  });

  // Review round 2 (security BLOCKER): no name-only fallback for dial strings (was: any same-named value).
  it('whole file (add_* / unknown id): only an identical segment, and only when exactly one exists', () => {
    expect(unmaskValue('{sip_auth_password=••••}x', 'a sip_auth_password=one b sip_auth_password=one', null, { positional: false }))
      .toBe('{sip_auth_password=••••}x');
    const file = '<action application="bridge" data="{sip_auth_password=D4legPwA1}sofia/gateway/a/$1"/>';
    expect(unmaskValue('{sip_auth_password=••••}sofia/gateway/c/$1', file, null, { positional: false }))
      .toBe('{sip_auth_password=••••}sofia/gateway/c/$1');
    expect(unmaskValue('{sip_auth_password=••••}sofia/gateway/a/$1', file, null, { positional: false }))
      .toBe('{sip_auth_password=D4legPwA1}sofia/gateway/a/$1');
    const twice = file + file.replace('D4legPwA1', 'D4legPwB2');
    expect(unmaskValue('{sip_auth_password=••••}sofia/gateway/a/$1', twice, null, { positional: false }))
      .toBe('{sip_auth_password=••••}sofia/gateway/a/$1');
  });

  it('add_action to another gateway: •••• stays, so the deploy guard refuses it', () => {
    const id = 'dialplan:default:d4_custom.xml';
    const raw = SAMPLES[id].xml;
    const parsed = providers[id].parse(raw);
    const [ch] = restoreMaskedChanges([{ op: 'add_action', application: 'bridge',
      data: '{sip_auth_password=••••,origination_caller_id_number=1000}sofia/gateway/other_gw/$1' }], parsed, raw, id);
    expect(ch.data).toContain('sip_auth_password=••••');
    expect(hasMaskedSecret(`<action application="bridge" data="${ch.data}"/>`, id)).toBe(true);
  });

  // Review round 3 (security SHOULD): a restored secret never changes application (e.g. into a log line).
  describe('the application is part of the match', () => {
    const id = 'dialplan:default:d4_custom.xml';
    const raw = SAMPLES[id].xml;
    const parsed = () => providers[id].parse(raw);
    const bridgeOf = (p) => {
      const shown = maskEntries(p.entries, id);
      return { shown, act: shown[0].conditions[0].actions[2] };
    };
    const upd = (p, shown, act, extra) => restoreMaskedChanges([{ op: 'update_action', extensionId: shown[0].id,
      conditionId: shown[0].conditions[0].id, id: act.id, ...extra }], p, raw, id)[0];
    it('unchanged bridge still restores (application sent or left out)', () => {
      const p = parsed(); const { shown, act } = bridgeOf(p);
      expect(act.application).toBe('bridge');
      expect(upd(p, shown, act, { data: act.data }).data).toContain('sip_auth_password=D4dummyDialPw16');
      expect(upd(p, shown, act, { application: 'bridge', data: act.data }).data).toContain('sip_auth_password=D4dummyDialPw16');
    });
    it('bridge → log keeping the dial string: •••• stays', () => {
      const p = parsed(); const { shown, act } = bridgeOf(p);
      const ch = upd(p, shown, act, { application: 'log', data: act.data });
      expect(ch.data).toBe(act.data);
      expect(ch.data).not.toContain('D4dummyDialPw16');
    });
    it('set → log with data sip_auth_password=••••: •••• stays', () => {
      const xml = '<include><extension name="x"><condition field="destination_number" expression="^1$">'
        + '<action application="set" data="sip_auth_password=D4setPw5511"/></condition></extension></include>';
      const p = providers[id].parse(xml);
      const shown = maskEntries(p.entries, id);
      const act = shown[0].conditions[0].actions[0];
      expect(act.data).toBe('sip_auth_password=••••');
      const ch = restoreMaskedChanges([{ op: 'update_action', extensionId: shown[0].id, conditionId: shown[0].conditions[0].id,
        id: act.id, application: 'log', data: act.data }], p, xml, id)[0];
      expect(ch.data).toBe('sip_auth_password=••••');
      const same = restoreMaskedChanges([{ op: 'update_action', extensionId: shown[0].id, conditionId: shown[0].conditions[0].id,
        id: act.id, application: 'set', data: act.data }], p, xml, id)[0];
      expect(same.data).toBe('sip_auth_password=D4setPw5511');
      // add_action log copying the set's text: refused; add_action set with the same text: the one live set matches
      const add = (application) => restoreMaskedChanges([{ op: 'add_action', application, data: 'sip_auth_password=••••' }], p, xml, id)[0].data;
      expect(add('log')).toBe('sip_auth_password=••••');
      expect(add('set')).toBe('sip_auth_password=D4setPw5511');
    });
    it('add_action log with a bridge dial string: •••• stays', () => {
      const p = parsed(); const { act } = bridgeOf(p);
      const [ch] = restoreMaskedChanges([{ op: 'add_action', application: 'log', data: act.data }], p, raw, id);
      expect(ch.data).toBe(act.data);
      const [anti] = restoreMaskedChanges([{ op: 'add_anti_action', application: 'bridge', data: act.data }], p, raw, id);
      expect(anti.data).toBe(act.data);                      // anti-action ≠ action
    });
  });

  it('guard: a •••• at a secret position is found by the scanner, also when the live file already held one', () => {
    expect(hasMaskedSecret('<param name="password" value="••••"/>', 'event-socket')).toBe(true);
    expect(hasMaskedSecret('<action data="{sip_auth_password=••••}sofia/gateway/a/1"/>', null)).toBe(true);
    expect(hasMaskedSecret('<action application="conference" data="3000@default+••••"/>', null)).toBe(true);
    expect(hasMaskedSecret('<param name="password" value="D4realPw77"/><param name="note" value="••••"/>', 'event-socket')).toBe(false);
    expect(hasMaskedSecret('<param name="password" value="D4realPw77"/>', 'event-socket')).toBe(false);
  });

  // Review round 1 (security, MUST 1): a password must never move to another gateway or leg.
  // Review round 4 (security): the WHOLE data value is the context — FreeSWITCH applies {…} to every leg, so an
  // added, removed or reordered leg must never get the live password.
  describe('dial strings: restored only when the whole value is unchanged apart from its hidden values', () => {
    const live = '{sip_auth_password=D4legPwA1}sofia/gateway/a/$1|{sip_auth_password=D4legPwB2}sofia/gateway/b/$1';
    const kept = (v, l = live) => expect(unmaskValue(v, l, null)).toBe(v);
    it('unchanged: every hidden value restored in place, also with ":_:" and "," legs and two legs to one gateway', () => {
      expect(unmaskValue(maskValue(live), live, null)).toBe(live);
      for (const sep of [':_:', ',']) {
        const alt = live.replace('|', sep);
        expect(unmaskValue(maskValue(alt), alt, null)).toBe(alt);
      }
      const twice = live.replace('gateway/b', 'gateway/a');
      expect(unmaskValue(maskValue(twice), twice, null)).toBe(twice);
    });
    it('an extra leg after the {…} block (|, "," or ":_:"): •••• stays', () => {
      const one = '{sip_auth_password=D4legPwA1,origination_caller_id_number=1000}sofia/gateway/b/1';
      for (const sep of ['|', ',', ':_:']) kept(`${maskValue(one)}${sep}sofia/external/x@evil`, one);
    });
    it('a leg removed, legs reordered, usernames swapped, target / gateway / other variable changed: •••• stays', () => {
      kept('{sip_auth_password=••••}sofia/gateway/b/$1');
      kept('{sip_auth_password=••••}sofia/gateway/b/$1|{sip_auth_password=••••}sofia/gateway/a/$1');
      const users = '{sip_auth_username=u1,sip_auth_password=D4legPwA1}sofia/gateway/a/$1|{sip_auth_username=u2,sip_auth_password=D4legPwB2}sofia/gateway/a/$1';
      kept('{sip_auth_username=u2,sip_auth_password=••••}sofia/gateway/a/$1|{sip_auth_username=u1,sip_auth_password=••••}sofia/gateway/a/$1', users);
      expect(unmaskValue(maskValue(users), users, null)).toBe(users);
      kept(maskValue(live).replace('gateway/b/$1', 'gateway/c/$1'));
      kept(maskValue(live).replace('/a/$1', '/a/$2'));
      kept(maskValue(live).replace('{sip_auth_password', '{leg_timeout=30,sip_auth_password'));
    });
    it('a new value typed for one leg and •••• left for the other: the other keeps its own value', () => {
      expect(unmaskValue(maskValue(live).replace('••••', 'D4typedPw3'), live, null))
        .toBe('{sip_auth_password=D4typedPw3}sofia/gateway/a/$1|{sip_auth_password=D4legPwB2}sofia/gateway/b/$1');
    });
  });

  it('NIT: conference data room@profile+PIN is masked in text, nodes and inspector output, and restored when unchanged', () => {
    const xml = '<action application="conference" data="3000@default+D4confPin9+flags{mute}"/>';
    expect(maskText(xml, null)).toBe('<action application="conference" data="3000@default+••••+flags{mute}"/>');
    expect(maskText('<action application="conference" data="3000@default+flags{mute}"/>', null))
      .toBe('<action application="conference" data="3000@default+flags{mute}"/>');
    expect(maskEntries([{ id: 'x', application: 'conference', data: '3000@default+D4confPin9' }], null)[0].data).toBe('3000@default+••••');
    expect(maskDeep({ application: 'conference', data: '3000@default+D4confPin9' }).data).toBe('3000@default+••••');
    expect(maskText('<action application="bridge" data="a+b"/>', null)).toBe('<action application="bridge" data="a+b"/>');
    expect(unmaskConferenceData('3000@default+••••+flags{mute}', '3000@default+D4confPin9+flags{mute}')).toBe('3000@default+D4confPin9+flags{mute}');
    expect(unmaskConferenceData('3001@default+••••', '3000@default+D4confPin9')).toBe('3001@default+••••');   // another room: not restored
  });
});
