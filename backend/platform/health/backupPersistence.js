/**
 * Is the configuration-backup directory really persistent? (R1 T6, owner decision 7.3; checkpoint 2026-11-29 B1–B5)
 *
 * "Writable" is never enough, and neither is a sentinel file. The answer comes from the mount table
 * (/proc/self/mountinfo), on a host as well as in a container:
 *   - the directory's file system is temporary (tmpfs, ramfs, overlay, …)            → NOT persistent
 *   - in a container, the directory is on the container's own root layer             → NOT persistent
 *   - in a container, the directory is an ANONYMOUS Docker volume (64-hex id)        → warn: lost on re-create
 *   - in a container, the directory is its own named volume / bind mount             → persistent
 *   - on a host, the directory is on a normal disk file system                       → host directory
 *   - the mount table cannot be read                                                 → unknown (warn)
 * Container detection does not rely on /.dockerenv alone (cgroup v2, Podman and Kubernetes have none): a root file
 * system of an overlay type also counts as a container.
 * A sentinel file is written on the volume only AFTER it was verified, and is never used as evidence.
 */
import path from 'path';

export const SENTINEL = '.fs-enrs-backup-volume';
const EPHEMERAL_FS = new Set(['overlay', 'overlayfs', 'fuse.fuse-overlayfs', 'tmpfs', 'aufs', 'ramfs', 'devtmpfs', 'shm']);
const CONTAINER_ROOT_FS = new Set(['overlay', 'overlayfs', 'fuse.fuse-overlayfs', 'aufs']);
const ANON_VOLUME_RE = /\/volumes\/[0-9a-f]{64}\/_data$/;

const unescape = (s) => String(s || '').replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

/** Parse /proc/self/mountinfo → [{ mountPoint, root, fsType }] (octal escapes like \040 decoded). */
export function parseMountinfo(text) {
  return String(text || '').split('\n').filter(Boolean).map((line) => {
    const [left, right = ''] = line.split(' - ');
    const f = left.split(' ');
    return { mountPoint: unescape(f[4]), root: unescape(f[3]), fsType: right.split(' ')[0] || '' };
  });
}

/** Longest mount point that contains dir. */
export function mountFor(dir, mounts) {
  const d = path.posix.resolve(String(dir).replace(/\\/g, '/'));
  return mounts
    .filter((m) => d === m.mountPoint || d.startsWith(m.mountPoint.endsWith('/') ? m.mountPoint : `${m.mountPoint}/`))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0] || null;
}

async function detectContainer(io, mounts) {
  const markers = [];
  if (await io.exists('/.dockerenv')) markers.push('/.dockerenv');
  if (await io.exists('/run/.containerenv')) markers.push('/run/.containerenv');
  const cg = await io.readText('/proc/1/cgroup').catch(() => '');
  if (/docker|kubepods|containerd|libpod/.test(cg)) markers.push('cgroup');
  if ((io.env || {}).KUBERNETES_SERVICE_HOST) markers.push('kubernetes');
  const root = mounts.find((m) => m.mountPoint === '/');
  if (root && CONTAINER_ROOT_FS.has(root.fsType)) markers.push(`root file system ${root.fsType}`);
  return markers;
}

/**
 * @param {string} dir backup directory
 * @param {object} io  { readText(p), exists(p), writeText(p, s), env? } — injected for tests
 * @returns {Promise<{ status: 'ok'|'warn', kind: 'host-directory'|'persistent-volume'|'anonymous-volume'|'not-persistent'|'unknown', detail: string }>}
 */
export async function checkBackupPersistence(dir, io) {
  const info = await io.readText('/proc/self/mountinfo').catch(() => '');
  const mounts = parseMountinfo(info);
  const container = (await detectContainer(io, mounts)).length > 0;

  if (!mounts.length) {
    return {
      status: 'warn',
      kind: 'unknown',
      detail: `The mount table could not be read: whether ${dir} survives a restart or re-install is not verified.`,
    };
  }

  const m = mountFor(dir, mounts);
  if (!m || EPHEMERAL_FS.has(m.fsType) || (container && m.mountPoint === '/')) {
    const where = container ? `inside the container's ${m?.fsType || 'root'} layer` : `on a temporary ${m?.fsType || 'unknown'} file system`;
    return {
      status: 'warn',
      kind: 'not-persistent',
      detail: `Configuration backups are NOT persistent: ${dir} is ${where} and is lost when the ${container ? 'container is recreated' : 'machine restarts'}. ` +
        (container ? 'Mount a named volume there (fs-cp).' : 'Set PLATFORM_DATA_DIR to a directory on a normal disk.'),
    };
  }

  if (!container) {
    return { status: 'ok', kind: 'host-directory', detail: `Host directory ${dir} on ${m.fsType} (not a container; persistence follows the host disk).` };
  }

  if (ANON_VOLUME_RE.test(m.root)) {
    return {
      status: 'warn',
      kind: 'anonymous-volume',
      detail: `Backups are on an unnamed Docker volume at ${m.mountPoint}: it is not reattached when the container is replaced (upgrade, "down -v"). Use a named volume (fs-cp).`,
    };
  }

  let note = '';
  const sentinel = path.posix.join(m.mountPoint, SENTINEL);
  try {
    if (!(await io.exists(sentinel))) await io.writeText(sentinel, `fs-enrs backup volume initialised ${new Date().toISOString()}\n`);
  } catch {
    note = ' (volume marker could not be written; this does not change the result)';
  }
  return { status: 'ok', kind: 'persistent-volume', detail: `Persistent volume mounted at ${m.mountPoint} (${m.fsType}).${note}` };
}
