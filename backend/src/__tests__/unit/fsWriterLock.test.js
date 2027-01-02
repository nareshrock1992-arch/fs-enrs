/**
 * PR-E1 — the shared FreeSWITCH writer lock (services/fsWriterLock.js), design
 * FS-ENGINEERING/feature-briefs/pbx-w0-pre-writer-lock-design.md v2, failure-injection matrix §10 (fs-enrs rows).
 * Real child processes, the real flock program and temp folders; no FreeSWITCH, no database.
 * Linux only (flock); the DEV distro runs it. Other processes are the helper fixtures/writerLockHolder.mjs.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, lstatSync, chmodSync, symlinkSync, rmSync,
  existsSync, promises as fsp,
} from 'fs';
import { spawn, spawnSync } from 'child_process';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// The configured FreeSWITCH folders (the restore allowlist is tied to them; set before the modules load).
const ROOT = mkdtempSync(path.join(tmpdir(), 'fswl-conf-')).replace(/\\/g, '/');
Object.assign(process.env, { FS_CONF_DIR: ROOT, FS_DIALPLAN_DIR: `${ROOT}/dialplan`, FS_SIP_PROFILE_DIR: `${ROOT}/sip_profiles`, FS_SCRIPT_DIR: `${ROOT}/scripts` });
const lock = await import('../../services/fsWriterLock.js');
const mfw = await import('../../services/managedFileWriter.js');
const { writeGatewayFile, restoreGatewayFile, moveGatewayFileAside } = await import('../../services/gatewayFileWriter.js');
const { writeIvrFile, restoreIvrFile, IVR_KIND } = await import('../../services/ivrFiles.js');
const { ENRS_GATEWAY_MARKER } = await import('../../services/fsServerService.js');
const { AtomicWriter } = await import('../../../platform/configuration/deploy/AtomicWriter.js');
const { FreeSwitchDriver } = await import('../../../platform/drivers/FreeSwitchDriver.js');
const { logger } = await import('../../infrastructure/logger.js');
const { fsConfig } = await import('../../config/fsConfig.js');

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'writerLockHolder.mjs');
const isLinux = process.platform === 'linux';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const hasFlock = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).status === 0;
// BusyBox path only when this BusyBox build has the flock applet (Ubuntu's busybox has none; Alpine's has it).
const busybox = spawnSync('sh', ['-c', 'b=$(command -v busybox) && "$b" --list | grep -qx flock && echo "$b"'], { encoding: 'utf8' }).stdout.trim();
const posix = (p) => p.replace(/\\/g, '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const XML = `<?xml version="1.0"?>\n<!--\n  ${ENRS_GATEWAY_MARKER} gw (generic_sip)\n-->\n<include><gateway name="gw"><param name="proxy" value="x"/></gateway></include>\n`;

let dir;
lock.lockLimits.probeCacheMs = 0;       // each test sees the lock as it is now (the 5 s probe cache: own test below)
const saved = { ...lock.lockLimits };
const savedHooks = { ...lock.lockHooks };
const helpers = [];
const fast = { waitMs: 1500, retryMinMs: 20, retryMaxMs: 60 };

beforeEach(() => {
  dir = posix(mkdtempSync(path.join(tmpdir(), 'fswl-')));
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(logger, 'error').mockImplementation(() => {});
});
// Never leave a lock holder behind (review R7): any flock child of this process whose lock file is in one of this
// file's folders (fswl-…) is killed at the end, and helpers are resumed (SIGCONT) and killed after each test.
afterAll(() => {
  const kids = (p) => { try { return readFileSync(`/proc/${p}/task/${p}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };
  for (const p of kids(process.pid)) {
    let cmd = '';
    try { cmd = readFileSync(`/proc/${p}/cmdline`, 'utf8'); } catch { continue; }
    if (cmd.startsWith('flock') && cmd.includes('fswl-')) for (const q of [...kids(p), p]) { try { process.kill(q, 'SIGKILL'); } catch { /* gone */ } }
  }
  rmSync(ROOT, { recursive: true, force: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(lock.lockLimits, saved);
  Object.assign(lock.lockHooks, savedHooks);
  for (const h of helpers.splice(0)) { try { process.kill(h.proc.pid, 'SIGCONT'); h.proc.kill('SIGKILL'); } catch { /* gone */ } }
  try { chmodSync(dir, 0o755); } catch { /* removed */ }
  rmSync(dir, { recursive: true, force: true });
});

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────

/** Starts the helper; lines() collects its protocol lines (HELD / RESULT / DONE / GOT / ERROR / RELEASED). */
function helper(mode, opts = {}, lockDir = dir) {
  const proc = spawn(process.execPath, [HELPER, lockDir, mode, JSON.stringify(opts)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  let buf = '';
  const waiters = [];
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      if (/^(HELD|RESULT|DONE|GOT|ERROR|RELEASED)\b/.test(l)) { out.push(l); waiters.splice(0).forEach((w) => w()); }
    }
  });
  proc.stdin.on('error', () => {});
  const exited = new Promise((r) => proc.on('exit', (code, signal) => r({ code, signal })));
  const h = {
    proc, out, exited,
    async line(prefix, ms = 15000) {
      const until = Date.now() + ms;
      for (;;) {
        const hit = out.find((l) => l.startsWith(prefix));
        if (hit) return hit;
        if (Date.now() > until) throw new Error(`helper: no ${prefix} line (got ${JSON.stringify(out)})`);
        await new Promise((r) => { waiters.push(r); setTimeout(r, 50); });
      }
    },
    send: (l) => proc.stdin.write(`${l}\n`),
  };
  helpers.push(h);
  return h;
}
const heldBy = async (h) => { const [, gen, pid] = (await h.line('HELD')).split(' '); return { gen: Number(gen), flockPid: Number(pid) }; };
const childrenOf = (pid) => { try { return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };
/** Kills a lock-holder child tree (flock and the cat it runs), as the OOM killer or an operator might. */
const killHolderTree = (flockPid) => { for (const p of [...childrenOf(flockPid), flockPid]) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } };
/** Is the lock free right now? (an independent flock, not the module) */
const lockFree = (lockDir = dir) => spawnSync('flock', ['-n', '-x', `${lockDir}/.fs-writer.lock`, 'true']).status === 0;
const fence = (lockDir = dir) => Number(readFileSync(`${lockDir}/.fs-writer.fence`, 'utf8'));
const opts = (extra = {}) => ({ lockDir: dir, limits: { ...fast, ...extra } });
const run = (purpose, fn, extra) => lock.withFsWriterLock(purpose, fn, opts(extra));

