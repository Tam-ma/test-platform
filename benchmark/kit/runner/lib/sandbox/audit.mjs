// Leak audit: what a run left on the machine outside its roots. A leak marks the run
// `setup_problem`, never a pass. The audit fails closed: when it cannot see (ps or lsof fails, a
// scanned folder becomes unreadable) that is a leak too (`audit_error`).
//
// Before the run and after its processes are stopped, the audit takes a snapshot of:
//   - listening ports of this user,
//   - this user's processes,
//   - the top-level entries of: HOME, ~/.cache, ~/Library/Caches, $TMPDIR, /tmp and the
//     /Volumes/Big top level (the scan list is configurable).
// It sees new top-level entries only, not writes inside folders that already exist (~/.npm,
// ~/.config/...): those are what the write sandbox is for.
//
// A leak is:
//   - process: a process of the run (same pid and start time) still alive after the stop;
//   - listener: a port held by a process of the run after the stop;
//   - file: a new top-level entry outside the run roots that the run is tied to: a run process had
//     it open for writing or holds it now, it links into the run, or its name carries the run id.
//     A file (not a folder) the run wrote, holds or links from is moved into <root>/leaks/; a
//     folder, or an entry tied by its name only, is reported and left in place.
// Everything else that changed is listed as `unattributed` (the machine is shared: other programs
// create temp folders and lock files all the time) and never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { identity, listeners, listProcesses, openPaths } from './procs.mjs';
import { insideRoots } from './run-root.mjs';

const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

export function defaultScanTargets({ home = os.homedir(), tmpdir = process.env.TMPDIR || os.tmpdir(), big = '/Volumes/Big' } = {}) {
  return [
    { label: 'home', dir: home },
    { label: 'home/.cache', dir: path.join(home, '.cache') },
    { label: 'home/Library/Caches', dir: path.join(home, 'Library', 'Caches') },
    { label: 'tmpdir', dir: tmpdir },
    { label: 'tmp', dir: '/tmp' },
    { label: 'big', dir: big },
  ].map((t) => ({ ...t, dir: realOr(t.dir) }));
}

function entries(dir) {
  try {
    return { names: fs.readdirSync(dir), error: null };
  } catch (e) {
    return { names: [], error: e.code === 'ENOENT' ? null : `${dir}: ${e.code ?? e.message}`, missing: e.code === 'ENOENT' };
  }
}

/** A snapshot of the machine as the audit sees it. Errors are recorded, not hidden. */
export function snapshot(targets = defaultScanTargets()) {
  const errors = [];
  const files = {};
  for (const t of targets) {
    const e = entries(t.dir);
    files[t.label] = { dir: t.dir, names: e.names, missing: Boolean(e.missing) };
    if (e.error) errors.push(e.error);
  }
  let ls = [];
  let ps = [];
  try { ls = listeners(); } catch (e) { errors.push(String(e.message)); }
  try { ps = listProcesses().map((r) => ({ pid: r.pid, start: r.start, command: r.command })); } catch (e) { errors.push(String(e.message)); }
  return { at: Date.now(), files, listeners: ls, processes: ps, errors };
}

/**
 * Who holds a new entry open, looked up in one list of this user's open files. One lsof call per
 * entry took over ten minutes when another program's tests had made thousands of temp folders.
 * holders(p, { isDir, isLink }): for a folder, anything inside it too; for a link, its target.
 */
function holdersIn({ paths, files }) {
  const under = new Map(); // a path or any folder above it -> pids
  for (const [p, pids] of paths) {
    for (let at = p; ; at = path.dirname(at)) {
      if (!under.has(at)) under.set(at, new Set());
      for (const pid of pids) under.get(at).add(pid);
      if (at === path.dirname(at)) break;
    }
  }
  return (p, { isDir, isLink }) => {
    let st = null;
    try { st = fs.statSync(p); } catch {} // a link to nothing: its name is all there is
    return [...new Set([...((isDir ? under.get(p) : paths.get(isLink ? realOr(p) : p)) ?? []), ...((st && files.get(`${st.dev}:${st.ino}`)) ?? [])])];
  };
}

const ignoredBy = (patterns) => {
  const res = (patterns || []).map((g) => new RegExp(`^${String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`));
  return (label, name) => res.some((re) => re.test(`${label}/${name}`));
};

/** The run id as a whole token in a name (run-1 is not in run-10). */
export const nameHasRunId = (name, runId) => new RegExp(`(^|[^A-Za-z0-9])${runId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9])`).test(name);

/**
 * Compare two snapshots for one run. `run` is { runId, roots, procs: [{pid, start}] (every process
 * the run had), written: [paths a run process had open for writing] }.
 * Returns { leaks: [...], unattributed: [...] }. Each leak: { kind, where, detail, cleanable, ... }.
 */
