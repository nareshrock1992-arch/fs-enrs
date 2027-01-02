/**
 * PR-C (T-3): moving a conference member to an extension.
 *
 * "conference <room> transfer ..." moves members to another CONFERENCE; it cannot send a call
 * to an extension. The member's call is found by its channel UUID in THIS room's live member
 * list and moved with uuid_transfer, XML dialplan, server-given context. Real eslService,
 * fake FreeSWITCH connection that records every command.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

const FS = vi.hoisted(() => ({ sent: [], replies: {} }));
vi.mock('modesl', () => ({
  default: {
    Connection: class {
      constructor(_h, _p, _pw, onReady) { setImmediate(onReady); }
      subscribe() {} on() {} end() {}
      bgapi(cmd, cb) {
        FS.sent.push(cmd);
        const key = Object.keys(FS.replies).find((k) => cmd.startsWith(k));
        cb({ getBody: () => (key ? FS.replies[key] : '+OK') });
      }
    },
  },
}));
vi.mock('../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [] })), pool: {} }));
vi.mock('../../config/index.js', () => ({ config: { esl: { host: 'fs', port: 8021, password: 'x' } }, default: {} }));

const { connect, confTransfer, memberChannelUuid } = await import('../../services/eslService.js');

const U5 = '6b13f0aa-1111-4222-8333-944455556666';
const U7 = '4fd50857-620f-445b-a712-1c32df1fcd7a';
const member = (id, uuid, num) => `<member type="caller"><id>${id}</id><flags><can_hear>true</can_hear><can_speak>true</can_speak></flags>`
  + `<uuid>${uuid}</uuid><caller_id_name>Outbound Call</caller_id_name><caller_id_number>${num}</caller_id_number></member>`;
const XML = (room, ...members) => `<?xml version="1.0"?>\n<conferences><conference name="${room}" member-count="${members.length}" rate="8000" running="true">`
  + `<members>${members.join('')}</members></conference></conferences>`;
const ROOM1 = XML('ers_1_p', member(5, U5, '7001004'), member(7, U7, '1001'));
// A real `conference <room> list` line from the lab (2026-12, batch1-lab): the channel NAME is field 2, the
// UUID field 3. The transfer must not depend on this text format at all.
const REAL_LIST_LINE = `13;sofia/internal/1001@172.29.96.1:56769;${U7};Outbound Call;1001;hear|speak;0;0;100`;

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  connect();
  await new Promise((r) => setTimeout(r, 20));
});
beforeEach(() => { FS.sent.length = 0; FS.replies = { 'conference ers_1_p xml_list': ROOM1, 'conference ers_1_p list': REAL_LIST_LINE }; });

describe('conference member transfer uses the member\'s call UUID (PR-C)', () => {
  it('finds the member in this room\'s xml_list and sends uuid_transfer to XML + the given context', async () => {
    expect(await confTransfer('ers_1_p', '7', '2050', 'default')).toBe(true);
    expect(FS.sent).toEqual(['conference ers_1_p xml_list', `uuid_transfer ${U7} 2050 XML default`]);
  });
  it('never uses the plain `list` text, and never the conference "transfer" command', async () => {
    await confTransfer('ers_1_p', '5', '2050', 'default');
    expect(FS.sent.some((c) => /^conference \S+ list$/.test(c))).toBe(false);
    expect(FS.sent.some((c) => c.startsWith('conference') && / transfer /.test(c))).toBe(false);
  });
  it('a member id that is not in this room: nothing is transferred', async () => {
    expect(await confTransfer('ers_1_p', '9', '2050', 'default')).toBe(false);
    expect(FS.sent).toEqual(['conference ers_1_p xml_list']);
  });
  it('a member of ANOTHER room is not found through this room', async () => {
    FS.replies['conference ers_2_p xml_list'] = XML('ers_2_p', member(8, U5, '2002'));
    expect(await confTransfer('ers_2_p', '7', '2050', 'default')).toBe(false);
    expect(FS.sent.filter((c) => c.startsWith('uuid_transfer'))).toEqual([]);
  });
  it('an answer for a different room name is not used', async () => {
    FS.replies['conference ers_1_p xml_list'] = XML('ers_9_p', member(7, U7, '1001'));
    expect(await confTransfer('ers_1_p', '7', '2050', 'default')).toBe(false);
  });
  it('a <uuid> that is not a UUID is not used', async () => {
    FS.replies['conference ers_1_p xml_list'] = XML('ers_1_p', member(7, 'abc def', '1001'));
    expect(await memberChannelUuid('ers_1_p', '7')).toBeNull();
    expect(await confTransfer('ers_1_p', '7', '2050', 'default')).toBe(false);
  });
  it('an empty or missing room: nothing is transferred', async () => {
    FS.replies['conference ers_1_p xml_list'] = '-ERR Conference ers_1_p not found\n';
    expect(await confTransfer('ers_1_p', '7', '2050', 'default')).toBe(false);
  });
  it('the member hung up between the lookup and the transfer: not found, not an error', async () => {
    FS.replies.uuid_transfer = '-ERR No such channel!\n';
    expect(await confTransfer('ers_1_p', '7', '2050', 'default')).toBe(false);
  });
  it('any other refusal by FreeSWITCH is an error, not a success', async () => {
    FS.replies.uuid_transfer = '-ERR Invalid context\n';
    await expect(confTransfer('ers_1_p', '7', '2050', 'default')).rejects.toThrow('Transfer failed: -ERR Invalid context');
  });
});
