// Retention: after judging and import, a run root keeps only what is needed to look at the run
// again: the result JSON, the timeline, the recording, the app's database and the judge outputs.
// Everything else (work trees, caches, frames, node_modules, builds) is deleted. The app's data
// folder and the project (internal disk) are removed once their database is copied over.
//
// A startup sweep removes run roots older than 24 h that were never retained, whose runner has
// stopped (no fresh heartbeat) and that no process uses (crashed or abandoned runs). A run that
// ended normally but was not retained yet (waiting for judging or import) is kept for 14 days.
//
// What is deleted is always <real base>/<id>, recomputed from the bases (never a path read from
// a file the run could write), and the main root goes last, so an interrupted cleanup can resume.
import fs from 'node:fs';
import path from 'node:path';
import { commandInRoots, cwdMap, listProcesses } from './procs.mjs';
import { ALIVE, ENDED, MARKER, RETAINED, defaultBases, insideRoots, loadRunRoot } from './run-root.mjs';

/** Files kept, matched on the path relative to the run root: top level, work/, app/, work/judges/. */
const KEPT_NAME = /^(result[^/]*\.json|s\d+__[^/]+\.json|[^/]*timeline[^/]*\.jsonl?|[^/]+\.mov|judge[^/]*\.(txt|json|md))$/;
export const KEEP = [
  /^machine-leaks\.json$/,
  /^leaks\/[^/]+$/, // the files the audit moved out of the way: evidence, kept
  new RegExp(`^${ENDED.replace('.', '\\.')}$`),
  /^app\/tamma\.db(-wal|-shm)?$/,
  /^work\/judges?\/[^/]+\.(txt|json|md)$/,
];
const ALWAYS = new Set([MARKER, RETAINED]);

export const keepIt = (rel) => {
  if (ALWAYS.has(rel) || KEEP.some((re) => re.test(rel))) return true;
  const parts = rel.split('/');
  if (parts.length === 1) return KEPT_NAME.test(parts[0]);
  if (parts.length === 2 && parts[0] === 'work') return KEPT_NAME.test(parts[1]);
  return false;
};

/** rm -rf that also clears read-only folders (Go's module cache is 0555). Never follows symlinks. */
export function forceRm(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
    return;
  } catch (e) {
    if (e.code !== 'EACCES' && e.code !== 'EPERM' && e.code !== 'ENOTEMPTY') throw e;
  }
  const open = (d) => {
    let st;
    try { st = fs.lstatSync(d); } catch { return; }
    if (!st.isDirectory()) return;
    try { fs.chmodSync(d, 0o700); } catch {}
    for (const n of fs.readdirSync(d)) open(path.join(d, n));
  };
  open(p);
  fs.rmSync(p, { recursive: true, force: true });
}

/** Bytes under p (no symlinks followed). */
function sizeOf(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let n = 0;
  try { for (const c of fs.readdirSync(p)) n += sizeOf(path.join(p, c)); } catch {}
  return n;
}

/** Delete everything under dir not kept; returns { kept, removedBytes, errors }. Never follows symlinks. */
function prune(dir, base = dir, stats = { kept: [], removedBytes: 0, errors: [] }) {
  // The run's own folders: make each one writable, so a read-only folder (0555) can be emptied.
  try { if (!fs.lstatSync(dir).isSymbolicLink()) fs.chmodSync(dir, 0o700); } catch {}
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { stats.errors.push(`${dir}: ${e.code}`); return stats; }
  for (const name of names) {
    const full = path.join(dir, name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    try {
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        // Nothing below these is ever kept: remove them whole.
        if (/(^|\/)(node_modules|\.git|cache|frames|tmp|home|xdg|sandbox|cargo-target)$/.test(rel) && rel !== 'app' && !rel.startsWith('app/') && rel !== 'leaks') {
          stats.removedBytes += sizeOf(full);
          forceRm(full);
          continue;
        }
        prune(full, base, stats);
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } else if (keepIt(rel)) {
        stats.kept.push(rel);
      } else {
        stats.removedBytes += st.size;
        fs.rmSync(full, { force: true });
      }
    } catch (e) {
      stats.errors.push(`${rel}: ${e.code ?? e.message}`);
    }
  }
  return stats;
}

/** Check a delete target is exactly <real base>/<id> before removing it. */
function assertRunDir(dir, base, id) {
  const want = path.join(fs.realpathSync(base), id);
  if (dir !== want) throw new Error(`sandbox: refusing to delete ${dir}; expected ${want}`);
}

