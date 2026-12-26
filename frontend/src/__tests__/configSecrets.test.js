// D4 — secrets in Config Center (screen side): hidden fields, masked review table, rollback availability,
// gateway files managed on the Gateways screen, admin wording for the new refusals.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
  MASK, MASK_CHANGED, SECRET_HINT, ROLLBACK_UNAVAILABLE_TIP, GATEWAYS_SCREEN,
  isSecretEntry, isMaskedEntry, secretInputValue, secretInputChange, secretValueForToggle,
  changeCellText, rollbackAvailable, isGatewayManaged, configErrorInfo,
} from '../platform/config/utils/secretFields.js';
import { describeChange } from '../platform/config/utils/metadataUtils.js';

const src = (p) => readFileSync(new URL(`../platform/config/${p}`, import.meta.url), 'utf8');
const masked = { key: 'password', value: MASK, enabled: true, sensitive: true, masked: true };
const emptySecret = { key: 'password', value: '', enabled: true, sensitive: true, masked: false };
const plain = { key: 'listen-ip', value: '127.0.0.1', enabled: true };

describe('hidden fields', () => {
  it('the backend flag decides (entry or metadata)', () => {
    expect(isSecretEntry(masked)).toBe(true);
    expect(isSecretEntry({ key: 'pin', metadata: { sensitive: true } })).toBe(true);
    expect(isSecretEntry(plain)).toBe(false);
    expect(isMaskedEntry(masked)).toBe(true);
    expect(isMaskedEntry(emptySecret)).toBe(false);
  });
  it('the input never shows the mask or a stored value, only what the admin typed', () => {
    expect(secretInputValue(MASK)).toBe('');
    expect(secretInputValue(undefined)).toBe('');
    expect(secretInputValue('n3w')).toBe('n3w');
  });
  it('clearing a hidden field keeps the current value: revert, never an empty string', () => {
    expect(secretInputChange(masked, '')).toEqual({ action: 'revert' });
    expect(secretInputChange(masked, 'n3w')).toEqual({ action: 'set', value: 'n3w' });
    expect(secretInputChange(emptySecret, '')).toEqual({ action: 'set', value: '' });
  });
  it('switching a hidden field on/off sends •••• (keep the live value), or the new value when one was typed', () => {
    expect(secretValueForToggle(masked, MASK)).toBe(MASK);
    expect(secretValueForToggle(masked, '')).toBe(MASK);
    expect(secretValueForToggle(masked, 'n3w')).toBe('n3w');
    expect(secretValueForToggle(plain, '127.0.0.1')).toBe('127.0.0.1');
  });
  it('the input is a password input with the hint, never prefilled from entry.value', () => {
    const s = src('RichInput.jsx');
    const block = s.slice(s.indexOf('if (isSecretEntry(entry))'), s.indexOf("// Read-only: editable=false"));
    expect(block).toMatch(/type="password"/);
    expect(block).toMatch(/value=\{typed\}/);
    expect(block).toMatch(/secretInputValue\(value\)/);
    expect(block).not.toMatch(/entry\.value/);
    expect(block).toContain('SECRET_HINT');
    expect(block).toMatch(/aria-describedby=\{masked \? hintId : undefined\}/);
    expect(block).toMatch(/<p id=\{hintId\}/);
    expect(block).toContain("'Not set'");
    expect(SECRET_HINT).toBe('Hidden for security. Leave as is to keep the current value, or type a new one to change it. If you edit the action that holds it, type the full password again.');
  });
  it('the card reverts an emptied hidden field and sends •••• on toggle', () => {
    const s = src('ConfigCard.jsx');
    expect(s).toMatch(/secretInputChange\(entry, val\)/);
    expect(s).toMatch(/onRevert\(entry\.key\)/);
    expect(s).toMatch(/secretValueForToggle\(entry, currentValue\)/);
    expect(src('ConfigSection.jsx')).toMatch(/onRevert=\{onRevert\}\s+disabled=\{disabled\}\s+onSelect/);
  });
});

describe('review table', () => {
  it('secret values are never shown; a new value reads "•••• (changed)"', () => {
    const d = describeChange(masked, MASK, 'n3w');
    expect(d.sensitive).toBe(true);
    expect(changeCellText(d, 'from')).toBe(MASK);
    expect(changeCellText(d, 'to')).toBe(MASK_CHANGED);
    expect(changeCellText({ ...d, to: MASK }, 'to')).toBe(MASK);
    expect(changeCellText({ ...d, to: '(disabled)' }, 'to')).toBe('(disabled)');
    expect(changeCellText(describeChange(emptySecret, '', 'n3w'), 'from')).toBe('—');
    expect(changeCellText({ ...d, from: '(unset)' }, 'from')).toBe('—');
    expect(changeCellText({ ...d, from: '(disabled)' }, 'from')).toBe('(disabled)');
    const p = describeChange(plain, '127.0.0.1', '0.0.0.0');
    expect(changeCellText(p, 'to')).toBe('0.0.0.0');
  });
  it('ChangeSummary uses the helper; the diff is shown as the server sent it (no unmasking)', () => {
    expect(src('ChangeSummary.jsx')).toMatch(/changeCellText\(c, 'from'\)[\s\S]*changeCellText\(c, 'to'\)/);
    expect(src('ConfigDiff.jsx')).not.toMatch(/••••|unmask/i);
  });
});

