/**
 * 0-G2 Stage A — services/secretBox.js (plan §3 "Cipher", "Key file"; AC6, AC8).
 * Keys are generated per test run in a temp folder; no real key is used or kept.
 *
 *  SB-1  round trip; random IV (same value twice → different text); format v1:<keyId>:<iv>:<tag>:<ct>
 *  SB-2  wrong key, tampered tag / ciphertext, bad format → GATEWAY_SECRET_UNREADABLE (never '')
 *  SB-3  associated data: another gateway id or another tenant → refused
 *  SB-4  key file: unset / missing / not 64 hex / 65 chars → refused with a code; never the key in a message
 *  SB-5  group/world-readable key file → warning (POSIX only), still used
 *  SB-6  old key (rotation): decrypts, reported as not current; keyed fingerprints under both keys
 *  SB-7  no key: keyedChecksum null, gatewayKeyStatus reports the code
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { config } from '../../config/index.js';
import {
  encryptSecret, decryptSecret, readKeyFile, resetSecretBoxCache, gatewayKeyStatus, gatewayKeyAvailable,
  keyedChecksum, keyedChecksumCandidates, secretKeyId, SecretBoxError,
} from '../../services/secretBox.js';

const dir = mkdtempSync(path.join(tmpdir(), 'secretbox-'));
const keyHex = () => randomBytes(32).toString('hex');
function keyFile(name, content, mode = 0o400) {
  const p = path.join(dir, name);
  try { chmodSync(p, 0o600); } catch { /* new file */ }
  writeFileSync(p, content);
  try { chmodSync(p, mode); } catch { /* Windows */ }
  return p;
}
const HEX_A = keyHex();
const HEX_B = keyHex();
const KEY_A = keyFile('a.key', `${HEX_A}\n`);
const KEY_B = keyFile('b.key', HEX_B);
const use = (keyFilePath, oldKeyFilePath = '') => {
  config.gatewaySecrets.keyFile = keyFilePath;
  config.gatewaySecrets.oldKeyFile = oldKeyFilePath;
  resetSecretBoxCache();
};
const ids = { label: 'sip_gateways.password:v1', rowId: 7, tenantId: 3 };
const codeOf = (fn) => { try { fn(); return null; } catch (e) { expect(e).toBeInstanceOf(SecretBoxError); return e.code; } };

beforeEach(() => use(KEY_A));
afterAll(() => { use(''); rmSync(dir, { recursive: true, force: true }); });

describe('SB-1 round trip and format', () => {
  it('decrypts to the same value; two encryptions differ (random IV); v1 format with the key id', () => {
    const a = encryptSecret('trunk-pw-é$&<>', ids);
    const b = encryptSecret('trunk-pw-é$&<>', ids);
    expect(a).not.toBe(b);
    const parts = a.split(':');
    expect(parts).toHaveLength(5);
    expect(parts[0]).toBe('v1');
    expect(parts[1]).toMatch(/^[0-9a-f]{8}$/);
    expect(parts[1]).toBe(gatewayKeyStatus().keyId);
    expect(HEX_A.toLowerCase().startsWith(parts[1])).toBe(false);          // the id is not a piece of the key
    expect(Buffer.from(parts[2], 'base64')).toHaveLength(12);
    expect(Buffer.from(parts[3], 'base64')).toHaveLength(16);
    expect(a).not.toContain('trunk-pw');
    expect(decryptSecret(a, ids)).toEqual({ plain: 'trunk-pw-é$&<>', keyId: parts[1], current: true });
    expect(secretKeyId(a)).toBe(parts[1]);
  });

  it('an empty value is not encrypted', () => {
    expect(codeOf(() => encryptSecret('', ids))).toBe('SECRET_EMPTY');
  });
});

describe('SB-2 wrong key, tampering, bad format', () => {
  it('another key (same id slot forged) or an unknown key id → GATEWAY_SECRET_UNREADABLE', () => {
    const enc = encryptSecret('pw-1', ids);
    use(KEY_B);
    expect(codeOf(() => decryptSecret(enc, ids))).toBe('GATEWAY_SECRET_UNREADABLE');
    // forge: B's key id on A's ciphertext → the tag check fails
    const forged = ['v1', gatewayKeyStatus().keyId, ...enc.split(':').slice(2)].join(':');
    expect(codeOf(() => decryptSecret(forged, ids))).toBe('GATEWAY_SECRET_UNREADABLE');
  });

  it('a changed tag or ciphertext is refused', () => {
    const enc = encryptSecret('pw-2', ids).split(':');
    const flip = (b64) => { const b = Buffer.from(b64, 'base64'); b[0] ^= 1; return b.toString('base64'); };
    expect(codeOf(() => decryptSecret([...enc.slice(0, 3), flip(enc[3]), enc[4]].join(':'), ids))).toBe('GATEWAY_SECRET_UNREADABLE');
    expect(codeOf(() => decryptSecret([...enc.slice(0, 4), flip(enc[4])].join(':'), ids))).toBe('GATEWAY_SECRET_UNREADABLE');
  });

  it('anything not in the v1 format is refused, never returned as empty', () => {
    for (const bad of ['', 'plain-password', 'v2:aaaaaaaa:a:b:c', 'v1:zz:a:b:c', 'v1:aaaaaaaa:a:b', null, undefined, 42]) {
      expect(codeOf(() => decryptSecret(bad, ids))).toBe('GATEWAY_SECRET_UNREADABLE');
    }
  });
});

