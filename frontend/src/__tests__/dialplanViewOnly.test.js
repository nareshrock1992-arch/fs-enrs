// R1 T5 — view-only dialplan files in the UI (the backend enforces it; the UI must explain it and offer no Deploy).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { viewOnlyOwner, findingLabel } from '../platform/config/inspectionView.js';

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(srcRoot, rel), 'utf8');

describe('Config Center — view-only banner', () => {
  it('names the owner in plain words; anything unknown is "not managed by FS-ENRS"', () => {
    expect(viewOnlyOwner({ owner: 'customer' })).toBe('customer file');
    expect(viewOnlyOwner({ owner: 'sample' })).toBe('FreeSWITCH sample file');
    expect(viewOnlyOwner({ owner: 'enrs-legacy' })).toMatch(/legacy/);
    expect(viewOnlyOwner({ owner: 'enrs' })).toMatch(/changed by hand/);
    expect(viewOnlyOwner(null)).toBe('not managed by FS-ENRS');
  });

  it('the hook passes readOnly/ownership from the API', () => {
    const hook = read('platform/config/hooks/useConfigProvider.js');
    expect(hook).toMatch(/setReadOnly\(Boolean\(data\.readOnly\)\)/);
    expect(hook).toMatch(/setOwnership\(data\.ownership \?\? null\)/);
  });

  it('ConfigPage shows the banner and offers no Deploy bar when the file is view-only', () => {
    const page = read('platform/config/ConfigPage.jsx');
    // D4-d: a tenant gateway file gets its own note ("Managed on the Gateways screen") instead of this banner.
    expect(page).toMatch(/\{readOnly && !gatewayManaged && \(\s*<div[^>]*data-testid="view-only-banner"/s);
    expect(page).toMatch(/\{!readOnly && <ChangesBar/);
  });
});

describe('IVR Diagnostics — conflicting legacy extensions', () => {
  const src = read('pages/deployment/DeploymentDashboard.jsx');

  it('no longer offers the one-click Disable (it edited customer files)', () => {
    expect(src).not.toMatch(/disableLegacyExtension/);
    expect(src).not.toMatch(/disableConflict/);
  });

  it('explains instead: view only, ask the FreeSWITCH admin, controlled fix in R3', () => {
    expect(src).toMatch(/data-testid="legacy-conflict-note"/);
    expect(src).toMatch(/View only: FS-ENRS does not change customer dialplan files/);
    expect(src).toMatch(/\(R3\)/);
  });
});

describe('inspection labels for the checkpoint fixes', () => {
  it('route-level "unverified" findings explain themselves; "unreachable" does not over-claim', () => {
    expect(findingLabel({ owner: 'customer', severity: 'unverified', detail: 'destination "${x}" in "default" is only known during the call' }))
      .toBe('Customer · not verifiable: destination "${x}" in "default" is only known during the call');
    expect(findingLabel({ owner: 'sample', severity: 'unreachable', classes: ['call_listening'], applications: ['eavesdrop'] }))
      .toMatch(/other entry points not checked/);
  });
});
