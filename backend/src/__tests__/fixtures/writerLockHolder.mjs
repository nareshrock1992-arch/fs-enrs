/**
 * PR-E test helper: another backend process using the real FreeSWITCH writer lock (services/fsWriterLock.js), driven by
 * fsWriterLock.test.js through stdin / stdout lines. Not used by the product.
 *
 *   node writerLockHolder.mjs <lockDir> <mode> [json options]
 *
 * modes
 *   hold     take the lock, print "HELD <generation> <flock pid>", then wait for one stdin line:
 *              "release"  → release, print "RELEASED"
 *              "mutate"   → try a rename, a restore-like rename and a reload (each fenced, like the product does),
 *                           print "RESULT <json>", then release
 *            with options.sleepMs: after HELD, sleep that long, then try one mutation and print "RESULT <json>"
 *   rounds   options.rounds times: take the lock, check the overlap detector file (exclusive create), hold a few ms,
 *            remove it, release; print "DONE <json>" (overlaps, errors, generations)
 *   acquire  take the lock (options.limits.waitMs), print "GOT <generation> <ms>" or "ERROR <code>", release
 */
import fs from 'fs';
import path from 'path';
import readline from 'readline';

const [, , lockDir, mode, raw] = process.argv;
const o = raw ? JSON.parse(raw) : {};
const lock = await import(new URL('../../services/fsWriterLock.js', import.meta.url));
const opts = { lockDir, limits: o.limits || {} };
const say = (m) => process.stdout.write(`${m}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const queue = [];
let waiting = null;
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  if (waiting) { const w = waiting; waiting = null; w(l); } else queue.push(l);
});
const nextLine = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => { waiting = r; }));

// One fenced step, as the product does it: fenceMutation() and the call in the same tick.
function attempt(name, fn) {
  try { lock.fenceMutation(); fn(); return `${name}:done`; } catch (err) { return `${name}:${err.code || err.message}:${err.reason || ''}`; }
}
function mutations() {
  return [
    attempt('rename', () => fs.renameSync(path.join(lockDir, 'staged.xml'), path.join(lockDir, 'target.xml'))),
    attempt('restore', () => fs.renameSync(path.join(lockDir, 'backup.xml'), path.join(lockDir, 'target.xml'))),
    attempt('reload', () => fs.appendFileSync(path.join(lockDir, 'esl.log'), 'reloadxml\n')),
  ];
}

try {
  if (mode === 'hold') {
    await lock.withFsWriterScope(async () => {
      const s = await lock.acquireInScope(o.purpose || 'test holder', opts);
      say(`HELD ${s.generation} ${s.pid}`);
      if (o.sleepMs) {
        await sleep(o.sleepMs);
        say(`RESULT ${JSON.stringify(mutations())}`);
        return;
      }
      const cmd = await nextLine();
      if (cmd === 'mutate') say(`RESULT ${JSON.stringify(mutations())}`);
    });
    say('RELEASED');
  } else if (mode === 'rounds') {
    const res = { overlaps: 0, errors: [], generations: [] };
    for (let i = 0; i < o.rounds; i++) {
      try {
        await lock.withFsWriterLock('round', async () => {
          const marker = path.join(lockDir, 'overlap-detector');
          try { fs.closeSync(fs.openSync(marker, 'wx')); } catch (err) { if (err.code === 'EEXIST') res.overlaps++; else throw err; }
          lock.fenceMutation();
          res.generations.push(lock.currentFsWriterGeneration());
          await sleep(1 + Math.floor(Math.random() * 3));
          lock.fenceMutation();
          fs.rmSync(marker, { force: true });
        }, opts);
      } catch (err) {
        res.errors.push(err.code || err.message);
      }
    }
    say(`DONE ${JSON.stringify(res)}`);
  } else if (mode === 'acquire') {
    const t0 = Date.now();
    await lock.withFsWriterLock('waiter', async () => { say(`GOT ${lock.currentFsWriterGeneration()} ${Date.now() - t0}`); }, opts);
  }
} catch (err) {
  say(`ERROR ${err.code || err.message}`);
}
process.exit(0);
