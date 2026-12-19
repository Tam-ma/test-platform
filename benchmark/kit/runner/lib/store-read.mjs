// Read a finished run's SQLite store (for example workflows/workflows.sqlite) without touching it.
//
// `immutable=1` ignores the -wal file, and the app leaves its newest writes there (2026-12-03: the
// v0.1.25 smoke run's coding escalation, retries_exhausted, was only in the WAL). So: copy the
// database and its -wal once per process into kit/state/tmp, query the copy (SQLite applies the
// WAL), and delete the copies when the process exits. The run's own files are only read.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_DIR, scrubBenchSecrets } from './util.mjs';

const copies = new Map();
let root = null;
function copyOf(db) {
  if (copies.has(db)) return copies.get(db);
  if (!root) {
    root = path.join(KIT_DIR, 'state', 'tmp', `store-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(root, { recursive: true });
    process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  }
  const dir = path.join(root, String(copies.size));
  fs.mkdirSync(dir);
  const copy = path.join(dir, path.basename(db));
  fs.copyFileSync(db, copy);
  if (fs.existsSync(`${db}-wal`)) fs.copyFileSync(`${db}-wal`, `${copy}-wal`);
  copies.set(db, copy);
  return copy;
}

/** Runs `sql` against a copy of `db` with its WAL. Returns parsed -json rows ([] when none). */
export function queryStore(db, sql) {
  if (!db || !fs.existsSync(db)) return [];
  const r = spawnSync('/usr/bin/sqlite3', ['-json', copyOf(db), sql], { encoding: 'utf8', env: scrubBenchSecrets(process.env), maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(String(r.stdout || '').trim() || '[]');
}
