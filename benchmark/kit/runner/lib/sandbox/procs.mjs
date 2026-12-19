// Process containment for one run. The runner records the pids it starts (and the app's pid, which
// LaunchServices parents to launchd, not to the runner). A Tracker samples the run's process set
// while it runs, so a child that detaches (new session, parent gone) is still known. At the end the
// whole set is stopped: SIGTERM, then SIGKILL after the grace period. A final sweep also catches any
// process whose working directory or command line points into the run's roots.
import { execFileSync } from 'node:child_process';
import { insideRoots } from './run-root.mjs';

// lsof is /usr/sbin/lsof on macOS, /usr/bin/lsof on Linux.
export const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find((p) => { try { return execFileSync('/bin/test', ['-x', p]), true; } catch { return false; } }) ?? 'lsof';

const UID = typeof process.getuid === 'function' ? process.getuid() : null;

function sh(cmd, args, timeout = 30000) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    return String(e.stdout ?? '');
  }
}

/** This user's processes: pid, ppid, pgid, command line. */
export function listProcesses() {
  const out = sh('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,uid=,command=']);
  const rows = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const row = { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), command: m[5] };
    if (UID === null || row.uid === UID) rows.push(row);
  }
  return rows;
}

/** Working directory of each process of this user (one lsof call). */
export function cwdMap() {
  const out = sh(LSOF, ['-a', '-d', 'cwd', ...(UID === null ? [] : ['-u', String(UID)]), '-Fpn']);
  const map = new Map();
  let pid = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid) map.set(pid, line.slice(1));
  }
  return map;
}

/** Listening TCP sockets and UDP sockets of this user: [{ pid, proto, address, port }]. */
export function listeners() {
  const rows = [];
  for (const args of [['-iTCP', '-sTCP:LISTEN'], ['-iUDP']]) {
    const out = sh(LSOF, ['-nP', ...args, ...(UID === null ? [] : ['-a', '-u', String(UID)]), '-FpPn']);
    let pid = null;
    let proto = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('P')) proto = line.slice(1);
      else if (line.startsWith('n') && pid) {
        const n = line.slice(1);
        if (n.includes('->')) continue; // a connected socket, not a listener
        const m = /^(.*):(\d+|\*)$/.exec(n);
        if (m && m[2] !== '*') rows.push({ pid, proto: (proto || '').toLowerCase(), address: m[1], port: Number(m[2]) });
      }
    }
  }
  return rows;
}

/** The runner itself and its ancestors: never part of the run set. */
function selfAndAncestors(table) {
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const out = new Set();
  let p = process.pid;
  while (p && !out.has(p)) {
    out.add(p);
    p = byPid.get(p)?.ppid ?? 0;
  }
  return out;
}

/**
 * The run's processes now: tracked pids and their descendants, members of tracked process groups,
 * and any process whose cwd or command line points into the roots.
 */
export function runProcesses({ roots = [], pids = [], pgids = [], table = listProcesses(), cwds = null } = {}) {
  const exclude = selfAndAncestors(table);
  const children = new Map();
  for (const r of table) {
    if (!children.has(r.ppid)) children.set(r.ppid, []);
    children.get(r.ppid).push(r.pid);
  }
  const alive = new Set(table.map((r) => r.pid));
  const set = new Set();
  const stack = pids.filter((p) => alive.has(p));
  while (stack.length) {
    const p = stack.pop();
    if (set.has(p)) continue;
    set.add(p);
    stack.push(...(children.get(p) ?? []));
  }
  const groups = new Set(pgids.filter((g) => g > 1));
  if (roots.length || groups.size) {
    const c = roots.length ? (cwds ?? cwdMap()) : new Map();
    for (const r of table) {
      if (groups.has(r.pgid)) set.add(r.pid);
      else if (roots.length && (insideRoots(c.get(r.pid), roots) || roots.some((root) => r.command.includes(root)))) set.add(r.pid);
    }
    // Descendants of anything found by group/cwd/argv too.
    const more = [...set];
    while (more.length) {
      const p = more.pop();
      for (const ch of children.get(p) ?? []) if (!set.has(ch)) { set.add(ch); more.push(ch); }
    }
  }
  for (const p of exclude) set.delete(p);
  const byPid = new Map(table.map((r) => [r.pid, r]));
  return [...set].map((p) => byPid.get(p)).filter(Boolean);
}

