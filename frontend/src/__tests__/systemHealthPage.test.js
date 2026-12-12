// OPS-10 — fs-enrs System health: only super admins see the menu entry (the server
// answers 403 to everyone else), and the page's wording helpers match fs-cc.
import { describe, it, expect } from 'vitest';
import { visibleNav } from '../auth/permissions.js';
import { NAV } from '../components/layout/navigation.js';
import { bannerText, uptimeText, loadErrorText } from '../pages/admin/SystemHealth.jsx';

const links = (role) => visibleNav(NAV, { role }).flatMap((n) => (n.children ? n.children : [n])).map((c) => c.to);

describe('System Health menu entry', () => {
  it('super admin sees it under Administration', () => {
    expect(links('SUPER_ADMIN')).toContain('/system-health');
  });
  it.each(['ADMIN', 'SUPERVISOR', 'OPERATOR', 'VIEWER'])('%s does not', (role) => {
    expect(links(role)).not.toContain('/system-health');
  });
});

describe('wording (same as the fs-cc page)', () => {
  it('banner', () => {
    expect(bannerText({ bad: 0, warn: 0 }).title).toBe('Everything looks fine');
    expect(bannerText({ bad: 0, warn: 1 }).title).toBe('1 thing needs attention');
    expect(bannerText({ bad: 2, warn: 0 }, [{ id: 'fs-running', status: 'bad' }]).sub).toMatch(/Calls may not be working/);
  });
  it('uptime', () => {
    expect(uptimeText(6 * 86400 + 7200)).toBe('6 days 2 h');
  });
});

describe('load error wording', () => {
  it('fs-cc unreachable → plain sentence per reason', () => {
    const e = (reason) => Object.assign(new Error('FSCC_UNAVAILABLE'), { status: 503, data: { error: 'FSCC_UNAVAILABLE', reason } });
    expect(loadErrorText(e('timeout'))).toBe('The contact center server runs these checks, and it did not answer in time.');
    expect(loadErrorText(e('not_configured'))).toMatch(/link to it is not set up/);
    expect(loadErrorText(e('http_500'))).toMatch(/answered with an error/);
    expect(loadErrorText(new Error('Could not reach the server. Try again.'))).toBe('Could not reach the server. Try again.');
  });
});