export function compare(before, after, run, { ignore = [], listOpen = openPaths } = {}) {
  const leaks = [];
  const unattributed = [];
  const isIgnored = ignoredBy(ignore);
  const runIds = new Set((run.procs || []).map(identity));
  const nowById = new Map(after.processes.map((p) => [p.pid, p]));
  const isRun = (pid) => { const p = nowById.get(pid); return Boolean(p && runIds.has(identity(p))); };

  for (const e of [...(before.errors || []), ...(after.errors || [])]) leaks.push({ kind: 'audit_error', where: 'audit', detail: e, cleanable: false });
  for (const [label, a] of Object.entries(after.files)) {
    if (a.missing && before.files[label] && !before.files[label].missing) leaks.push({ kind: 'audit_error', where: label, detail: `${a.dir} disappeared during the run`, cleanable: false });
  }

  // Processes of the run still alive. A zombie has ended and holds nothing: its parent, launchd or
  // another program, has only not read its exit code yet, which takes a while on a busy machine.
  for (const p of after.processes) {
    if (!p.zombie && p.pid !== process.pid && runIds.has(identity(p))) leaks.push({ kind: 'process', where: `pid ${p.pid}`, detail: p.command.slice(0, 300), pid: p.pid, start: p.start, cleanable: true });
  }

  // Listeners: the run's are leaks; new ones of other programs are listed.
  const beforePorts = new Set(before.listeners.map((l) => `${l.proto}:${l.port}:${l.pid}`));
  for (const l of after.listeners) {
    const p = nowById.get(l.pid);
    if (isRun(l.pid)) leaks.push({ kind: 'listener', where: `${l.proto} ${l.address}:${l.port}`, detail: `pid ${l.pid} ${(p?.command ?? '').slice(0, 200)}`, pid: l.pid, start: p.start, cleanable: true });
    else if (!beforePorts.has(`${l.proto}:${l.port}:${l.pid}`)) unattributed.push({ kind: 'listener', where: `${l.proto} ${l.address}:${l.port}`, detail: `new, pid ${l.pid} (not the run's)` });
  }

  // New top-level entries outside the roots.
  let holders = null; // made at the first entry that needs it
  const written = (run.written || []).map((p) => realOr(p));
  for (const [label, a] of Object.entries(after.files)) {
    const was = new Set(before.files[label]?.names ?? []);
    for (const name of a.names) {
      if (was.has(name)) continue;
      const full = path.join(a.dir, name);
      if (insideRoots(full, run.roots) || run.roots.some((r) => insideRoots(r, [full]))) continue; // a run root itself (or a base above it)
      const where = `${label}/${name}`;
      if (isIgnored(label, name)) { unattributed.push({ kind: 'file', where, detail: 'ignored by the scan config' }); continue; }
      let st = null;
      try { st = fs.lstatSync(full); } catch { continue; } // gone again
      const isDir = st.isDirectory();
      let target = null;
      if (st.isSymbolicLink()) { try { target = path.resolve(a.dir, fs.readlinkSync(full)); } catch {} }
      const wroteIt = written.some((p) => p === full);
      const wroteInside = written.some((p) => p.startsWith(full + path.sep));
      const linksIn = Boolean(target && insideRoots(target, run.roots));
      // Moved away only on hard evidence (a run process wrote it, or it links into the run). A name
      // match alone is reported, never touched: someone else may use the same id.
      if (wroteIt || wroteInside || linksIn) { leaks.push({ kind: 'file', where, detail: wroteInside ? 'a run process wrote inside it' : linksIn ? 'links into the run' : 'written by the run', path: full, cleanable: !isDir }); continue; }
      if (nameHasRunId(name, run.runId)) { leaks.push({ kind: 'file', where, detail: 'its name carries the run id (left in place)', path: full, cleanable: false }); continue; }
      if (!holders) {
        try { holders = holdersIn(listOpen()); } catch (e) {
          leaks.push({ kind: 'audit_error', where: 'audit', detail: `open files could not be listed: ${e.message}`, cleanable: false });
          holders = () => null;
        }
      }
      const held = holders(full, { isDir, isLink: st.isSymbolicLink() });
      if (!held) { unattributed.push({ kind: 'file', where, detail: 'new since the run started; who holds it could not be checked' }); continue; }
      const byRun = held.filter(isRun);
      if (byRun.length) leaks.push({ kind: 'file', where, detail: `held open by run pid ${byRun.join(',')}`, path: full, cleanable: !isDir });
      else if (held.length) unattributed.push({ kind: 'file', where, detail: `held open by pid ${held.join(',')} (not the run's)` });
      else unattributed.push({ kind: 'file', where, detail: 'new since the run started; no run process was seen with it' });
    }
  }
  return { leaks, unattributed };
}

/**
 * Clean up what is the run's: kill leaked processes and listener owners (only when pid and start
 * time still match), move leaked files (never folders) into <root>/leaks/. Nothing else is touched.
 */
export function cleanLeaks(rr, leaks) {
  const done = [];
  for (const l of leaks) {
    if (!l.cleanable) continue;
    if ((l.kind === 'process' || l.kind === 'listener') && l.pid) {
      let now = null;
      try { now = listProcesses().find((x) => x.pid === l.pid); } catch {}
      if (!now || now.start !== l.start) continue;
      try { process.kill(l.pid, 'SIGKILL'); done.push(l.where); } catch {}
    } else if (l.kind === 'file' && l.path) {
      const dest = path.join(rr.dirs.leaks, l.where.replace(/[/\\]+/g, '__'));
      try {
        if (!fs.lstatSync(l.path).isFile() && !fs.lstatSync(l.path).isSymbolicLink()) continue;
        fs.mkdirSync(rr.dirs.leaks, { recursive: true });
        try { fs.renameSync(l.path, dest); } catch { fs.copyFileSync(l.path, dest); fs.rmSync(l.path, { force: true }); }
        done.push(l.where);
      } catch {}
    }
  }
  return done;
}

/** The record that goes into the result file as `machine_leaks`. */
export function leakRecord({ leaks, unattributed, cleaned }) {
  return {
    clean: leaks.length === 0,
    leaks: leaks.map(({ kind, where, detail, cleanable }) => ({ kind, where, detail, cleaned: Boolean(cleanable && cleaned.includes(where)) })),
    unattributed,
  };
}
