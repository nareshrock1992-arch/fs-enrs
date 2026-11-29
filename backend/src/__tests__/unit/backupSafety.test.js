// R1 T6 — backup safety and persistence (owner decision 7). Temporary dirs and fake mount tables only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'fs';
import { promises as fsp } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { BackupManager } from '../../../platform/configuration/deploy/BackupManager.js';
import { checkBackupPersistence, parseMountinfo, mountFor, SENTINEL } from '../../../platform/health/backupPersistence.js';
import { PlatformHealthChecker } from '../../../platform/health/PlatformHealthChecker.js';

let root;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'r1-bk-')); process.env.PLATFORM_DATA_DIR = path.join(root, 'data'); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); delete process.env.PLATFORM_DATA_DIR; vi.restoreAllMocks(); });

describe('BackupManager — a backup only counts when it reads back identical', () => {
  it('writes and verifies', async () => {
    const src = path.join(root, 'default.xml');
    writeFileSync(src, '<include>x</include>');
    const p = await new BackupManager().backup('dialplan:default', src);
    expect(readFileSync(p, 'utf8')).toBe('<include>x</include>');
  });

  it('a corrupted copy throws BACKUP_VERIFY_FAILED (the deploy then stops before any write)', async () => {
    const src = path.join(root, 'default.xml');
    writeFileSync(src, '<include>x</include>');
    const real = fsp.readFile.bind(fsp);
    let n = 0;
    vi.spyOn(fsp, 'readFile').mockImplementation(async (p, enc) => (++n === 2 ? 'corrupted' : real(p, enc)));
    await expect(new BackupManager().backup('dialplan:default', src)).rejects.toMatchObject({ code: 'BACKUP_VERIFY_FAILED' });
  });
});

const MOUNT_ROOT_ONLY = '22 1 0:21 / / rw,relatime - overlay overlay rw\n';
const MOUNT_VOLUME = MOUNT_ROOT_ONLY + '41 22 8:1 /var/lib/docker/volumes/enrs_platform_data/_data /var/lib/fs-enrs/data rw,relatime - ext4 /dev/sda1 rw\n';
const MOUNT_TMPFS = MOUNT_ROOT_ONLY + '41 22 0:50 / /var/lib/fs-enrs/data rw - tmpfs tmpfs rw\n';
const ANON = 'a'.repeat(64);
const MOUNT_ANON = MOUNT_ROOT_ONLY + `41 22 8:1 /var/lib/docker/volumes/${ANON}/_data /var/lib/fs-enrs/data rw - ext4 /dev/sda1 rw\n`;
const HOST_EXT4 = '22 1 8:2 / / rw,relatime - ext4 /dev/sda2 rw\n';
const HOST_TMP = HOST_EXT4 + '30 22 0:30 / /tmp rw - tmpfs tmpfs rw\n';
const io = ({ container = false, mountinfo = MOUNT_VOLUME, existing = new Set(), cgroup = '0::/', env = {}, writeFails = false } = {}) => {
  const written = [];
  return {
    written,
    env,
    exists: async (p) => (p === '/.dockerenv' ? container : existing.has(p)),
    readText: async (p) => (p === '/proc/self/mountinfo' ? mountinfo : p === '/proc/1/cgroup' ? cgroup : ''),
    writeText: async (p) => { if (writeFails) throw new Error('EROFS'); written.push(p); existing.add(p); },
  };
};
const DIR = '/var/lib/fs-enrs/data/config-backups';
const SENT = `/var/lib/fs-enrs/data/${SENTINEL}`;

