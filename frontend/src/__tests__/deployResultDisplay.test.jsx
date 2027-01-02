// 0c fix round 1: the deploy result in plain words (four outcomes) and the NOT LOADED chip's accessible name.
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StatusChip, deployResultTitle } from '../pages/deployment/DeploymentDashboard.jsx';

const title = (report) => renderToStaticMarkup(<p>{deployResultTitle(report)}</p>);

describe('deploy result title', () => {
  it('success / written_not_loaded / refused / failed_restored', () => {
    expect(title({ status: 'success', outcome: 'success' })).toBe('<p>Deployment succeeded</p>');
    expect(title({ status: 'written_not_loaded', outcome: 'written_not_loaded' }))
      .toBe('<p>Files written, not loaded (FreeSWITCH did not answer)</p>');
    expect(title({ status: 'failed', outcome: 'refused' })).toBe('<p>Deployment refused: nothing was changed</p>');
    expect(title({ status: 'failed', outcome: 'failed_restored' }))
      .toBe('<p>Deployment failed: the previous IVR files were put back</p>');
    expect(title({ status: 'failed', outcome: 'failed' })).toBe('<p>Deployment failed</p>');
    expect(title({ status: 'failed', outcome: 'recovery_required' }))
      .toBe('<p>Deployment failed and the rollback stopped: the IVR files need checking</p>');
  });
});

describe('NOT LOADED chip', () => {
  it('has an aria-label with the same plain words as its tooltip (history "partial" and written_not_loaded)', () => {
    for (const status of ['partial', 'written_not_loaded']) {
      const html = renderToStaticMarkup(<StatusChip status={status} />);
      expect(html).toContain('NOT LOADED');
      expect(html).toMatch(/aria-label="NOT LOADED: Files written, not loaded: FreeSWITCH did not answer\./);
      expect(html).toMatch(/title="Files written, not loaded/);
    }
  });
  it('chips without a tooltip get no aria-label (unchanged)', () => {
    expect(renderToStaticMarkup(<StatusChip status="pass" />)).not.toContain('aria-label');
  });
});
