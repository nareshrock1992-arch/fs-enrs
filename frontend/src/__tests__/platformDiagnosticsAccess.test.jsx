// 0a — the Deployment page's Diagnostics tab and the Settings page's ESL card are
// SUPER_ADMIN only (the API answers 403 to every other role).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const state = vi.hoisted(() => ({ user: null, activeTenantId: null }));
vi.mock('../store/authStore.js', () => ({ useAuthStore: (sel) => sel(state) }));
vi.mock('../api/client.js', () => ({ api: new Proxy({}, { get: () => new Proxy({}, { get: () => vi.fn(() => new Promise(() => {})) }) }) }));

const { default: DeploymentDashboard } = await import('../pages/deployment/DeploymentDashboard.jsx');
const { default: SettingsPage } = await import('../pages/settings/SettingsPage.jsx');

const ROLES = ['SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'OPERATOR', 'VIEWER'];
beforeEach(() => { state.user = null; });

describe('Deployment page: Diagnostics tab', () => {
  it.each(ROLES)('%s', (role) => {
    state.user = { id: 1, role };
    const html = renderToStaticMarkup(<DeploymentDashboard />);
    expect(html).toContain('Deployment Dashboard');
    expect(html.includes('Diagnostics')).toBe(role === 'SUPER_ADMIN');
    // The tab bar only appears with two tabs; tenant roles get no lone "IVR Flows" tab.
    expect(html.includes('IVR Flows')).toBe(role === 'SUPER_ADMIN');
  });
});

describe('Settings page: ESL status card', () => {
  it.each(['SUPER_ADMIN', 'ADMIN'])('%s', (role) => {
    state.user = { id: 1, role };
    const html = renderToStaticMarkup(<SettingsPage />);
    expect(html).toContain('Settings');
    expect(html.includes('SIPCommunication Engine')).toBe(role === 'SUPER_ADMIN');
  });
});
