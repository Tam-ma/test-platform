// Retention: after judging and import, a run root keeps only what is needed to look at the run
// again: the result JSON, the timeline, the recording, the app's database and the judge outputs.
// Everything else (work trees, caches, frames, node_modules, builds) is deleted. The app's data
// folder and the project (internal disk) are removed once their database is copied over.
//
// A startup sweep removes run roots older than 24 h that no live process uses and that were never
// retained (crashed or abandoned runs).
import fs from 'node:fs';
import path from 'node:path';
import { cwdMap, listProcesses } from './procs.mjs';
import { MARKER, RETAINED, insideRoots } from './run-root.mjs';

/** Files kept, matched on the path relative to the run root. */
export const KEEP = [
  /(^|\/)result[^/]*\.json$/,
  /(^|\/)s\d+__[^/]+\.json$/, // the kit's result file name
  /(^|\/)[^/]*timeline[^/]*\.jsonl?$/,
  /\.mov$/,
  /(^|\/)tamma\.db(-wal|-shm)?$/,
  /(^|\/)judge[^/]*\.(txt|json|md)$/,
  /(^|\/)judges?\/.+\.(txt|json|md)$/,
  /(^|\/)machine-leaks\.json$/,
];
const ALWAYS = new Set([MARKER, RETAINED]);

const keepIt = (rel) => ALWAYS.has(rel) || KEEP.some((re) => re.test(rel));

/** Delete everything under dir not kept; returns { kept, removedBytes }. Never follows symlinks. */
function prune(dir, base = dir, stats = { kept: [], removedBytes: 0 }) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    const st = fs.lstatSync(full);
    if (st.isDirectory()) {
      prune(full, base, stats);
      if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
    } else if (keepIt(rel)) {
      stats.kept.push(rel);
    } else {
      stats.removedBytes += st.size;
      fs.rmSync(full, { force: true });
    }
  }
  return stats;
}

/**
 * Keep only the allowed files of a finished run. The app database in the local root is copied into
 * the main root first (under app/), then the local root and the project folder are deleted.
 */
export function retain(rr) {
  const appDest = path.join(rr.root, 'app');
  for (const n of ['tamma.db', 'tamma.db-wal', 'tamma.db-shm']) {
    for (const src of [path.join(rr.local, 'home', n), path.join(rr.local, n)]) {
      if (fs.existsSync(src)) { fs.mkdirSync(appDest, { recursive: true }); fs.copyFileSync(src, path.join(appDest, n)); break; }
    }
  }
  for (const d of [rr.local, rr.projects]) if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  const stats = prune(rr.root);
  fs.writeFileSync(path.join(rr.root, RETAINED), new Date().toISOString() + '\n');
  return stats;
}

/** True when a process of this user has its cwd or command line inside dir. */
function inUse(dir, table, cwds) {
  return table.some((r) => insideRoots(cwds.get(r.pid), [dir]) || r.command.includes(dir));
}

/**
 * Remove run roots older than maxAgeMs that no process uses and that were not retained. Bases are
 * the three run bases; only folders with a .bench-run.json marker (main base) or a matching main
 * root are touched. Returns the folders removed.
 */
export function sweepOld({ runsBase, localBase, projectsBase, maxAgeMs = 24 * 3600 * 1000, now = Date.now(), dryRun = false } = {}) {
  const removed = [];
  const table = listProcesses();
  const cwds = cwdMap();
  const old = (p) => { try { return now - fs.statSync(p).mtimeMs > maxAgeMs; } catch { return false; } };
  const ids = new Set();
  for (const name of fs.existsSync(runsBase) ? fs.readdirSync(runsBase) : []) {
    const root = path.join(runsBase, name);
    if (!fs.existsSync(path.join(root, MARKER))) continue; // not a run root
    ids.add(name);
    if (fs.existsSync(path.join(root, RETAINED))) continue;
    if (!old(path.join(root, MARKER)) || inUse(root, table, cwds)) continue;
    if (!dryRun) fs.rmSync(root, { recursive: true, force: true });
    removed.push(root);
  }
  // Local data folders and projects: removed when old and unused (retain() removes them at once).
  for (const base of [localBase, projectsBase]) {
    for (const name of base && fs.existsSync(base) ? fs.readdirSync(base) : []) {
      const dir = path.join(base, name);
      const ours = ids.has(name) || fs.existsSync(path.join(runsBase, name));
      if (!ours || !old(dir) || inUse(dir, table, cwds)) continue;
      if (!dryRun) fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    }
  }
  return removed;
}
