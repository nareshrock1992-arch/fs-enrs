// Batch 2 — emergency fixes (screen side).
//   0e        the Audit Log menu entry: Super Admin and tenant Admin (the server scopes the admin to its tenant).
//   006 / 007 the ERS screen cannot change the not-available settings (the API refuses changes as well).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { visibleNav } from '../auth/permissions.js';
import { NAV } from '../components/layout/navigation.js';

const links = (role) => visibleNav(NAV, { role }).flatMap((n) => (n.children ? n.children : [n])).map((c) => c.to);

describe('Audit Log menu entry (0e)', () => {
  it.each(['SUPER_ADMIN', 'ADMIN'])('%s sees it', (role) => expect(links(role)).toContain('/audit'));
  it.each(['SUPERVISOR', 'OPERATOR', 'VIEWER'])('%s does not', (role) => expect(links(role)).not.toContain('/audit'));
});

describe('ERS screen: not-available settings are read-only (ISSUE-006 / ISSUE-007)', () => {
  const src = readFileSync(new URL('../pages/ers/ErsConfigList.jsx', import.meta.url), 'utf8');
  const advanced = src.slice(src.indexOf('Advanced · not enforced yet'), src.indexOf('</section>', src.indexOf('Advanced · not enforced yet')));

  it('the Advanced section says the settings are not enforced', () => {
    expect(advanced).toMatch(/Calls do not use these settings yet, so they cannot be changed\. Saved values are kept/);
  });
  it('no input in the Advanced section can change a value', () => {
    expect(advanced).not.toMatch(/onChange/);
    expect((advanced.match(/<input /g) || []).length).toBe((advanced.match(/disabled readOnly/g) || []).length);
    for (const k of ['conference_lock', 'auto_destroy', 'allow_external', 'allow_duplicate_responders', 'moderator_required',
      'max_participants', 'bridge_timeout_sec']) expect(advanced).toContain(k);
  });
  it('"Moderator Joins" is only selectable when it is the saved value', () => {
    expect(src).toMatch(/<option value="MODERATOR_JOIN" disabled=\{form\.recording_trigger !== 'MODERATOR_JOIN'\}>/);
    expect(src).toMatch(/Moderator Joins — not available yet/);
  });
  it('the saved values are still sent back unchanged on save', () => {
    for (const k of ['max_participants', 'conference_lock', 'bridge_timeout_sec', 'moderator_required']) {
      expect(src).toMatch(new RegExp(`${k}:\\s+(Number\\()?form\\.${k}`));
    }
  });
});
