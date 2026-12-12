// OPS-10 — fs-enrs System health: only super admins see the menu entry (the server
// answers 403 to everyone else), and the page's wording helpers match fs-cc.
import { describe, it, expect } from 'vitest';
import { visibleNav } from '../auth/permissions.js';
import { NAV } from '../components/layout/navigation.js';
import { bannerText, uptimeText } from '../pages/admin/SystemHealth.jsx';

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