/**
 * Keep only the allowed files of a finished run. `.retained` is written first (a retained root is
 * never swept, even when pruning stops half-way); the app database in the local root is copied
 * into the main root (under app/); then the local root and the project folder are deleted.
 */
export function retain(rrIn) {
  const rr = loadRunRoot(rrIn.root, rrIn.bases);
  fs.writeFileSync(path.join(rr.root, RETAINED), new Date().toISOString() + '\n');
  // The run could have planted links in app/ or in its data folder: copy only plain files, into a
  // plain folder, never through a link.
  const appDest = path.join(rr.root, 'app');
  const isPlain = (p, dir = false) => { try { const st = fs.lstatSync(p); return dir ? st.isDirectory() : st.isFile(); } catch { return false; } };
  for (const n of ['tamma.db', 'tamma.db-wal', 'tamma.db-shm']) {
    for (const src of [path.join(rr.local, 'home', n), path.join(rr.local, 'seat-run', n)]) {
      if (!isPlain(src) || !isPlain(path.dirname(src), true)) continue;
      try { if (!fs.lstatSync(appDest).isDirectory()) fs.unlinkSync(appDest); } catch {} // a link or file there goes, never what it points to
      fs.mkdirSync(appDest, { recursive: true });
      const dest = path.join(appDest, n);
      try { fs.lstatSync(dest); fs.rmSync(dest, { force: true }); } catch {}
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
      break;
    }
  }
  assertRunDir(rr.local, rr.bases.localBase, rr.localId);
  assertRunDir(rr.projects, rr.bases.projectsBase, rr.runId);
  for (const d of [rr.projects, rr.local]) if (fs.existsSync(d)) forceRm(d);
  return prune(rr.root);
}

/** A process of this user with its cwd or command line in dir. */
function inUse(dir, table, cwds) {
  return table.some((r) => r.pid !== process.pid && (insideRoots(cwds.get(r.pid), [dir]) || commandInRoots(r.command, [dir])));
}

const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };

/**
 * Remove run roots older than maxAgeMs (by their newest heartbeat) that were not retained, whose
 * runner has stopped, and that no process uses. Returns the folders removed (or that would be,
 * with dryRun) and the ones skipped with why.
 */
export function sweepOld({ runsBase, localBase, projectsBase, maxAgeMs = 24 * 3600 * 1000, aliveMs = 10 * 60 * 1000, endedMaxAgeMs = 14 * 24 * 3600 * 1000, now = Date.now(), dryRun = false } = {}) {
  const bases = { ...defaultBases(), ...Object.fromEntries(Object.entries({ runsBase, localBase, projectsBase }).filter(([, v]) => v)) };
  const removed = [];
  const skipped = [];
  if (!fs.existsSync(bases.runsBase)) return Object.assign(removed, { skipped });
  const runsReal = fs.realpathSync(bases.runsBase);
  const table = listProcesses();
  const cwds = cwdMap();
  for (const name of fs.readdirSync(runsReal)) {
    const root = path.join(runsReal, name);
    if (!fs.existsSync(path.join(root, MARKER))) continue; // not a run root
    if (fs.existsSync(path.join(root, RETAINED))) continue;
    let rr;
    try { rr = loadRunRoot(root, bases); } catch (e) { skipped.push({ root, why: String(e.message) }); continue; }
    const last = Math.max(mtime(path.join(root, ALIVE)), mtime(path.join(root, MARKER)), mtime(path.join(root, ENDED)));
    if (now - last < Math.max(maxAgeMs, aliveMs)) continue;
    // Ended normally, not retained yet: waiting for judging or import.
    if (fs.existsSync(path.join(root, ENDED)) && now - last < endedMaxAgeMs) { skipped.push({ root, why: 'ended, not retained yet (waiting for judging or import)' }); continue; }
    const busy = rr.roots.find((d) => fs.existsSync(d) && inUse(d, table, cwds));
    if (busy) { skipped.push({ root, why: `in use: ${busy}` }); continue; }
    try {
      assertRunDir(rr.local, bases.localBase, rr.localId);
      assertRunDir(rr.projects, bases.projectsBase, rr.runId);
      for (const d of [rr.projects, rr.local, rr.root]) {
        if (!fs.existsSync(d)) continue;
        if (!dryRun) forceRm(d);
        removed.push(d);
      }
    } catch (e) {
      skipped.push({ root, why: String(e.message) });
    }
  }
  return Object.assign(removed, { skipped });
}
