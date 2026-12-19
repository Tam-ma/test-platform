// Leak audit: what a run left on the machine outside its roots. Fail-closed: a leak marks the run
// `setup_problem`, never a pass.
//
// Before the run and after its processes are stopped, the audit takes a snapshot of:
//   - listening ports of this user,
//   - this user's processes,
//   - the top-level entries of: HOME, ~/.cache, ~/Library/Caches, $TMPDIR and the /Volumes/Big top
//     level (the scan list is configurable).
// A leak is:
//   - process: a process of the run still alive after the stop (it is killed again),
//   - listener: a port held by a process of the run after the stop, or a new listener whose
//     process has its cwd or command line in the run roots,
//   - file: a new top-level entry created since the run started, outside the run roots. It is the
//     run's (and moved into <root>/leaks/) when a run process had it open, or its name or target
//     points into the run. When no process holds it and nothing ties it to another program it is
//     still a leak (fail-closed) but left in place, since the machine is shared. An entry held
//     open by a process outside the run is another program's and is listed as unattributed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cwdMap, listeners, listProcesses, LSOF } from './procs.mjs';
import { insideRoots } from './run-root.mjs';

export function defaultScanTargets({ home = os.homedir(), tmpdir = process.env.TMPDIR || os.tmpdir(), big = '/Volumes/Big' } = {}) {
  return [
    { label: 'home', dir: home },
    { label: 'home/.cache', dir: path.join(home, '.cache') },
    { label: 'home/Library/Caches', dir: path.join(home, 'Library', 'Caches') },
    { label: 'tmpdir', dir: tmpdir },
    { label: 'big', dir: big },
  ];
}

