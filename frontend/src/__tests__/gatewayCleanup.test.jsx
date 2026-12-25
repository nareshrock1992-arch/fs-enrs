// D-2 — gateway delete removes it from FreeSWITCH: dialog text, busy state, notices per result,
// the "Deleted — still on FreeSWITCH" section and its retry, the refused-deploy note on a row.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  canManageGateways, wasDeployed, deleteConfirmMessage, removalNotice, deployNote, heldReason, heldAction,
  isSlowAnswer, SLOW_ANSWER,
} from '../pages/settings/gatewayCleanup.js';
import HeldGateways from '../pages/settings/HeldGateways.jsx';
import ConfirmDialog from '../components/ui/ConfirmDialog.jsx';
import { notify } from '../components/ui/Toast.jsx';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const DEPLOYED = { id: 7, name: 'zz_test_avaya', last_deployed_at: '2026-12-24T10:00:00Z', deploy_state: 'deployed' };
const NEVER = { id: 8, name: 'zz_test_new', last_deployed_at: null, deploy_state: 'never' };

describe('delete dialog', () => {
  it('a deployed gateway: says it is also removed from FreeSWITCH, no promise about calls already up', () => {
    expect(wasDeployed(DEPLOYED)).toBe(true);
    expect(deleteConfirmMessage(DEPLOYED)).toBe(
      'Delete gateway "zz_test_avaya"? It will also be removed from FreeSWITCH. New calls that name this gateway will no longer go through it.');
  });
  it('a never-deployed gateway: today\'s text', () => {
    expect(wasDeployed(NEVER)).toBe(false);
    expect(deleteConfirmMessage(NEVER)).toBe('Delete gateway "zz_test_new"? Calls using it will fall back to internal dialing.');
  });
  it('while the request runs: busy label, both buttons disabled', () => {
    const html = renderToStaticMarkup(
      <ConfirmDialog open title="Delete gateway" message="m" confirmLabel="Delete" loading loadingLabel="Removing from FreeSWITCH…" onConfirm={() => {}} onCancel={() => {}} />);
    expect(html).toContain('Removing from FreeSWITCH…');
    expect(html).not.toContain('>Delete<');
    expect((html.match(/disabled=""/g) || []).length).toBe(2);
    expect(html).toContain('aria-busy="true"');
  });
  it('the default busy label is unchanged for other dialogs', () => {
    const html = renderToStaticMarkup(<ConfirmDialog open title="t" loading onConfirm={() => {}} onCancel={() => {}} />);
    expect(html).toContain('Working…');
  });
});

// The server's own reason sentences (backend/src/services/gatewayRemoval.js `say`, controller NOT_TRIED_REASON),
// copied as templates; the first test proves they are still the backend's words, so a wording change there
// shows here and a contradiction with our own sentence cannot slip in (review F-M1).
const SAY = {
  notPutBack:   'Gateway "${n}" was removed from FreeSWITCH but could not be put back after a failure. Calls through it can fail. Ask the server operator.',
  notConfirmed: 'Gateway "${n}" may not be removed from FreeSWITCH yet: FreeSWITCH did not confirm it. Nothing was released. Try again in a minute.',
  activeOwner:  'Gateway "${n}" was left on FreeSWITCH: it is in use by the active gateway "${a}". Nothing was changed.',
  notOurs:      'Gateway "${n}" was left on FreeSWITCH: its file on the server was changed outside FS-ENRS or cannot be checked, so FS-ENRS cannot be sure it is this gateway\'s. Nothing was changed. Ask the server operator.',
  busy:         'Gateway "${n}" was not removed from FreeSWITCH yet: another change to this gateway, or another gateway change on FreeSWITCH, is running. Nothing was changed. Try again in a minute.',
  released:     'FreeSWITCH no longer runs this gateway and its file is gone; its name is free again.',
  already:      'This gateway is no longer on FreeSWITCH.',
  cleanupLeft:  'A clean-up file was left on the FreeSWITCH server; ask the server operator to delete it.',
};
const NOT_TRIED = 'Not removed from FreeSWITCH yet. Use "Remove from FreeSWITCH" to remove it and free its name.';
const CLEANUP_FILE_LEFT = 'Removed from FreeSWITCH, but a clean-up file was left on the server. Ask the server operator to delete it, or try again.';
const fill = (t, n = 'zz_test_avaya', a = 'zz_test_new') => t.replaceAll('${n}', n).replaceAll('${a}', a);
const BACKEND = (f) => readFileSync(fileURLToPath(new URL(`../../../backend/src/${f}`, import.meta.url)), 'utf8');