describe('history', () => {
  it('rollback is offered unless the version was saved without the key', () => {
    expect(rollbackAvailable({ rollback_available: false })).toBe(false);
    expect(rollbackAvailable({ rollback_available: true })).toBe(true);
    expect(rollbackAvailable({})).toBe(true);
  });
  it('a disabled "Rollback not available" with the reason; none for view-only files', () => {
    const s = src('ConfigHistory.jsx');
    expect(s).toContain('Rollback not available');
    // the reason is visible text, and the disabled button points at it
    expect(s).toMatch(/<button\s+type="button"\s+disabled\s+aria-describedby=\{`rollback-na-\$\{v\.id\}`\}/);
    expect(s).toMatch(/<p id=\{`rollback-na-\$\{v\.id\}`\}[^>]*>\{ROLLBACK_UNAVAILABLE_TIP\}<\/p>/);
    expect(s).not.toMatch(/title=\{ROLLBACK_UNAVAILABLE_TIP\}/);
    expect(s).toMatch(/!readOnly && rollbackAvailable\(v\)/);
    expect(ROLLBACK_UNAVAILABLE_TIP).toBe('This version was saved without the encryption key, so it cannot be restored exactly.');
  });
});

describe('gateway files', () => {
  it('a read-only gateway file is managed on the Gateways screen', () => {
    expect(isGatewayManaged('gateway:external:trunk1', true)).toBe(true);
    expect(isGatewayManaged('gateway:external:trunk1', false)).toBe(false);
    expect(isGatewayManaged('dialplan:default', true)).toBe(false);
  });
  it('ConfigPage shows the note with a link and offers no deploy for view-only files', () => {
    const s = src('ConfigPage.jsx');
    expect(s).toContain('Managed on the Gateways screen');
    expect(s).toMatch(/<Link to=\{GATEWAYS_SCREEN\}/);
    expect(GATEWAYS_SCREEN).toBe('/settings/gateways');
    expect(s).toMatch(/\{!readOnly && <ChangesBar/);
    expect(s).toMatch(/readOnly=\{readOnly\} onRollbackSuccess/);
  });
});

describe('refusals in the admin\'s words', () => {
  const err = (status, message, code) => Object.assign(new Error(message), { status, data: code ? { error: message, code } : { error: message } });
  it.each([
    ['MASKED_VALUE_NOT_WRITTEN', 422, /Type the full password again/],
    ['GATEWAY_FILE_MANAGED', 403, /managed on the Gateways screen/],
    ['GATEWAY_OWNERSHIP_UNKNOWN', 503, /Could not check whether this file belongs to a tenant gateway/],
    ['FS_GROUP_NOT_APPLIED', 409, /FreeSWITCH group/],
    ['ROLLBACK_NOT_AVAILABLE', 409, /saved without the encryption key/],
    ['ROLLBACK_KEY_UNAVAILABLE', 409, /different encryption key/],
    ['FS_OWNER_NOT_KEPT', 409, /owner could not be kept, so the change was not written/],
  ])('%s', (code, status, re) => {
    const i = configErrorInfo(err(status, 'raw', code));
    expect(i.message).toMatch(re);
    expect(i.isDrift).toBe(false);
  });
  it('recognised from status + text when the API sends no code', () => {
    expect(configErrorInfo(err(422, `A hidden value (${MASK}) cannot be written to the file.`)).code).toBe('MASKED_VALUE_NOT_WRITTEN');
    expect(configErrorInfo(err(503, 'Config Center could not check whether this file belongs to a tenant SIP gateway')).code).toBe('GATEWAY_OWNERSHIP_UNKNOWN');
    expect(configErrorInfo(err(409, 'x.xml could not be given its FreeSWITCH group (gid 5)')).isDrift).toBe(false);
  });
  it('drift is recognised by its code first, text as fallback', () => {
    expect(configErrorInfo(err(409, 'any wording', 'configuration_drift')).isDrift).toBe(true);
    expect(configErrorInfo(err(409, 'Configuration changed outside the UI', 'FS_OWNER_NOT_KEPT')).isDrift).toBe(false);
  });
  it('dialplan hints are linked to their inputs', () => {
    const s = src('renderers/ExtensionPanel.jsx');
    expect(s).toMatch(/aria-describedby=\{String\(cond\.expression[^}]*`masked-hint-\$\{cond\.id\}`/);
    expect(s).toMatch(/<p id=\{`masked-hint-\$\{cond\.id\}`\}/);
    expect(s).toMatch(/aria-describedby=\{String\(action\.data[^}]*`masked-hint-\$\{action\.id\}`/);
    expect(s).toMatch(/<p id=\{`masked-hint-\$\{action\.id\}`\}/);
  });
  it('only a real drift is a drift; other errors keep the server text', () => {
    expect(configErrorInfo(err(409, 'Configuration changed outside the UI since you loaded this page.')).isDrift).toBe(true);
    expect(configErrorInfo(err(409, 'A record with this value already exists')).isDrift).toBe(false);
    expect(configErrorInfo(err(500, 'Reload failed')).message).toBe('Reload failed');
  });
  it('the deploy hook uses it for preview, deploy and rollback', () => {
    expect(src('hooks/useDeployment.js').match(/configErrorInfo\(err\)/g)).toHaveLength(3);
    expect(src('hooks/useDeployment.js')).not.toMatch(/err\.status === 409/);
  });
});

describe('/summary', () => {
  it('the dashboard uses only the version number of the active version (no file text)', () => {
    const s = src('ConfigDashboard.jsx');
    expect(s).not.toMatch(/xml_content|xmlContent/);
    expect(s.match(/activeVersion\.\w+/g)).toEqual(['activeVersion.version_num']);
  });
});
