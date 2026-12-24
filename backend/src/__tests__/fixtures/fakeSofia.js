/**
 * A small stand-in for FreeSWITCH's mod_sofia gateway handling, for tests that deploy gateways.
 * It behaves as a real FreeSWITCH 1.10 did on the 0-G1 test server (2026-12-24):
 *  - "sofia profile external rescan" loads gateway files from the profile folder, but IGNORES a
 *    gateway it already has ("Ignoring duplicate gateway") — the cause of D-1;
 *  - "sofia profile external killgw <name>" only marks the gateway; here it stays listed for
 *    `killDelay` further status checks (the slow case). A real 1.10 hides it at once and adds the
 *    new one on the next rescan, deleting the old one about a second later (0-G1 test server log);
 *  - "sofia status gateway <name>" prints "Key<tab>Value" lines, or "Invalid Gateway!";
 *  - "reloadxml" reads the XML into memory and "rescan" uses what was read then (as FreeSWITCH
 *    does); with `reloadFails` set (an XML file on the server has an error) it keeps the previous
 *    XML and answers "+OK [<error>]" — not "-ERR" — exactly as FreeSWITCH 1.10.12 did on the 0-G1
 *    test server;
 *  - gateway names are global: status and killgw find a gateway in any profile
 *    (addForeign() puts one in another profile or file, as a customer's would be);
 *  - it keeps each loaded gateway's password and caller-id-in-from, which "sofia status" does not
 *    show, so tests can check that such a change really reached FreeSWITCH (fix round 2).
 */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

export function createFakeSofia(profileDir, { killDelay = 2 } = {}) {
  const loaded = new Map();          // name -> { proxy, username, realm, register, password, callerIdInFrom }
  let xml = [];                      // gateways as read by the last good reloadxml
  const state = { reloadFails: false };
  const dying = new Map();           // name -> status checks left before it is gone
  const log = [];

  function readGatewayFiles() {
    const found = [];
    let names = [];
    try { names = readdirSync(profileDir); } catch { return found; }
    for (const f of names) {
      if (!f.endsWith('.xml') || f.startsWith('.')) continue;
      let text;
      try { text = readFileSync(path.join(profileDir, f), 'utf8'); } catch { continue; }
      const gwName = text.match(/<gateway name="([^"]+)"/)?.[1];
      if (!gwName) continue;
      const param = (n) => text.match(new RegExp(`<param name="${n}" value="([^"]*)"`))?.[1] ?? null;
      found.push({ name: gwName, proxy: param('proxy'), username: param('username'), realm: param('realm'),
        register: param('register') === 'true', password: param('password'),
        callerIdInFrom: param('caller-id-in-from') === 'true' });
    }
    return found;
  }

  function tick() {
    for (const [name, left] of dying) {
      if (left <= 1) { dying.delete(name); loaded.delete(name); } else dying.set(name, left - 1);
    }
  }

  async function command(cmd) {
    log.push(cmd);
    if (cmd === 'reloadxml') {
      if (state.reloadFails) return '+OK [[error near line 147]: unexpected closing tag </profiles>]\n';
      xml = readGatewayFiles();
      return '+OK [Success]\n';
    }
    let m;
    if ((m = cmd.match(/^sofia profile external rescan$/))) {
      for (const g of xml) {
        if (!loaded.has(g.name)) loaded.set(g.name, { profile: 'external', ...g });   // a loaded gateway is NOT refreshed
      }
      return '+OK scan complete';
    }
    if ((m = cmd.match(/^sofia profile external killgw (\S+)$/))) {
      if (!loaded.has(m[1])) return '-ERR no such gateway.';
      dying.set(m[1], killDelay);
      return '+OK gateway marked for deletion.';
    }
    if ((m = cmd.match(/^sofia status gateway (\S+)$/))) {
      tick();
      const g = loaded.get(m[1]);
      if (!g) return 'Invalid Gateway!\n';
      return [
        '=================================================================================================',
        `Name    \t${m[1]}`,
        `Profile \t${g.profile || 'external'}`,
        'Scheme  \tDigest',
        `Realm   \t${g.realm}`,
        `Username\t${g.username}`,
        'Password\tyes',
        `Proxy   \tsip:${g.proxy}`,
        `State   \t${g.register ? 'REGED' : 'NOREG'}`,
        '=================================================================================================',
        '',
      ].join('\n');
    }
    return '+OK';
  }

  const addForeign = (name, { profile = 'internal', proxy = '192.0.2.1:5060', username = 'theirs', register = true } = {}) =>
    loaded.set(name, { name, profile, proxy, username, realm: proxy.split(':')[0], register });

  const rescanNow = async () => { await command('reloadxml'); return command('sofia profile external rescan'); };
  return { command, loaded, log, addForeign, rescanNow, state };
}