/** Samples the run's process set (and its listeners) while the run is going. */
export class Tracker {
  constructor({ roots = [], intervalMs = 3000, watchDirs = [] } = {}) {
    this.roots = roots;
    this.watchDirs = watchDirs; // open files under these (outside the roots) are recorded for the audit
    this.opened = new Set();
    this.intervalMs = intervalMs;
    this.pids = new Set();
    this.pgids = new Set();
    this.seen = new Map(); // pid -> command when first seen (a reused pid has another command)
    this.ports = new Map(); // "proto:port" -> { pid, command }
    this.timer = null;
  }

  track(pid, { group = false } = {}) {
    if (!pid) return;
    this.pids.add(pid);
    if (group) this.pgids.add(pid);
    this.sample();
  }

  sample() {
    const table = listProcesses();
    const procs = runProcesses({ roots: this.roots, pids: [...this.pids], pgids: [...this.pgids], table });
    for (const r of procs) if (!this.seen.has(r.pid)) this.seen.set(r.pid, r.command);
    const mine = new Set(procs.map((r) => r.pid));
    if (mine.size) for (const l of listeners()) if (mine.has(l.pid)) this.ports.set(`${l.proto}:${l.port}`, { pid: l.pid, command: this.seen.get(l.pid) });
    if (mine.size && this.watchDirs.length) {
      const out = sh(LSOF, ['-p', [...mine].join(','), '-Fn'], 20000);
      for (const line of out.split('\n')) {
        if (!line.startsWith('n/')) continue;
        const p = line.slice(1);
        if (!insideRoots(p, this.roots) && this.watchDirs.some((d) => p.startsWith(d + '/'))) this.opened.add(p);
      }
    }
    return procs;
  }

  start() {
    if (!this.timer) {
      this.timer = setInterval(() => { try { this.sample(); } catch {} }, this.intervalMs);
      this.timer.unref?.();
    }
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Every process of the run alive now: live set plus earlier-seen pids that still run the same command. */
  current() {
    const table = listProcesses();
    const live = runProcesses({ roots: this.roots, pids: [...this.pids], pgids: [...this.pgids], table });
    const ids = new Set(live.map((r) => r.pid));
    const exclude = selfAndAncestors(table);
    for (const r of table) if (!ids.has(r.pid) && !exclude.has(r.pid) && this.seen.get(r.pid) === r.command) { live.push(r); ids.add(r.pid); }
    // Descendants of re-found detached processes.
    const children = new Map();
    for (const r of table) { if (!children.has(r.ppid)) children.set(r.ppid, []); children.get(r.ppid).push(r); }
    const stack = [...live];
    while (stack.length) for (const ch of children.get(stack.pop().pid) ?? []) if (!ids.has(ch.pid) && !exclude.has(ch.pid)) { ids.add(ch.pid); live.push(ch); stack.push(ch); }
    for (const r of live) if (!this.seen.has(r.pid)) this.seen.set(r.pid, r.command);
    return live;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * Stop the run's whole process set: SIGTERM, wait up to graceMs, then SIGKILL. Processes that appear
 * while stopping (a parent respawning a child) are picked up on each pass. Returns what happened.
 */
export async function killRun(tracker, { graceMs = 10_000, pollMs = 200 } = {}) {
  tracker.stop();
  const terminated = new Map();
  const signal = (procs, sig) => {
    for (const r of procs) {
      try { process.kill(r.pid, sig); if (!terminated.has(r.pid)) terminated.set(r.pid, r.command); } catch {}
    }
  };
  signal(tracker.current(), 'SIGTERM');
  const end = Date.now() + graceMs;
  let left = [];
  while (Date.now() < end) {
    await sleep(pollMs);
    left = tracker.current();
    if (!left.length) break;
    signal(left.filter((r) => !terminated.has(r.pid)), 'SIGTERM');
  }
  const killed = [];
  for (let pass = 0; pass < 5; pass++) {
    left = tracker.current();
    if (!left.length) break;
    for (const r of left) { try { process.kill(r.pid, 'SIGKILL'); killed.push({ pid: r.pid, command: r.command }); } catch {} }
    await sleep(pollMs);
  }
  const survivors = tracker.current().filter((r) => isAlive(r.pid));
  return {
    terminated: [...terminated].map(([pid, command]) => ({ pid, command })),
    killed,
    survivors: survivors.map((r) => ({ pid: r.pid, command: r.command })),
  };
}
