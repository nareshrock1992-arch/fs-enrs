import { describe, it, expect } from 'vitest';
import { gatewayPayload } from '../pages/settings/gatewayForm.js';

const FORM = {
  name: 'avaya_main', type: 'avaya', host: '10.0.0.5', port: '5070', sip_domain: '  avaya.example.com ',
  username: 'u', password: '', register: true, caller_id_in_from: false, is_default_outbound: false, is_active: true,
};

describe('gatewayPayload', () => {
  it('create: sends the flag, a number port and a trimmed domain', () => {
    const p = gatewayPayload({ ...FORM, is_default_outbound: true }, {});
    expect(p).toMatchObject({ is_default_outbound: true, port: 5070, sip_domain: 'avaya.example.com' });
  });

  it('edit: an unchanged "default outbound" is left out (a stale form cannot undo another admin)', () => {
    expect(gatewayPayload(FORM, { id: 7, is_default_outbound: false })).not.toHaveProperty('is_default_outbound');
    expect(gatewayPayload({ ...FORM, is_default_outbound: true }, { id: 7, is_default_outbound: true }))
      .not.toHaveProperty('is_default_outbound');
  });

  it('edit: a changed flag is sent', () => {
    expect(gatewayPayload({ ...FORM, is_default_outbound: true }, { id: 7, is_default_outbound: false }).is_default_outbound).toBe(true);
    expect(gatewayPayload(FORM, { id: 7, is_default_outbound: true }).is_default_outbound).toBe(false);
  });

  it('empty domain becomes null; bad port falls back to 5060', () => {
    expect(gatewayPayload({ ...FORM, sip_domain: '   ', port: '' }, {})).toMatchObject({ sip_domain: null, port: 5060 });
  });
});