// ── protocol basics ─────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('protocol v1: acquire, fence, owner file, owner-only release', () => {
  it('acquire → lock file (regular, kept), fence 1, owner file v1; release frees it; the next holder gets fence 2', async () => {
    let inside;
    await run('test purpose', async () => {
      inside = { gen: lock.currentFsWriterGeneration(), free: lockFree() };
      lock.fenceMutation();                                        // holds: no throw
    });
    expect(inside).toEqual({ gen: 1, free: false });
    expect(lstatSync(`${dir}/.fs-writer.lock`).isFile()).toBe(true);
    const owner = JSON.parse(readFileSync(`${dir}/.fs-writer.owner.json`, 'utf8'));
    const st = statSync(dir);
    expect(owner).toMatchObject({ v: 1, product: 'fs-enrs', purpose: 'test purpose', generation: 1, pid: process.pid, dev: st.dev, ino: st.ino });
    expect(Date.parse(owner.acquired_at)).toBeGreaterThan(0);
    expect(lockFree()).toBe(true);                                 // released by the holder
    expect(existsSync(`${dir}/.fs-writer.lock`)).toBe(true);       // never deleted
    await run('again', async () => { expect(lock.currentFsWriterGeneration()).toBe(2); });
    expect(fence()).toBe(2);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('released on error too, and release is idempotent', async () => {
    await expect(run('boom', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(lockFree()).toBe(true);
    const s = await lock.acquireFsWriterLock('manual', opts());
    await s.release(); await s.release();
    expect(lockFree()).toBe(true);
  });

  it('a nested call reuses the session (no self-deadlock); a section that lost the lock never takes a new one', async () => {
    await run('outer', async () => {
      const g = lock.currentFsWriterGeneration();
      await run('inner', async () => { expect(lock.currentFsWriterGeneration()).toBe(g); });
      writeFileSync(`${dir}/.fs-writer.fence`, '999\n');           // someone else's turn (simulated)
      await expect(run('inner2', async () => {})).rejects.toBeInstanceOf(lock.LockLostError);
    });
    expect(lockFree()).toBe(true);
  });

  it('only the holder can release: another process cannot end this process\'s lock, and waits instead', async () => {
    await run('held', async () => {
      const w = helper('acquire', { limits: { waitMs: 400, retryMinMs: 20, retryMaxMs: 40 } });
      expect(await w.line('ERROR')).toBe('ERROR FS_WRITER_LOCK_BUSY');
      lock.fenceMutation();                                        // still ours
    });
  });
});

// ── every mutation path is wired (fail closed) ──────────────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('every FreeSWITCH mutation path refuses outside a lock session (LockRequiredError)', () => {
  it('fenceMutation, the managed writer, IVR and gateway writers, move aside / put back, AtomicWriter', async () => {
    const sp = `${dir}/sip_profiles/external`;
    mkdirSync(sp, { recursive: true });
    mkdirSync(`${dir}/dialplan`);
    const req = { name: 'LockRequiredError', code: 'FS_WRITER_LOCK_REQUIRED' };
    expect(() => lock.fenceMutation()).toThrow(lock.LockRequiredError);
    await expect(writeGatewayFile(`${sp}/gw.xml`, XML)).rejects.toMatchObject(req);
    await expect(writeIvrFile(IVR_KIND.dialplan, `${dir}/dialplan/enrs_ivr.xml`, '<include/>\n')).rejects.toMatchObject(req);
    expect(existsSync(`${sp}/gw.xml`)).toBe(false);
    expect(existsSync(`${dir}/dialplan/enrs_ivr.xml`)).toBe(false);

    // a real result written inside a session, then used outside it
    const w = await run('w', () => writeGatewayFile(`${sp}/gw.xml`, XML));
    const st = lstatSync(`${sp}/gw.xml`);
    await expect(mfw.restoreManagedFile({ filePath: `${sp}/gw.xml`, backup: null, written: st }, {})).rejects.toMatchObject(req);
    await expect(moveGatewayFileAside(`${sp}/gw.xml`, st)).rejects.toMatchObject(req);
    writeFileSync(`${sp}/.gw.xml.1.aaaaaaaaaaaa.removed`, XML);
    rmSync(`${sp}/gw.xml`);
    await expect(restoreGatewayFile(`${sp}/.gw.xml.1.aaaaaaaaaaaa.removed`, `${sp}/gw.xml`)).rejects.toMatchObject(req);
    await expect(mfw.putBackNoReplace(`${sp}/.gw.xml.1.aaaaaaaaaaaa.removed`, `${sp}/gw.xml`)).rejects.toMatchObject(req);
    expect(existsSync(`${sp}/gw.xml`)).toBe(false);
    expect(w.changed).toBe(true);

    await expect(new AtomicWriter().write(`${dir}/vars.xml`, '<include/>')).rejects.toMatchObject(req);
    expect(existsSync(`${dir}/vars.xml`)).toBe(false);
  });

  it('FreeSwitchDriver reloadxml / reload / unload / load / sofia rescan send nothing outside a session, and go out inside one', async () => {
    const sent = [];
    const driver = new FreeSwitchDriver({ eslCommand: async (c) => { sent.push(c); return '+OK'; }, eslStatus: () => ({ connected: true }) }, {});
    for (const call of [() => driver.reloadXml(), () => driver.reloadModule('mod_sofia'), () => driver.unloadModule('mod_x'),
      () => driver.loadModule('mod_x'), () => driver.reloadSofiaProfile('external'), () => driver.rescanSofiaGateway('external')]) {
      await expect(call()).rejects.toBeInstanceOf(lock.LockRequiredError);
    }
    expect(sent).toEqual([]);
    await run('driver', async () => { await driver.reloadXml(); await driver.reloadModule('mod_sofia'); });
    expect(sent).toEqual(['reloadxml', 'reload mod_sofia']);
  });
});

