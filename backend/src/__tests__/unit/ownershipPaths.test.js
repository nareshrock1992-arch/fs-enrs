// R1 QA ARCH-3: dialplan paths are recognised by whole folder names only, nearest folder wins.
import { describe, it, expect } from 'vitest';
import { isDialplanPath, classifyFile } from '../../../platform/configuration/ownership/ownership.js';

describe('isDialplanPath — whole folder names, nearest anchor wins', () => {
  it.each([
    ['/opt/freeswitch/etc/freeswitch/dialplan/default.xml', true],
    ['/etc/freeswitch/dialplan/default/enrs_ivr.xml', true],
    ['dialplan/public.xml', true],
    ['C:\\fs\\conf\\dialplan\\default.xml', true],
    ['/opt/mydialplan/conf/vars.xml', false],
    ['/opt/mydialplan/conf/autoload_configs/switch.conf.xml', false],
    ['/opt/dialplan/conf/autoload_configs/switch.conf.xml', false],
    ['/opt/dialplan/conf/sip_profiles/external/gw.xml', false],
    ['/etc/freeswitch/vars.xml', false],
  ])('%s → %s', (p, want) => {
    expect(isDialplanPath(p)).toBe(want);
  });

  it('callcenter.conf.xml under a folder named "dialplan" higher up is still the FS-CC file', () => {
    expect(classifyFile('/opt/dialplan/conf/autoload_configs/callcenter.conf.xml', '<configuration/>')).toMatchObject({ owner: 'fscc', writable: false });
  });
});