describe('server reason texts used in these tests', () => {
  it('are the backend\'s current words', () => {
    const removal = BACKEND('services/gatewayRemoval.js').replace(/\\'/g, "'");
    for (const t of Object.values(SAY)) expect(removal).toContain(t);
    expect(removal).toContain(CLEANUP_FILE_LEFT);
    expect(BACKEND('controllers/gatewayController.js')).toContain(NOT_TRIED);
  });
});

describe('notice after delete', () => {
  it('removed', () => {
    expect(removalNotice({ deleted: true, runtime: 'removed', reason: 'Removed from FreeSWITCH.', warnings: [] }))
      .toEqual({ message: 'Gateway deleted and removed from FreeSWITCH.', type: 'success', detail: '' });
  });
  it.each(['notPutBack', 'notConfirmed', 'busy'])('waiting (%s): "Gateway deleted. " + the server sentence, unchanged', (k) => {
    const reason = fill(SAY[k]);
    expect(removalNotice({ runtime: 'waiting', reason, warnings: [] }))
      .toEqual({ message: `Gateway deleted. ${reason}`, type: 'warning', detail: '' });
  });
  it.each(['activeOwner', 'notOurs'])('kept (%s): "Gateway deleted. " + the server sentence, unchanged', (k) => {
    const reason = fill(SAY[k]);
    expect(removalNotice({ runtime: 'kept', reason }).message).toBe(`Gateway deleted. ${reason}`);
  });
  it('never contradicts the server: no "still on FreeSWITCH:" / "left on FreeSWITCH:" of our own', () => {
    const m = removalNotice({ runtime: 'waiting', reason: fill(SAY.notPutBack) }).message;
    expect(m).not.toMatch(/still on FreeSWITCH:|left on FreeSWITCH: Gateway/);
  });
  it('never deployed (runtime null): today\'s plain notice', () => {
    expect(removalNotice({ deleted: true, runtime: null, reason: null, warnings: [] }))
      .toEqual({ message: 'Gateway deleted.', type: 'success', detail: '' });
  });
  it('released: the server sentence', () => {
    expect(removalNotice({ runtime: 'released', reason: SAY.released }).message).toBe(`Gateway deleted. ${SAY.released}`);
  });
  it('warnings become secondary text, one per line, and the notice stays until read', () => {
    const n = removalNotice({ runtime: 'removed', warnings: [SAY.cleanupLeft, 'Second.'] });
    expect(n.detail).toBe(`${SAY.cleanupLeft}\nSecond.`);
    expect(n.type).toBe('warning');
  });
  it('a missing reason never shows "undefined" or "null"', () => {
    expect(removalNotice({ runtime: 'waiting' }).message).not.toMatch(/undefined|null/);
    expect(removalNotice({ runtime: 'kept', reason: null }, 'retry', { name: 'zz_test_x' }).message).not.toMatch(/undefined|null/);
  });
});

describe('notice after "Remove from FreeSWITCH" / "Finish clean-up"', () => {
  const G = { id: 26, name: 'zz_test_055' };
  it('removed', () => {
    expect(removalNotice({ runtime: 'removed', reason: 'Removed from FreeSWITCH.' }, 'retry', G))
      .toMatchObject({ message: 'Gateway "zz_test_055" was removed from FreeSWITCH.', type: 'success' });
  });
  it('released: the server sentence alone', () => {
    expect(removalNotice({ runtime: 'released', reason: SAY.already }, 'retry', G)).toMatchObject({ message: SAY.already, type: 'success' });
  });
  it.each(['notPutBack', 'notConfirmed', 'busy', 'activeOwner', 'notOurs'])('waiting/kept (%s): the server sentence alone', (k) => {
    const reason = fill(SAY[k], 'zz_test_055');
    const runtime = k === 'activeOwner' || k === 'notOurs' ? 'kept' : 'waiting';
    expect(removalNotice({ runtime, reason }, 'retry', G)).toEqual({ message: reason, type: 'warning', detail: '' });
  });
  it('clean-up finished', () => {
    expect(removalNotice({ runtime: 'released', reason: SAY.already, warnings: [] }, 'retry', { ...G, cleanup_file_left: true }).message)
      .toBe('Clean-up of gateway "zz_test_055" is finished.');
  });
  it('clean-up file still there: the warning, not "finished"', () => {
    const n = removalNotice({ runtime: 'released', reason: SAY.already, warnings: [SAY.cleanupLeft] }, 'retry', { ...G, cleanup_file_left: true });
    expect(n).toEqual({ message: SAY.already, type: 'warning', detail: SAY.cleanupLeft });
  });
});

describe('no answer in time', () => {
  it.each([[{ status: 504 }], [{ status: 502 }], [{ status: 503 }], [{ status: 0 }], [new TypeError('Failed to fetch')]])('%o → check the list', (e) => {
    expect(isSlowAnswer(e)).toBe(true);
  });
  it.each([[{ status: 409 }], [{ status: 404 }], [{ status: 422 }], [{ status: 500 }]])('%o → the server error as usual', (e) => {
    expect(isSlowAnswer(e)).toBe(false);
  });
  it('errors without a status (e.g. "Session expired") are not a slow answer', () => {
    expect(isSlowAnswer(new Error('Session expired'))).toBe(false);
    expect(isSlowAnswer({})).toBe(false);
    expect(isSlowAnswer(undefined)).toBe(false);
  });
  it('wording', () => {
    expect(SLOW_ANSWER).toBe('FreeSWITCH is taking long. Check the list "Deleted — still on FreeSWITCH" in a minute.');
  });
});

describe('notices render long text readably', () => {
  // The notice store is not reachable from a server render, so the markup is checked in the source.
  const src = readFileSync(fileURLToPath(new URL('../components/ui/Toast.jsx', import.meta.url)), 'utf8');
  it('message wraps; warnings appear as smaller secondary text with their line breaks', () => {
    expect(src).toMatch(/<p className="break-words text-text-primary">\{t\.message\}/);
    expect(src).toMatch(/whitespace-pre-line break-words text-xs text-text-muted">\{t\.detail\}/);
    expect(src).toContain('text-warning');
  });
  it('notify accepts a detail and never throws', () => {
    expect(() => notify('Gateway deleted. It was left on FreeSWITCH: x', 'warning', 'A dialplan still names it.')).not.toThrow();
  });
});

describe('"Deleted — still on FreeSWITCH" section', () => {
  const HELD = [
    { id: 26, name: 'zz_test_055', deploy_message: 'an older text', reason: fill(SAY.busy, 'zz_test_055'), cleanup_file_left: false },
    { id: 31, name: 'zz_test_old', deploy_message: null, reason: NOT_TRIED, cleanup_file_left: false },
    { id: 40, name: 'zz_test_done', deploy_message: CLEANUP_FILE_LEFT, reason: CLEANUP_FILE_LEFT, cleanup_file_left: true },
  ];
  it('hidden when nothing is held', () => {
    expect(renderToStaticMarkup(<HeldGateways held={[]} />)).toBe('');
    expect(renderToStaticMarkup(<HeldGateways held={undefined} />)).toBe('');
  });
  it('lists name, the server reason (not deploy_message) and the right action per row', () => {
    const html = renderToStaticMarkup(<HeldGateways held={HELD} onRemove={() => {}} />);
    expect(html).toContain('Deleted — still on FreeSWITCH');
    expect(html).toContain('their removal from FreeSWITCH is not finished');
    expect(html).toContain('zz_test_055');
    expect(html).toContain('another change to this gateway, or another gateway change on FreeSWITCH, is running');
    expect(html).not.toContain('an older text');
    expect(html).toContain('Use &quot;Remove from FreeSWITCH&quot; to remove it');
    expect((html.match(/>Remove from FreeSWITCH</g) || []).length).toBe(2);
    expect((html.match(/>Finish clean-up</g) || []).length).toBe(1);
    expect(html).not.toContain('disabled');
  });
  it('while one removal runs: that row says Removing…, every button waits', () => {
    const html = renderToStaticMarkup(<HeldGateways held={HELD} removing={26} busy onRemove={() => {}} />);
    expect(html).toContain('Removing…');
    expect((html.match(/disabled=""/g) || []).length).toBe(3);
    expect(html).toContain('Wait until the current FreeSWITCH change has finished.');
  });
  it('while a delete runs (busy, no row removing): every button waits and says why', () => {
    const html = renderToStaticMarkup(<HeldGateways held={HELD} busy onRemove={() => {}} />);
    expect((html.match(/disabled=""/g) || []).length).toBe(3);
    expect(html).not.toContain('Removing…');
  });
  it('row texts without a server reason', () => {
    expect(heldReason({ reason: '  ' })).toBe('Not removed from FreeSWITCH yet.');
    expect(heldReason({ cleanup_file_left: true })).toBe('Removed from FreeSWITCH; a clean-up file is still on the server.');
    expect(heldAction({ cleanup_file_left: true })).toBe('Finish clean-up');
    expect(heldAction({})).toBe('Remove from FreeSWITCH');
  });
  it('only admins and super admins see and use it', () => {
    expect(canManageGateways('ADMIN')).toBe(true);
    expect(canManageGateways('SUPER_ADMIN')).toBe(true);
    for (const r of ['SUPERVISOR', 'OPERATOR', 'VIEWER', undefined]) expect(canManageGateways(r)).toBe(false);
  });
});

describe('gateway screen wiring', () => {
  const page = readFileSync(fileURLToPath(new URL('../pages/settings/TelephonyGateways.jsx', import.meta.url)), 'utf8');
  it('row Delete waits while a delete or removal runs (no silent no-op)', () => {
    expect(page).toMatch(/onClick=\{\(\) => setConfirmDel\(r\)\} disabled=\{working\}/);
  });
  it('the dialog gets a stable cancel handler', () => {
    expect(page).toContain('onCancel={cancelDelete}');
    expect(page).toMatch(/const cancelDelete = useCallback\(/);
  });
  it('a slow or lost answer points at the held list and both lists are refreshed', () => {
    expect((page.match(/catch \(e\) \{ showFailure\(e\); \}/g) || []).length).toBe(2);
    expect((page.match(/finally \{ busy\.current = false;[^}]*load\(\); \}/g) || []).length).toBe(2);
  });
});

describe('dialog keeps the focus while loading', () => {
  const src = readFileSync(fileURLToPath(new URL('../components/ui/ConfirmDialog.jsx', import.meta.url)), 'utf8');
  it('the panel is focusable and focused when loading starts', () => {
    expect(src).toContain('ref={panelRef} tabIndex={-1}');
    expect(src).toMatch(/if \(open && loading\) panelRef\.current\?\.focus\(\)/);
  });
});

describe('refused or failed deploy note on a gateway row', () => {
  it('refused: the reason, marked as a refusal', () => {
    expect(deployNote({ deploy_state: 'refused', deploy_message: 'Remove the deleted gateway from FreeSWITCH first, then deploy again.' }))
      .toBe('Last deploy refused: Remove the deleted gateway from FreeSWITCH first, then deploy again.');
  });
  it('failed: the reason', () => {
    expect(deployNote({ deploy_state: 'failed', deploy_message: 'FreeSWITCH could not load it.' })).toBe('FreeSWITCH could not load it.');
  });
  it('deployed, never, or no message: nothing', () => {
    expect(deployNote({ deploy_state: 'deployed', deploy_message: null })).toBe('');
    expect(deployNote({ deploy_state: 'refused', deploy_message: '' })).toBe('');
    expect(deployNote({ deploy_state: 'never' })).toBe('');
  });
});

describe('API client', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('held list and retry call the D-2 endpoints by row id', async () => {
    const calls = [];
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push([init.method, url]);
      return { ok: true, status: 200, json: async () => ({ gateways: [], runtime: 'removed' }) };
    }));
    const { api } = await import('../api/client.js');
    await api.gateways.held();
    await api.gateways.removeFromServer(26);
    expect(calls).toEqual([['GET', '/api/v1/gateways/held'], ['POST', '/api/v1/gateways/26/remove-from-server']]);
  });
});