// ── F1 / F2 paused writer, maximum hold ─────────────────────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('F1 / F2: a paused writer keeps the lock; the maximum hold ends a section', () => {
  it('F1: A holds and is paused (SIGSTOP); B never gets the lock while A lives, times out, writes nothing, names A; SIGCONT → A finishes normally', async () => {
    const a = helper('hold', { purpose: 'paused writer' });
    const { gen } = await heldBy(a);
    process.kill(a.proc.pid, 'SIGSTOP');
    writeFileSync(`${dir}/live.xml`, 'before');
    const t0 = Date.now();
    let ran = false;
    const err = await run('B', async () => { ran = true; writeFileSync(`${dir}/live.xml`, 'B'); }, { waitMs: 2000 }).catch((e) => e);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(ran).toBe(false);
    expect(readFileSync(`${dir}/live.xml`, 'utf8')).toBe('before');
    expect(err).toMatchObject({ status: 409, code: 'FS_WRITER_LOCK_BUSY' });
    expect(err.message).toMatch(/FreeSWITCH is being updated by FS-ENRS \(paused writer\) since \d\d:\d\d UTC, so FS-ENRS changed nothing/);
    expect(fence()).toBe(gen);                                      // B never took a turn
    process.kill(a.proc.pid, 'SIGCONT');
    writeFileSync(`${dir}/staged.xml`, 'A');
    a.send('mutate');
    expect(JSON.parse((await a.line('RESULT')).slice(7))[0]).toBe('rename:done');   // A still holds: its write goes through
    await a.line('RELEASED');
    await run('B again', async () => { expect(lock.currentFsWriterGeneration()).toBe(gen + 1); });
  }, 30000);

  it('F2: A paused past its maximum hold and resumed → its watchdog ends the section (no mutation) and releases; B then acquires', async () => {
    const a = helper('hold', { sleepMs: 600, limits: { maxHoldMs: 300 } });
    await heldBy(a);
    process.kill(a.proc.pid, 'SIGSTOP');
    await sleep(900);
    expect(lockFree()).toBe(false);                                // paused: still held by the kernel for A
    writeFileSync(`${dir}/staged.xml`, 'A');
    process.kill(a.proc.pid, 'SIGCONT');
    const res = JSON.parse((await a.line('RESULT')).slice(7));
    expect(res).toEqual(['rename:FS_WRITER_LOCK_LOST:max_hold', 'restore:FS_WRITER_LOCK_LOST:max_hold', 'reload:FS_WRITER_LOCK_LOST:max_hold']);
    expect(existsSync(`${dir}/target.xml`)).toBe(false);
    expect(existsSync(`${dir}/esl.log`)).toBe(false);
    await run('B', async () => { lock.fenceMutation(); });
  }, 30000);

  it('F2 (in process): the watchdog marks the section lost and lets the lock go at once', async () => {
    const err = await run('slow', async () => {
      await sleep(400);
      lock.fenceMutation();
    }, { maxHoldMs: 150 }).catch((e) => e);
    expect(err).toBeInstanceOf(lock.LockLostError);
    expect(err.reason).toBe('max_hold');
    expect(lockFree()).toBe(true);
  });
});