function entries(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function born(p) {
  try {
    const s = fs.lstatSync(p);
    return Math.min(s.birthtimeMs || s.mtimeMs, s.ctimeMs);
  } catch {
    return null;
  }
}

/** A snapshot of the machine as the audit sees it. */
export function snapshot(targets = defaultScanTargets()) {
  return {
    at: Date.now(),
    files: Object.fromEntries(targets.map((t) => [t.label, { dir: t.dir, names: entries(t.dir) }])),
    listeners: listeners(),
    processes: listProcesses().map((r) => ({ pid: r.pid, command: r.command })),
  };
}

/** Pids holding p open (for a folder: anything inside it), via lsof. Bounded so a huge tree cannot stall. */
function holders(p) {
  let isDir = false;
  try { isDir = fs.lstatSync(p).isDirectory(); } catch { return []; }
  try {
    const out = execFileSync(LSOF, ['-Fp', ...(isDir ? ['+D', p] : [p])], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
    return [...new Set(out.split('\n').filter((l) => l.startsWith('p')).map((l) => Number(l.slice(1))))];
  } catch (e) {
    return [...new Set(String(e.stdout ?? '').split('\n').filter((l) => l.startsWith('p')).map((l) => Number(l.slice(1))))];
  }
}

const ignoredBy = (patterns) => {
  const res = (patterns || []).map((g) => new RegExp(`^${String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`));
  return (label, name) => res.some((re) => re.test(`${label}/${name}`));
};

/**
 * Compare two snapshots for one run. `run` is { runId, roots, start, pids (every pid the run had),
 * openedPaths (paths run processes had open, from the tracker) }.
 * Returns { leaks: [...], unattributed: [...] }. Each leak: { kind, where, detail, cleanable }.
 */
export function compare(before, after, run, { ignore = [] } = {}) {
  const leaks = [];
  const unattributed = [];
  const runPids = new Set(run.pids || []);
  const isIgnored = ignoredBy(ignore);
  const cwds = cwdMap();
  const ofRun = (pid, command = '') => runPids.has(pid) || insideRoots(cwds.get(pid), run.roots) || run.roots.some((r) => command.includes(r));

  // Processes still alive that belong to the run.
  const beforePids = new Set(before.processes.map((p) => p.pid));
  for (const p of after.processes) {
    if (p.pid === process.pid) continue;
    if (ofRun(p.pid, p.command) && (runPids.has(p.pid) || !beforePids.has(p.pid))) leaks.push({ kind: 'process', where: `pid ${p.pid}`, detail: p.command.slice(0, 300), pid: p.pid, cleanable: true });
  }

  // Listeners held by the run.
  const beforePorts = new Set(before.listeners.map((l) => `${l.proto}:${l.port}:${l.pid}`));
  const commandOf = new Map(after.processes.map((p) => [p.pid, p.command]));
  for (const l of after.listeners) {
    if (beforePorts.has(`${l.proto}:${l.port}:${l.pid}`) && !runPids.has(l.pid)) continue;
    if (ofRun(l.pid, commandOf.get(l.pid) ?? '')) leaks.push({ kind: 'listener', where: `${l.proto} ${l.address}:${l.port}`, detail: `pid ${l.pid} ${(commandOf.get(l.pid) ?? '').slice(0, 200)}`, pid: l.pid, cleanable: true });
  }

  // New top-level entries outside the roots.
  const opened = (run.openedPaths || []).map((p) => path.resolve(p));
  for (const [label, a] of Object.entries(after.files)) {
    const was = new Set(before.files[label]?.names ?? []);
    for (const name of a.names) {
      if (was.has(name)) continue;
      const full = path.join(a.dir, name);
      if (insideRoots(full, run.roots) || run.roots.some((r) => insideRoots(r, [full]))) continue; // a run root itself (or its parent base)
      const t = born(full);
      if (t !== null && t < run.start - 1000) continue; // older than the run: appeared in the listing only now
      const where = `${label}/${name}`;
      if (isIgnored(label, name)) { unattributed.push({ kind: 'file', where, detail: 'ignored by the scan config' }); continue; }
      let target = null;
      try { target = fs.readlinkSync(full); } catch {}
      const tied = name.includes(run.runId) || (target && insideRoots(target, run.roots)) || opened.some((p) => p === full || p.startsWith(full + path.sep));
      if (tied) { leaks.push({ kind: 'file', where, detail: 'created by the run', path: full, cleanable: true }); continue; }
      const held = holders(full);
      const byRun = held.filter((p) => ofRun(p));
      if (byRun.length) leaks.push({ kind: 'file', where, detail: `held open by run pid ${byRun.join(',')}`, path: full, cleanable: true });
      else if (held.length) unattributed.push({ kind: 'file', where, detail: `held open by pid ${held.join(',')} (not the run's)` });
      else leaks.push({ kind: 'file', where, detail: 'new since the run started; not attributable to another program', path: full, cleanable: false });
    }
  }
  return { leaks, unattributed };
}

/**
 * Clean up what is the run's: kill leaked processes and listener owners, move leaked files into
 * <root>/leaks/. Files that may be another program's (cleanable: false) stay where they are.
 */
export function cleanLeaks(rr, leaks) {
  const done = [];
  for (const l of leaks) {
    if (!l.cleanable) continue;
    if ((l.kind === 'process' || l.kind === 'listener') && l.pid) {
      try { process.kill(l.pid, 'SIGKILL'); done.push(l.where); } catch {}
    } else if (l.kind === 'file' && l.path) {
      const dest = path.join(rr.dirs.leaks, l.where.replace(/[/\\]+/g, '__'));
      try {
        fs.renameSync(l.path, dest);
        done.push(l.where);
      } catch {
        try { fs.cpSync(l.path, dest, { recursive: true, verbatimSymlinks: true }); fs.rmSync(l.path, { recursive: true, force: true }); done.push(l.where); } catch {}
      }
    }
  }
  return done;
}

/** The record that goes into the result file as `machine_leaks`. */
export function leakRecord({ leaks, unattributed, cleaned }) {
  return {
    clean: leaks.length === 0,
    leaks: leaks.map(({ kind, where, detail, cleanable }) => ({ kind, where, detail, cleaned: cleanable && cleaned.includes(where) })),
    unattributed,
  };
}