describe('SB-3 associated data binds the value to its row and tenant (AC6)', () => {
  it('another gateway id, another tenant, or another label does not decrypt', () => {
    const enc = encryptSecret('pw-3', ids);
    expect(codeOf(() => decryptSecret(enc, { ...ids, rowId: 8 }))).toBe('GATEWAY_SECRET_UNREADABLE');
    expect(codeOf(() => decryptSecret(enc, { ...ids, tenantId: 4 }))).toBe('GATEWAY_SECRET_UNREADABLE');
    expect(codeOf(() => decryptSecret(enc, { ...ids, tenantId: null }))).toBe('GATEWAY_SECRET_UNREADABLE');
    expect(codeOf(() => decryptSecret(enc, { ...ids, label: 'other' }))).toBe('GATEWAY_SECRET_UNREADABLE');
    expect(decryptSecret(enc, ids).plain).toBe('pw-3');
  });
});

describe('SB-4 key file formats', () => {
  const cases = {
    'not set': '',
    'missing file': path.join(dir, 'nope.key'),
    'too short': keyFile('short.key', HEX_A.slice(0, 63)),
    '65 characters': keyFile('long.key', `${HEX_A}0`),
    'not hex': keyFile('nothex.key', `${HEX_A.slice(0, 63)}g`),
    'raw 32 bytes': keyFile('raw.key', randomBytes(32)),
    'base64': keyFile('b64.key', randomBytes(32).toString('base64')),
  };
  for (const [what, file] of Object.entries(cases)) {
    it(`${what}: refused, no key loaded, message without the file content`, () => {
      use(file);
      const s = gatewayKeyStatus();
      expect(s.available).toBe(false);
      expect(gatewayKeyAvailable()).toBe(false);
      expect(['GATEWAY_KEY_MISSING', 'GATEWAY_KEY_INVALID']).toContain(s.code);
      expect(codeOf(() => encryptSecret('pw', ids))).toBe(s.code);
      try { readKeyFile(file); } catch (e) { expect(e.message).not.toContain(HEX_A.slice(0, 16)); }
    });
  }

  it('upper-case hex and a trailing newline are accepted', () => {
    use(keyFile('upper.key', `${HEX_B.toUpperCase()}\r\n`));
    expect(gatewayKeyStatus().available).toBe(true);
  });
});

describe('SB-5 permissions warning', () => {
  const captureStderr = (fn) => {
    const out = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    try { fn(); } finally { spy.mockRestore(); }
    return out.join('');
  };
  it.skipIf(process.platform === 'win32')('a group/world-readable key file is used, with a warning that names no path or key', () => {
    const hex = keyHex();
    const p = keyFile('open.key', hex, 0o644);
    let loaded;
    const text = captureStderr(() => { loaded = readKeyFile(p); });
    expect(loaded.id).toMatch(/^[0-9a-f]{8}$/);
    expect(text).toContain('GATEWAY_KEY_FILE_PERMISSIONS');
    expect(text).not.toContain(p);
    expect(text).not.toContain(hex.slice(0, 16));
    expect(captureStderr(() => readKeyFile(keyFile('strict.key', keyHex(), 0o400)))).not.toContain('GATEWAY_KEY_FILE_PERMISSIONS');
  });
});

describe('SB-6 rotation (GATEWAY_KEY_FILE_OLD)', () => {
  it('a value under the old key decrypts and is reported as not current; fingerprints exist under both keys', () => {
    const old = encryptSecret('pw-old', ids);
    const oldId = gatewayKeyStatus().keyId;
    use(KEY_B, KEY_A);
    const s = gatewayKeyStatus();
    expect(s.oldKeyId).toBe(oldId);
    expect(s.keyId).not.toBe(oldId);
    expect(decryptSecret(old, ids)).toEqual({ plain: 'pw-old', keyId: oldId, current: false });
    const cands = keyedChecksumCandidates('body');
    expect(cands).toHaveLength(2);
    expect(cands[0]).toBe(keyedChecksum('body'));
    expect(new Set(cands).size).toBe(2);
  });
});

describe('SB-7 no key', () => {
  it('keyed fingerprint null, status with a code, decrypt refused with GATEWAY_KEY_MISSING', () => {
    const enc = encryptSecret('pw-4', ids);
    use('');
    expect(keyedChecksum('x')).toBeNull();
    expect(keyedChecksumCandidates('x')).toEqual([]);
    expect(gatewayKeyStatus()).toEqual({ available: false, keyId: null, oldKeyId: null, code: 'GATEWAY_KEY_MISSING' });
    expect(codeOf(() => decryptSecret(enc, ids))).toBe('GATEWAY_KEY_MISSING');
  });

  it('keyed fingerprint is 64 hex (fits deployed_checksum CHECK) and differs from a plain SHA-256', async () => {
    const { createHash } = await import('crypto');
    const k = keyedChecksum('gateway body');
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(k).not.toBe(createHash('sha256').update('gateway body').digest('hex'));
  });
});