// ── F3 / F4 / F5 / F8 child and parent failures ─────────────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('F3 / F4 / F5 / F8: the holder child or the holder process dies', () => {
  it('F3: A\'s child is killed while A is paused; B acquires and bumps the fence; A resumes → renames, restores, reloads nothing', async () => {
    const a = helper('hold');
    const { gen, flockPid } = await heldBy(a);
    process.kill(a.proc.pid, 'SIGSTOP');
    killHolderTree(flockPid);
    await run('B', async () => { expect(lock.currentFsWriterGeneration()).toBe(gen + 1); });
    writeFileSync(`${dir}/staged.xml`, 'A new'); writeFileSync(`${dir}/backup.xml`, 'A old'); writeFileSync(`${dir}/target.xml`, 'B wrote this');
    process.kill(a.proc.pid, 'SIGCONT');
    a.send('mutate');
    const res = JSON.parse((await a.line('RESULT')).slice(7));
    expect(res.every((r) => r.includes('FS_WRITER_LOCK_LOST'))).toBe(true);
    expect(readFileSync(`${dir}/target.xml`, 'utf8')).toBe('B wrote this');
    expect(existsSync(`${dir}/staged.xml`) && existsSync(`${dir}/backup.xml`)).toBe(true);
    expect(existsSync(`${dir}/esl.log`)).toBe(false);              // the mock ESL recorded no reload
  }, 30000);

  it('F3 (fence layer alone): a later holder\'s fence makes the old session fail even if its child still looks alive', async () => {
    await run('old', async () => {
      writeFileSync(`${dir}/.fs-writer.fence`, `${lock.currentFsWriterGeneration() + 1}\n`);
      expect(() => lock.fenceMutation()).toThrow(expect.objectContaining({ reason: 'fence_changed' }));
    });
  });

  it('F4: the child is killed mid-section with nobody waiting → the next write refuses; the live file is whole (old content), no temp left', async () => {
    mkdirSync(`${dir}/external`);
    await run('first', () => writeGatewayFile(`${dir}/external/gw.xml`, XML));
    const before = readFileSync(`${dir}/external/gw.xml`, 'utf8');
    const err = await run('F4', async () => {
      const s = lock.currentFsWriterGeneration();
      expect(s).toBeGreaterThan(0);
      killHolderTree(readOwnerPid());
      // wait for the child's exit to be seen (the session is then lost), not a fixed sleep
      for (const until = Date.now() + 5000; lock.currentFsWriterGeneration() !== null && Date.now() < until;) await sleep(10);
      expect(lock.currentFsWriterGeneration()).toBeNull();
      return writeGatewayFile(`${dir}/external/gw.xml`, XML.replace('value="x"', 'value="y"'));
    }).catch((e) => e);
    expect(err).toBeInstanceOf(lock.LockLostError);
    expect(readFileSync(`${dir}/external/gw.xml`, 'utf8')).toBe(before);
    expect(readdirSync(`${dir}/external`).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('F5: the holder process is killed (SIGKILL) → its child ends, the kernel frees the lock, B acquires within 1 s', async () => {
    const a = helper('hold');
    const { gen, flockPid } = await heldBy(a);
    a.proc.kill('SIGKILL');
    await a.exited;
    const t0 = Date.now();
    await run('B', async () => { expect(lock.currentFsWriterGeneration()).toBe(gen + 1); }, { waitMs: 3000 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(lockFree()).toBe(true);                                  // no leftover holder after B released
    expect(flockPid).toBeGreaterThan(0);
    expect(existsSync(`${dir}/.fs-writer.lock`)).toBe(true);
  }, 20000);

  it('F8: two waiters when the holder dies → exactly one wins first; each turn gets its own fence (+1 each, no repeat)', async () => {
    const a = helper('hold');
    const { gen } = await heldBy(a);
    const w1 = helper('acquire', { limits: { waitMs: 8000, retryMinMs: 10, retryMaxMs: 30 } });
    const w2 = helper('acquire', { limits: { waitMs: 8000, retryMinMs: 10, retryMaxMs: 30 } });
    await sleep(300);
    expect(w1.out.concat(w2.out).filter((l) => l.startsWith('GOT'))).toEqual([]);
    a.proc.kill('SIGKILL');
    const got = [await w1.line('GOT'), await w2.line('GOT')].map((l) => Number(l.split(' ')[1])).sort((x, y) => x - y);
    expect(got).toEqual([gen + 1, gen + 2]);
    expect(fence()).toBe(gen + 2);
  }, 30000);
});

function readOwnerPid() {
  // The flock child of this process's session: the only flock process whose parent is this process.
  return childrenOf(process.pid).find((p) => { try { return readFileSync(`/proc/${p}/comm`, 'utf8').trim() === 'flock'; } catch { return false; } });
}

// ── F7 simultaneous attempts ───────────────────────────────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('F7: simultaneous attempts', () => {
  // 20 processes always; fewer rounds on a CI runner (2 cores), and a per-attempt wait (150 s) longer than all the
  // rounds can take together, so no process gives up because the others were faster (it cannot starve in the budget).
  const ROUNDS = process.env.CI ? 15 : 50;
  it(`20 processes × ${ROUNDS} rounds: never two holders (overlap detector); every round finishes; every generation once`, async () => {
    const procs = Array.from({ length: 20 }, () => helper('rounds', { rounds: ROUNDS, limits: { waitMs: 150000, retryMinMs: 5, retryMaxMs: 25 } }));
    const results = await Promise.all(procs.map(async (p) => JSON.parse((await p.line('DONE', 170000)).slice(5))));
    expect(results.reduce((n, r) => n + r.overlaps, 0)).toBe(0);
    expect(results.flatMap((r) => r.errors)).toEqual([]);
    const gens = results.flatMap((r) => r.generations);
    expect(gens).toHaveLength(20 * ROUNDS);
    expect(new Set(gens).size).toBe(20 * ROUNDS);
    expect(Math.max(...gens)).toBe(fence());
  }, 180000);
});

// ── F9 / F10 / F11 owner, fence and lock-file faults ───────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('F9 / F10 / F11: owner file, fence and lock file faults', () => {
  it('F9: owner file unwritable (a folder in its place) → a warning only, the lock works', async () => {
    mkdirSync(`${dir}/.fs-writer.owner.json`);
    await run('x', async () => { lock.fenceMutation(); });
    expect(logger.warn.mock.calls.some(([, m]) => /owner file could not be written/.test(m))).toBe(true);
  });

  it('F9: owner file corrupt or missing → lock decisions unchanged; a busy message without a name', async () => {
    const a = helper('hold');
    await heldBy(a);
    writeFileSync(`${dir}/.fs-writer.owner.json`, '{not json');
    const err = await run('B', async () => {}, { waitMs: 300 }).catch((e) => e);
    expect(err).toMatchObject({ code: 'FS_WRITER_LOCK_BUSY' });
    expect(err.message).toMatch(/updated by another program/);
    rmSync(`${dir}/.fs-writer.owner.json`);
    expect(await run('B', async () => {}, { waitMs: 300 }).catch((e) => e.code)).toBe('FS_WRITER_LOCK_BUSY');
    a.send('release');
    await a.line('RELEASED');
    await run('B', async () => { lock.fenceMutation(); });
  }, 20000);

  it('F10: fence corrupt (torn) or unreadable → repaired by the next acquirer to a value above any previous one', async () => {
    await run('1', async () => {});
    writeFileSync(`${dir}/.fs-writer.fence`, '4x\n');
    let g;
    await run('2', async () => { g = lock.currentFsWriterGeneration(); });
    expect(g).toBeGreaterThan(Date.now() - 60000);                 // above every counter value
    await run('3', async () => { expect(lock.currentFsWriterGeneration()).toBe(g + 1); });
    if (!isRoot) {
      chmodSync(`${dir}/.fs-writer.fence`, 0o000);
      let g2;
      await run('4', async () => { g2 = lock.currentFsWriterGeneration(); });
      expect(g2).toBeGreaterThan(g + 1);
    }
  });

  it('F10: fence cannot be written → no session, the lock is released, a clear error', async () => {
    mkdirSync(`${dir}/.fs-writer.fence`);                          // rename over a folder fails
    let ran = false;
    const err = await run('x', async () => { ran = true; }).catch((e) => e);
    expect(ran).toBe(false);
    expect(err).toMatchObject({ status: 409, code: 'FS_WRITER_LOCK_FENCE_FAILED' });
    expect(lockFree()).toBe(true);
  });

  it('F10: fence becomes unreadable while held → the holder is fenced (no mutation)', async () => {
    await run('x', async () => {
      rmSync(`${dir}/.fs-writer.fence`);
      expect(() => lock.fenceMutation()).toThrow(expect.objectContaining({ code: 'FS_WRITER_LOCK_LOST', reason: 'fence_unreadable' }));
    });
  });

  it('F11: lock folder missing / not a folder → refused, health shows it', async () => {
    const missing = `${dir}/nope`;
    await expect(lock.withFsWriterLock('x', async () => {}, { lockDir: missing })).rejects.toMatchObject({ status: 409, code: 'FS_WRITER_LOCK_FOLDER_MISSING' });
    writeFileSync(`${dir}/file`, '');
    await expect(lock.withFsWriterLock('x', async () => {}, { lockDir: `${dir}/file` })).rejects.toMatchObject({ code: 'FS_WRITER_LOCK_FOLDER_MISSING' });
    expect(await lock.getWriterLockState({ lockDir: missing })).toMatchObject({ problem: 'FS_WRITER_LOCK_FOLDER_MISSING', message: expect.stringMatching(/does not exist/) });
  });

  it.skipIf(isRoot)('F11: lock folder not writable (EACCES, like a read-only mount for this user) → refused, nothing created', async () => {
    chmodSync(dir, 0o555);
    await expect(run('x', async () => {})).rejects.toMatchObject({ code: 'FS_WRITER_LOCK_FOLDER_NOT_WRITABLE' });
    expect(existsSync(`${dir}/.fs-writer.lock`)).toBe(false);
    expect((await lock.getWriterLockState({ lockDir: dir })).problem).toBe('FS_WRITER_LOCK_FOLDER_NOT_WRITABLE');
  });

  it('F11: the lock path is a folder or a link → refused (two inodes would mean two holders)', async () => {
    mkdirSync(`${dir}/.fs-writer.lock`);
    await expect(run('x', async () => {})).rejects.toMatchObject({ code: 'FS_WRITER_LOCK_FILE_INVALID' });
    rmSync(`${dir}/.fs-writer.lock`, { recursive: true });
    writeFileSync(`${dir}/elsewhere`, '');
    symlinkSync(`${dir}/elsewhere`, `${dir}/.fs-writer.lock`);
    await expect(run('x', async () => {})).rejects.toMatchObject({ code: 'FS_WRITER_LOCK_FILE_INVALID' });
    expect((await lock.getWriterLockState({ lockDir: dir })).problem).toBe('FS_WRITER_LOCK_FILE_INVALID');
  });
});