describe('persistence — writable is never enough', () => {
  it('host directory on a normal disk is reported honestly', async () => {
    expect(await checkBackupPersistence('/opt/fs-enrs/data/config-backups', io({ mountinfo: HOST_EXT4 }))).toMatchObject({ status: 'ok', kind: 'host-directory' });
  });

  it('B3: host directory on tmpfs → NOT persistent', async () => {
    const r = await checkBackupPersistence('/tmp/data/config-backups', io({ mountinfo: HOST_TMP }));
    expect(r).toMatchObject({ status: 'warn', kind: 'not-persistent' });
    expect(r.detail).toMatch(/PLATFORM_DATA_DIR/);
  });

  it('container writable layer only → NOT persistent (warn)', async () => {
    const r = await checkBackupPersistence(DIR, io({ container: true, mountinfo: MOUNT_ROOT_ONLY }));
    expect(r).toMatchObject({ status: 'warn', kind: 'not-persistent' });
    expect(r.detail).toMatch(/NOT persistent/);
  });

  it('B1: container without /.dockerenv (cgroup v2, Podman, Kubernetes) is still detected', async () => {
    expect(await checkBackupPersistence(DIR, io({ mountinfo: MOUNT_ROOT_ONLY, cgroup: '0::/' }))).toMatchObject({ kind: 'not-persistent' });
    const ext4Root = '22 1 8:2 / / rw - ext4 /dev/sda2 rw\n';
    expect(await checkBackupPersistence(DIR, io({ mountinfo: ext4Root, env: { KUBERNETES_SERVICE_HOST: '10.0.0.1' } }))).toMatchObject({ kind: 'not-persistent' });
  });

  it('tmpfs mount → NOT persistent', async () => {
    expect(await checkBackupPersistence(DIR, io({ container: true, mountinfo: MOUNT_TMPFS }))).toMatchObject({ kind: 'not-persistent' });
  });

  it('B2: an anonymous Docker volume is NOT reported as persistent', async () => {
    const r = await checkBackupPersistence(DIR, io({ container: true, mountinfo: MOUNT_ANON }));
    expect(r).toMatchObject({ status: 'warn', kind: 'anonymous-volume' });
  });

  it('named volume mount → persistent; sentinel written once, only after the mount check', async () => {
    const fake = io({ container: true });
    expect(await checkBackupPersistence(DIR, fake)).toMatchObject({ status: 'ok', kind: 'persistent-volume' });
    expect(fake.written).toEqual([SENT]);
    await checkBackupPersistence(DIR, fake);
    expect(fake.written).toHaveLength(1);
  });

  it('a sentinel file on the container layer never makes it persistent', async () => {
    const fake = io({ container: true, mountinfo: MOUNT_ROOT_ONLY, existing: new Set([SENT, `/${SENTINEL}`]) });
    expect(await checkBackupPersistence(DIR, fake)).toMatchObject({ kind: 'not-persistent' });
    expect(fake.written).toEqual([]);
  });

  it('B5: a read-only volume (marker cannot be written) is still reported persistent', async () => {
    expect(await checkBackupPersistence(DIR, io({ container: true, writeFails: true }))).toMatchObject({ status: 'ok', kind: 'persistent-volume' });
  });

  it('unreadable mount table → unknown (warn), never "persistent"', async () => {
    expect(await checkBackupPersistence(DIR, io({ container: true, mountinfo: '' }))).toMatchObject({ status: 'warn', kind: 'unknown' });
    expect(await checkBackupPersistence(DIR, io({ mountinfo: '' }))).toMatchObject({ status: 'warn', kind: 'unknown' });
  });

  it('mountinfo parsing (escaped spaces) and longest-prefix match', () => {
    const mounts = parseMountinfo('1 0 0:1 / / rw - overlay o rw\n2 1 0:2 / /data\\040dir rw - ext4 x rw\n');
    expect(mounts[1]).toEqual({ mountPoint: '/data dir', root: '/', fsType: 'ext4' });
    expect(mountFor('/data dir/x', mounts).mountPoint).toBe('/data dir');
    expect(mountFor('/other', mounts).mountPoint).toBe('/');
  });
});

describe('health — file backups and DB version history are separate items', () => {
  const driver = { isConnected: async () => true };
  const pathService = { getConfigDir: () => root, getScriptDir: () => root, getRecordingDir: () => root };

  it('both items present with plain labels', async () => {
    mkdirSync(root, { recursive: true });
    const h = await new PlatformHealthChecker(driver, pathService, {
      versionStats: async () => ({ count: 3, latest: '2026-11-28T10:00:00.000Z' }),
      io: io({ mountinfo: HOST_EXT4 }),
    }).check();
    const fb = h.checks.find((c) => c.name === 'file_backups');
    const db = h.checks.find((c) => c.name === 'db_version_history');
    expect(fb).toMatchObject({ label: 'Restorable file backups', status: 'ok', kind: 'host-directory' });
    expect(db).toMatchObject({ label: 'Database version history', status: 'ok', detail: '3 version(s) stored, latest 2026-11-28T10:00:00.000Z.' });
    expect(h.checks.find((c) => c.name === 'backup_dir')).toBeUndefined();
  });

  it('container without a volume → file backups warn even though the DB history is fine', async () => {
    const h = await new PlatformHealthChecker(driver, pathService, {
      versionStats: async () => ({ count: 3, latest: null }),
      io: io({ container: true, mountinfo: MOUNT_ROOT_ONLY }),
    }).check();
    expect(h.checks.find((c) => c.name === 'file_backups')).toMatchObject({ status: 'warn', kind: 'not-persistent' });
    expect(h.checks.find((c) => c.name === 'db_version_history')).toMatchObject({ status: 'ok' });
  });
});
