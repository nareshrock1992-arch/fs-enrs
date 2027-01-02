// PR-E: the shared FreeSWITCH writer lock (services/fsWriterLock.js) needs a real, local, writable folder. Every test
// process gets its own temp folder for it, unless the environment or a test sets FS_WRITER_LOCK_DIR itself.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

if (!process.env.FS_WRITER_LOCK_DIR) {
  process.env.FS_WRITER_LOCK_DIR = mkdtempSync(path.join(tmpdir(), 'fs-writer-lock-')).replace(/\\/g, '/');
}
