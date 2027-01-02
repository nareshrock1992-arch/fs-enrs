// PR-C (B-4): the one place that decides which FreeSWITCH dialplan context a transfer
// uses. No caller chooses it: not a flow step, not the browser. Today every tenant's
// extensions are reached through the stock "default" context (the IVR numbers file
// enrs_ivr.xml is written there), so the answer is "default" for every tenant. The
// per-tenant context resolver (MTT-02, REL-2) replaces the body of this function;
// callers pass the tenant that owns the call so nothing else has to change then.
export const DEFAULT_TRANSFER_CONTEXT = 'default';

// eslint-disable-next-line no-unused-vars -- the tenant decides the context from REL-2 on
export function transferContextFor(tenantId) {
  return DEFAULT_TRANSFER_CONTEXT;
}
