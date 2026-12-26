// 0d test fixture: for unit tests whose subject is NOT the session layer (routes, tenant scope, rbac …) and whose
// database is a stub. Every verified token is treated as a live session, exactly as the token says — so these tests
// keep proving their own rules. The session rules themselves are tested in sessions*.test.js against the real
// module (and a real database). Usage, before the dynamic imports of the code under test:
//   vi.mock('../../services/sessionService.js', async (orig) =>
//     (await import('../fixtures/trustedSessions.js')).trustedSessions(await orig()));
export function trustedSessions(actual) {
  return {
    ...actual,
    checkAccess: async (claims) => ({
      ok: true,
      expiresAt: new Date(Date.now() + 12 * 3600 * 1000),
      user: { ...claims, sid: claims.sid ?? null },
    }),
  };
}