// ── F12 / F13 / F14 writer faults under the lock ───────────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('F12 / F13 / F14: disk full, rename failure, own file invalid', () => {
  beforeEach(() => {
    mkdirSync(`${dir}/external`);
    chmodSync(`${dir}/external`, 0o755);
  });

  it('F12: ENOSPC on the temp write → live file byte-identical, temp removed', async () => {
    await run('w', () => writeGatewayFile(`${dir}/external/gw.xml`, XML));
    const before = readFileSync(`${dir}/external/gw.xml`);
    const probe = await fsp.open(`${dir}/probe`, 'w'); const FH = Object.getPrototypeOf(probe); await probe.close(); rmSync(`${dir}/probe`);
    vi.spyOn(FH, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
    await expect(run('w', () => writeGatewayFile(`${dir}/external/gw.xml`, XML.replace('"x"', '"y"')))).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(readFileSync(`${dir}/external/gw.xml`).equals(before)).toBe(true);
    expect(readdirSync(`${dir}/external`).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('F13: the rename fails (EXDEV) → live file unchanged, temp removed', async () => {
    await run('w', () => writeGatewayFile(`${dir}/external/gw.xml`, XML));
    const before = readFileSync(`${dir}/external/gw.xml`, 'utf8');
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(Object.assign(new Error('cross-device link'), { code: 'EXDEV' }));
    await expect(run('w', () => writeGatewayFile(`${dir}/external/gw.xml`, XML.replace('"x"', '"y"')))).rejects.toMatchObject({ code: 'EXDEV' });
    expect(readFileSync(`${dir}/external/gw.xml`, 'utf8')).toBe(before);
    expect(readdirSync(`${dir}/external`).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('F14: own staged XML broken → refused before anything is written (gateway and IVR dialplan)', async () => {
    mkdirSync(`${dir}/dialplan`);
    await expect(run('w', () => writeGatewayFile(`${dir}/external/gw.xml`, XML.replace('</include>', '')))).rejects.toMatchObject({ status: 409, httpBody: { code: 'GATEWAY_FILE_INVALID' } });
    await expect(run('w', () => writeIvrFile(IVR_KIND.dialplan, `${dir}/dialplan/enrs_ivr.xml`, '<include><extension></include>\n')))
      .rejects.toMatchObject({ status: 409, httpBody: { code: 'IVR_FILE_INVALID' } });
    await expect(run('w', () => writeIvrFile(IVR_KIND.dialplan, `${dir}/dialplan/enrs_ivr.xml`, '<document/>\n')))
      .rejects.toMatchObject({ httpBody: { code: 'IVR_FILE_INVALID' } });          // wrong root
    expect(readdirSync(`${dir}/external`)).toEqual([]);
    expect(readdirSync(`${dir}/dialplan`)).toEqual([]);
    expect(mfw.ownXmlProblem('<include><x/></include>')).toBeNull();
  });
});

// ── F17 / F18 rollback boundary ─────────────────────────────────────────────────────────────────────────

describe('F17 / F18: rollback can never restore another product\'s files', () => {
  const FSCC = ['/etc/freeswitch/autoload_configs/callcenter.conf.xml', '/opt/freeswitch/etc/freeswitch/autoload_configs/callcenter.conf.xml',
    '/usr/share/freeswitch/scripts/fscc/schedules/q1.hrs', '/usr/share/freeswitch/scripts/schedules/q1.hrs',
    '/usr/share/freeswitch/scripts/overflow/q1.ovf', '/usr/share/freeswitch/scripts/fscc/overflow/q1.ovf',
    '/usr/share/freeswitch/scripts/schedules/anything.xml'];
  const ENRS = [`${ROOT}/dialplan/default/enrs_ivr.xml`, `${ROOT}/scripts/ivr_executor.lua`,
    `${ROOT}/sip_profiles/external/gw1.xml`, `${ROOT}/vars.xml`, `${ROOT}/autoload_configs/acl.conf.xml`,
    `${ROOT}/autoload_configs/switch.conf.xml`, `${ROOT}/dialplan/enrs_managed.xml`];
  // review fix: the same kinds of file outside the configured FreeSWITCH folders are never restorable
  const FOREIGN = ['/tmp/x/dialplan/a.xml', '/tmp/x/sip_profiles/external/a.xml', '/tmp/x/dialplan/enrs_ivr.xml', '/tmp/x/scripts/ivr_executor.lua',
    '/tmp/x/vars.xml', '/tmp/x/autoload_configs/acl.conf.xml', `${ROOT}/scripts/sub/ivr_executor.lua`, `${ROOT}/other/vars.xml`, `${ROOT}-evil/dialplan/a.xml`];

  it('F18: the FS-ENRS restore allowlist excludes every FS-CC path; the two lists are disjoint', () => {
    for (const p of FSCC) expect(mfw.isFsEnrsRestorablePath(p)).toBe(false);
    for (const p of ENRS) expect(mfw.isFsEnrsRestorablePath(p)).toBe(true);
    for (const p of FOREIGN) expect([p, mfw.isFsEnrsRestorablePath(p)]).toEqual([p, false]);
    expect(mfw.isFsEnrsRestorablePath(`${ROOT}/autoload_configs/callcenter.conf.xml`)).toBe(false);   // FS-CC first, inside the root too
    for (const p of ENRS) expect(mfw.FS_CC_PATH_RULES.some((r) => r.test(p))).toBe(false);
    for (const p of FSCC) expect(mfw.FS_ENRS_RESTORE_RULES.some((r) => r.test(p)) && !mfw.FS_CC_PATH_RULES.some((r) => r.test(p))).toBe(false);
    expect(mfw.isFsEnrsRestorablePath('relative/enrs_ivr.xml')).toBe(false);
    expect(mfw.isFsEnrsRestorablePath(`${ROOT}/autoload_configs/../autoload_configs/callcenter.conf.xml`)).toBe(false);
  });

  it.skipIf(!isLinux || !hasFlock)('F17: a restore of another product\'s path, a file without the own marker, or a result of an earlier session is refused; nothing written', async () => {
    const AC = `${ROOT}/autoload_configs`; const DP = `${ROOT}/dialplan`; const EXT = `${ROOT}/sip_profiles/external`;
    for (const d of [AC, DP, EXT]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
    // another product's path: refused before anything is read
    writeFileSync(`${AC}/callcenter.conf.xml`, '<configuration name="callcenter.conf"/>');
    const cc = statSync(`${AC}/callcenter.conf.xml`);
    const r1 = await run('r', () => mfw.restoreManagedFile(mfw.withPrevious({ filePath: `${AC}/callcenter.conf.xml`, backup: null, written: cc }, 'OLD', 1), {}));
    expect(r1).toEqual({ restored: false, reason: 'not_managed' });
    expect(readFileSync(`${AC}/callcenter.conf.xml`, 'utf8')).toBe('<configuration name="callcenter.conf"/>');

    // a result written in an earlier session (an old backup): refused in a later session
    const gen = `${DP}/enrs_ivr.xml`;
    const first = await run('w1', () => writeIvrFile(IVR_KIND.dialplan, gen, '<include/>\n'));
    const second = await run('w2', () => writeIvrFile(IVR_KIND.dialplan, gen, '<include><!-- 2 --></include>\n'));
    const now = readFileSync(gen, 'utf8');
    expect(await run('r', () => restoreIvrFile(second))).toEqual({ restored: false, reason: 'other_session' });
    expect(await run('r', () => restoreIvrFile(first))).toEqual({ restored: false, reason: 'other_session' });
    expect(readFileSync(gen, 'utf8')).toBe(now);

    // a backup file without the FS-ENRS marker: refused (managed writer and gateway put-back)
    await run('w3', async () => {
      const w = await writeIvrFile(IVR_KIND.dialplan, gen, '<include><!-- 3 --></include>\n');
      writeFileSync(`${DP}/.foreign.bak`, '<include><extension name="customer"/></include>');
      const noPrev = mfw.withPrevious({ ...w, backup: `${DP}/.foreign.bak` }, null, w.generation);
      const before = readFileSync(gen, 'utf8');
      expect(await restoreIvrFile(noPrev)).toEqual({ restored: false, reason: 'backup not_ours' });
      expect(readFileSync(gen, 'utf8')).toBe(before);
      writeFileSync(`${EXT}/.gw.xml.1.aaaaaaaaaaaa.removed`, '<include><gateway name="gw"/></include>');   // no marker
      expect(await restoreGatewayFile(`${EXT}/.gw.xml.1.aaaaaaaaaaaa.removed`, `${EXT}/gw.xml`)).toBe(false);
      expect(existsSync(`${EXT}/gw.xml`)).toBe(false);
      // and the put-back of the gateway path refuses an FS-CC target even with a marked backup
      writeFileSync(`${EXT}/.gw.xml.2.aaaaaaaaaaaa.removed`, XML);
      rmSync(`${AC}/callcenter.conf.xml`);
      expect(await restoreGatewayFile(`${EXT}/.gw.xml.2.aaaaaaaaaaaa.removed`, `${AC}/callcenter.conf.xml`)).toBe(false);
      expect(existsSync(`${AC}/callcenter.conf.xml`)).toBe(false);
    });

    // a marked backup of another user (uid) is not put back; the entry this section moved aside is, whatever it holds
    await run('w3b', async () => {
      writeFileSync(`${EXT}/.gw.xml.3.aaaaaaaaaaaa.removed`, XML);
      const spy = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 4242);
      expect(await restoreGatewayFile(`${EXT}/.gw.xml.3.aaaaaaaaaaaa.removed`, `${EXT}/gw.xml`)).toBe(false);
      spy.mockRestore();
      expect(existsSync(`${EXT}/gw.xml`)).toBe(false);
      writeFileSync(`${EXT}/.gw.xml.4.aaaaaaaaaaaa.removed`, '<include><gateway name="gw"/></include>');   // no marker
      const moved = lstatSync(`${EXT}/.gw.xml.4.aaaaaaaaaaaa.removed`);
      const other = lstatSync(`${EXT}/.gw.xml.3.aaaaaaaaaaaa.removed`);
      expect(await restoreGatewayFile(`${EXT}/.gw.xml.4.aaaaaaaaaaaa.removed`, `${EXT}/gw.xml`, { movedEntry: other })).toBe(false);
      expect(await restoreGatewayFile(`${EXT}/.gw.xml.4.aaaaaaaaaaaa.removed`, `${EXT}/gw.xml`, { movedEntry: moved })).toBe(true);
      expect(readFileSync(`${EXT}/gw.xml`, 'utf8')).toBe('<include><gateway name="gw"/></include>');
      rmSync(`${EXT}/gw.xml`);
      // still path-checked: the moved entry is never put back on another product's path
      writeFileSync(`${EXT}/.gw.xml.5.aaaaaaaaaaaa.removed`, 'x');
      const m5 = lstatSync(`${EXT}/.gw.xml.5.aaaaaaaaaaaa.removed`);
      expect(await restoreGatewayFile(`${EXT}/.gw.xml.5.aaaaaaaaaaaa.removed`, `${AC}/callcenter.conf.xml`, { movedEntry: m5 })).toBe(false);
    });

    // within its own session the restore works (the boundary is not a blanket refusal)
    await run('w4', async () => {
      const w = await writeIvrFile(IVR_KIND.dialplan, gen, '<include><!-- 4 --></include>\n');
      expect(await restoreIvrFile(w)).toEqual({ restored: true, how: 'backup' });
    });
  });
});

// ── F19 / F20 / F21 shared folder, filesystem type, flock missing ──────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('F19 / F20 / F21: wrong shared folder, network filesystem, flock missing', () => {
  it('F19: the other product recorded a different folder identity → alarm (log + health); the lock still works', async () => {
    writeFileSync(`${dir}/.fs-writer.owner.json`, JSON.stringify({ v: 1, product: 'fs-cc', purpose: 'queue export', generation: 7, dev: 1, ino: 2, acquired_at: new Date().toISOString() }));
    await run('x', async () => { lock.fenceMutation(); });
    expect(logger.error.mock.calls.some(([, m]) => /do not share the same FreeSWITCH folder/.test(m))).toBe(true);
    const st = await lock.getWriterLockState({ lockDir: dir });
    expect(st.shared_folder_mismatch).toMatchObject({ product: 'fs-cc', their: { dev: 1, ino: 2 } });
    // the same identity → the alarm clears
    const me = statSync(dir);
    writeFileSync(`${dir}/.fs-writer.owner.json`, JSON.stringify({ v: 1, product: 'fs-cc', dev: me.dev, ino: me.ino }));
    await run('y', async () => {});
    expect((await lock.getWriterLockState({ lockDir: dir })).shared_folder_mismatch).toBeNull();
  });

  it('F20: statfs says nfs / cifs / fuse / overlay / 9p → refused with the plain message; unknown (no statfs) is allowed', async () => {
    for (const [type, name] of [[0x6969, 'nfs'], [0xFF534D42, 'cifs'], [0x65735546, 'fuse'], [0x794C7630, 'overlay'], [0x01021997, '9p'], [0xFF534D42 | 0, 'cifs']]) {
      lock.lockHooks.statfs = () => ({ type });
      const err = await run('x', async () => {}).catch((e) => e);
      expect(err).toMatchObject({ status: 409, code: 'FS_WRITER_LOCK_NETWORK_FS', fsType: name });
      expect(err.message).toMatch(/network filesystem .* use the delivery agent \(REL-14\)/i);
    }
    expect(existsSync(`${dir}/.fs-writer.lock`)).toBe(false);
    lock.lockHooks.statfs = () => { throw Object.assign(new Error('not implemented'), { code: 'ENOSYS' }); };
    await run('x', async () => { lock.fenceMutation(); });
    expect((await lock.getWriterLockState({ lockDir: dir })).fs_type).toBe('unknown');
    lock.lockHooks.statfs = () => ({ type: 0xEF53 });
    expect((await lock.getWriterLockState({ lockDir: dir })).fs_type).toBe('ext4');
  });

  it('F21: PATH without flock → refused with a clear error; health says so', async () => {
    lock.lockHooks.spawnEnv = { PATH: `${dir}/empty-bin` };
    mkdirSync(`${dir}/empty-bin`);
    let ran = false;
    const err = await run('x', async () => { ran = true; }).catch((e) => e);
    expect(ran).toBe(false);
    expect(err).toMatchObject({ status: 409, code: 'FS_WRITER_LOCK_NO_FLOCK', message: expect.stringMatching(/"flock" program is missing/) });
    expect(await lock.getWriterLockState({ lockDir: dir })).toMatchObject({ flock_available: false, problem: 'FS_WRITER_LOCK_NO_FLOCK' });
  });
});

// ── health / diagnostics state ─────────────────────────────────────────────────────────────────────────

describe.skipIf(!isLinux || !hasFlock)('getWriterLockState (health and diagnostics pages)', () => {
  it('free / held by this process / held by another process, and "held by … for … min" after the maximum hold', async () => {
    expect(await lock.getWriterLockState({ lockDir: dir })).toMatchObject({ held: false, problem: null, flock_available: true });
    await run('mine', async () => {
      expect(await lock.getWriterLockState({ lockDir: dir })).toMatchObject({ held: true, held_by: 'FS-ENRS', own: { purpose: 'mine' } });
    });
    const a = helper('hold', { purpose: 'queue export' });
    await heldBy(a);
    const st = await lock.getWriterLockState({ lockDir: dir });
    expect(st).toMatchObject({ held: true, held_by: 'FS-ENRS', held_purpose: 'queue export', own: null, held_too_long: false });
    const owner = JSON.parse(readFileSync(`${dir}/.fs-writer.owner.json`, 'utf8'));
    writeFileSync(`${dir}/.fs-writer.owner.json`, JSON.stringify({ ...owner, product: 'fs-cc', acquired_at: new Date(Date.now() - 5 * 60000).toISOString() }));
    const long = await lock.getWriterLockState({ lockDir: dir });
    expect(long).toMatchObject({ held: true, held_by: 'FS-CC', held_too_long: true });
    expect(long.message).toMatch(/^FreeSWITCH writer lock held by FS-CC for 5 min\./);
    // an old acquired_at never enables a takeover: the kernel lock decides, B is refused while A lives
    const b = await run('B', async () => 'ran', { waitMs: 400 }).catch((e) => e);
    expect(b).toMatchObject({ code: 'FS_WRITER_LOCK_BUSY' });
    expect(fence()).toBe(owner.generation);
    a.send('release');
    await a.line('RELEASED');
    expect((await lock.getWriterLockState({ lockDir: dir })).held).toBe(false);
  }, 20000);
});

// ── BusyBox flock (the Docker images) ──────────────────────────────────────────────────────────────────

describe.skipIf(!isLinux || !busybox)('BusyBox flock (node:20-alpine): the same protocol', () => {
  it('acquire, busy, release and the fence with BusyBox flock first on PATH', async () => {
    mkdirSync(`${dir}/bb`);
    symlinkSync(busybox, `${dir}/bb/flock`);
    lock.lockHooks.spawnEnv = { ...process.env, PATH: `${dir}/bb:${process.env.PATH}` };
    await run('bb', async () => {
      expect(lockFree()).toBe(false);
      lock.fenceMutation();
    });
    expect(lockFree()).toBe(true);
    expect(fence()).toBe(1);
  });
});

// ── review fixes ───────────────────────────────────────────────────────────────────────────────────────

/** A flock wrapper first on PATH: records each call (and the environment of holder calls), then runs the real flock. */
function flockSpy() {
  const real = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).stdout.trim();
  const bin = `${dir}/spy-bin`;
  mkdirSync(bin);
  writeFileSync(`${bin}/flock`, `#!/bin/sh\necho "$1" >> '${dir}/flock-calls'\n[ "$1" = "-x" ] && env > '${dir}/flock-env'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  lock.lockHooks.spawnEnv = { PATH: `${bin}:${process.env.PATH}`, LANG: 'C.UTF-8', DB_PASSWORD: 'not-for-the-child', INTERNAL_API_KEY: 'not-for-the-child' };
  return { probes: () => (existsSync(`${dir}/flock-calls`) ? readFileSync(`${dir}/flock-calls`, 'utf8').split('\n').filter((l) => l === '-s').length : 0),
    env: () => readFileSync(`${dir}/flock-env`, 'utf8') };
}

describe.skipIf(!isLinux || !hasFlock)('review fixes: health probe, child environment, concurrent sections, lost module load', () => {
  it('security: at most one lock probe per 5 s however often the state is asked; probe:false (the open /health/ready) starts none', async () => {
    const spy = flockSpy();
    const a = helper('hold', { purpose: 'other' });
    await heldBy(a);
    lock.lockLimits.probeCacheMs = 5000;
    const states = await Promise.all(Array.from({ length: 50 }, () => lock.getWriterLockState({ lockDir: dir })));
    expect(states.every((st) => st.held === true)).toBe(true);
    for (let i = 0; i < 20; i++) await lock.getWriterLockState({ lockDir: dir });
    expect(spy.probes()).toBe(1);
    const open = await lock.getWriterLockState({ lockDir: dir, probe: false });
    expect(open).toMatchObject({ held: null, own: null });                     // unknown: no probe run
    expect(spy.probes()).toBe(1);
    a.send('release');
    await a.line('RELEASED');
    await run('mine', async () => {                                             // this process's own session: known without a probe
      expect(await lock.getWriterLockState({ lockDir: dir, probe: false })).toMatchObject({ held: true, own: { purpose: 'mine' } });
    });
    expect(spy.probes()).toBe(1);
    lock.lockLimits.probeCacheMs = 0;
    expect((await lock.getWriterLockState({ lockDir: dir })).held).toBe(false);
    expect(spy.probes()).toBe(2);
  }, 20000);

  it('health: /health/ready does not probe, /health/full does (both through getHealthStatus)', async () => {
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../infrastructure/health/router.js'), 'utf8');
    const ready = src.slice(src.indexOf("'/health/ready'"), src.indexOf("'/health/full'"));
    const full = src.slice(src.indexOf("'/health/full'"), src.indexOf("'/metrics'"));
    expect(ready).toMatch(/getHealthStatus\(\)/);
    expect(full).toMatch(/getHealthStatus\(\{ probeWriterLock: true \}\)/);
    const idx = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../infrastructure/health/index.js'), 'utf8');
    expect(idx).toMatch(/getHealthStatus\(\{ probeWriterLock = false \} = \{\}\)/);
    expect(idx).toMatch(/getWriterLockState\(\{ probe: probeWriterLock \}\)/);
  });

  it('security: the flock child gets PATH and the locale only, never the backend environment', async () => {
    const spy = flockSpy();
    await run('env', async () => { lock.fenceMutation(); });
    const env = spy.env();
    expect(env).toMatch(/^PATH=/m);
    expect(env).toMatch(/^LANG=C\.UTF-8$/m);
    expect(env).not.toContain('not-for-the-child');
    expect(env).not.toMatch(/^(DB_PASSWORD|INTERNAL_API_KEY)=/m);
  });

  it('two calls in one scope: each releases only the session it took (a later holder keeps its lock)', async () => {
    let gotB; const bGot = new Promise((r) => { gotB = r; });
    let aDone; const aFinished = new Promise((r) => { aDone = r; });
    let b;
    await run('A', async () => {
      await lock.releaseInScope();                                  // A lets go early (as the gateway paths do)
      b = run('B', async () => { gotB(); await aFinished; lock.fenceMutation(); return lock.currentFsWriterGeneration(); });
      await bGot;                                                   // B holds the lock now, in the same scope
    });
    aDone();
    expect(await b).toBe(2);                                        // old code: A's finally released B's session → LOST
    expect(lockFree()).toBe(true);
  });

  it('architect: RESTART_MODULE — the lock lost between unload and load → nothing sent, an error names the module and the fix', async () => {
    const sent = [];
    const driver = new FreeSwitchDriver({ eslCommand: async (c) => { sent.push(c); return '+OK'; }, eslStatus: () => ({ connected: true }) }, {});
    const err = await run('restart', async () => {
      await driver.unloadModule('mod_callcenter');
      writeFileSync(`${dir}/.fs-writer.fence`, `${lock.currentFsWriterGeneration() + 1}\n`);   // taken over meanwhile
      return driver.loadModule('mod_callcenter');
    }).catch((e) => e);
    expect(err).toBeInstanceOf(lock.LockLostError);
    expect(sent).toEqual(['unload mod_callcenter']);
    expect(logger.error.mock.calls.some(([, m]) => /mod_callcenter may be left unloaded.*Load it by hand/.test(m))).toBe(true);
  });
});

describe.skipIf(!isLinux || !hasFlock)('review R4 / R5: in-place replace and the lock folder', () => {
  it('R5: a world-writable lock folder (also with the sticky bit) is refused with its own code; health shows it', async () => {
    for (const m of [0o777, 0o1777]) {
      chmodSync(dir, m);
      await expect(run('x', async () => {})).rejects.toMatchObject({ status: 409, code: 'FS_WRITER_LOCK_FOLDER_WORLD_WRITABLE' });
      expect((await lock.getWriterLockState({ lockDir: dir })).problem).toBe('FS_WRITER_LOCK_FOLDER_WORLD_WRITABLE');
    }
    expect(existsSync(`${dir}/.fs-writer.lock`)).toBe(false);
    chmodSync(dir, 0o755);
    await run('x', async () => { lock.fenceMutation(); });
  });

  it('R4: replaceFileContent never replaces a link or a folder; a regular file keeps its mode and group, inode replaced, no temp left', async () => {
    writeFileSync(`${dir}/target.xml`, 'TARGET');
    symlinkSync(`${dir}/target.xml`, `${dir}/link.xml`);
    mkdirSync(`${dir}/folder.xml`);
    writeFileSync(`${dir}/file.xml`, 'OLD', { mode: 0o640 });
    chmodSync(`${dir}/file.xml`, 0o640);
    const before = statSync(`${dir}/file.xml`);
    await run('r', async () => {
      await expect(mfw.replaceFileContent(`${dir}/link.xml`, 'NEW')).rejects.toMatchObject({ httpBody: { code: 'FILE_NOT_REGULAR' } });
      await expect(mfw.replaceFileContent(`${dir}/folder.xml`, 'NEW')).rejects.toMatchObject({ httpBody: { code: 'FILE_NOT_REGULAR' } });
      await mfw.replaceFileContent(`${dir}/file.xml`, 'NEW');
    });
    expect(readFileSync(`${dir}/target.xml`, 'utf8')).toBe('TARGET');
    expect(lstatSync(`${dir}/link.xml`).isSymbolicLink()).toBe(true);
    const after = statSync(`${dir}/file.xml`);
    expect(readFileSync(`${dir}/file.xml`, 'utf8')).toBe('NEW');
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o640);
    expect(after.gid).toBe(before.gid);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    await expect(mfw.replaceFileContent(`${dir}/file.xml`, 'X')).rejects.toBeInstanceOf(lock.LockRequiredError);
  });

  it('R4: the group cannot be kept (FS_GID unset) → a warning that FreeSWITCH may lose read access; with FS_GID set → refused, file unchanged', async () => {
    writeFileSync(`${dir}/file.xml`, 'OLD');
    const probe = await fsp.open(`${dir}/probe`, 'w'); const FH = Object.getPrototypeOf(probe); await probe.close(); rmSync(`${dir}/probe`);
    const savedGid = fsConfig.fsGid;
    try {
      fsConfig.fsGid = null;
      vi.spyOn(FH, 'chown').mockRejectedValueOnce(Object.assign(new Error('not permitted'), { code: 'EPERM' }));
      await run('r', () => mfw.replaceFileContent(`${dir}/file.xml`, 'NEW'));
      expect(readFileSync(`${dir}/file.xml`, 'utf8')).toBe('NEW');
      expect(logger.warn.mock.calls.some(([, m]) => /FreeSWITCH may lose read access/.test(m))).toBe(true);
      fsConfig.fsGid = statSync(`${dir}/file.xml`).gid;
      vi.spyOn(FH, 'chown').mockRejectedValueOnce(Object.assign(new Error('not permitted'), { code: 'EPERM' }));
      await expect(run('r', () => mfw.replaceFileContent(`${dir}/file.xml`, 'NEWER'))).rejects.toMatchObject({ httpBody: { code: 'FILE_GROUP_NOT_APPLIED' } });
      expect(readFileSync(`${dir}/file.xml`, 'utf8')).toBe('NEW');
      expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    } finally { fsConfig.fsGid = savedGid; }
  });
});
