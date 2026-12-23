// Process containment for one run.
//
// Which processes are the run's (never a guess: the machine is shared, and a wrong kill is the
// worst outcome):
//   - the pids the runner tracks (what it starts, and the app's pid, which LaunchServices parents
//     to launchd, not to the runner), and all their descendants;
//   - with runnerChildren, everything the runner starts after the run began;
//   - an orphan (parent launchd) that started after the run began and has its cwd or command line
//     in the run's roots: a dev server or daemon a run process detached;
//   - a process that started after the run in the process group of a run process.
// A process is identified by pid AND start time, re-checked before every signal, so a reused pid
// is never signalled. A process that is in the roots by cwd or command line but descends from
// something that is not the run's (a person's shell, another agent) is a bystander: it is
// remembered by identity for the whole run, reported, and never signalled, even after its parent
// exits.
//
// A Tracker samples the run's set while the run goes (asynchronously, so the runner is not
// blocked), so a child whose parent exits is still known. At the end the whole set is stopped:
// SIGTERM, then SIGKILL after the grace period.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { insideRoots } from './run-root.mjs';

const execFileP = promisify(execFile);

// lsof is /usr/sbin/lsof on macOS, /usr/bin/lsof on Linux.
export const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) ?? 'lsof';

const UID = typeof process.getuid === 'function' ? process.getuid() : null;
// ps prints start times in the C locale only with LC_ALL=C; another locale would not parse.
const TOOL_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C' };

const failed = (cmd, e) => new Error(`${cmd} failed (${e.code ?? e.signal ?? `exit ${e.status ?? e.code}`})`);
const okExit = (e, okCodes) => okCodes.includes(e.status ?? e.code) && !e.signal && !e.killed && e.code !== 'ETIMEDOUT';

/** Run a tool. Throws when it fails (no output to read is not "nothing found"). lsof exits 1 for "none". */
function sh(cmd, args, { timeout = 30000, okCodes = [0] } = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: TOOL_ENV });
  } catch (e) {
    if (okExit(e, okCodes)) return String(e.stdout ?? '');
    throw failed(cmd, e);
  }
}

async function shAsync(cmd, args, { timeout = 30000, okCodes = [0] } = {}) {
  try {
    return (await execFileP(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, env: TOOL_ENV })).stdout;
  } catch (e) {
    if (okExit(e, okCodes)) return String(e.stdout ?? '');
    throw failed(cmd, e);
  }
}

const PS = ['/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,uid=,stat=,lstart=,command=']];
function parsePs(out) {
  const rows = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s(.*)$/.exec(line);
    if (!m) continue;
    const row = { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), zombie: m[5].startsWith('Z'), start: Date.parse(m[6]), command: m[7].trim() };
    if (UID === null || row.uid === UID) rows.push(row);
  }
  if (!rows.length || rows.some((r) => Number.isNaN(r.start))) throw new Error('ps output could not be read');
  return rows;
}

/**
 * This user's processes: pid, ppid, pgid, start (ms; with the pid, its identity), zombie flag and
 * command line. Throws when ps fails: an empty list would read as "nothing to stop".
 */
export const listProcesses = () => parsePs(sh(...PS));
export const listProcessesAsync = async () => parsePs(await shAsync(...PS));

export const identity = (r) => `${r.pid}@${r.start}`;

/**
 * How far ps start times are ahead of the wall clock, in ms (Linux derives them from the boot time,
 * which drifts). Measured on this process, whose real start is performance.timeOrigin. 0 when ps
 * cannot be read.
 */
export function psClockSkew(table = null) {
  try {
    const self = (table ?? listProcesses()).find((r) => r.pid === process.pid);
    return self ? self.start - Math.floor(performance.timeOrigin / 1000) * 1000 : 0;
  } catch {
    return 0;
  }
}

const CWD = () => [LSOF, ['-a', '-d', 'cwd', ...(UID === null ? [] : ['-u', String(UID)]), '-Fpn'], { okCodes: [0, 1] }];
function parseCwd(out) {
  const map = new Map();
  let pid = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid) map.set(pid, line.slice(1));
  }
  return map;
}
/** Working directory of each process of this user (one lsof call). */
export const cwdMap = () => parseCwd(sh(...CWD()));
export const cwdMapAsync = async () => parseCwd(await shAsync(...CWD()));

const LISTEN_ARGS = [['-iTCP', '-sTCP:LISTEN'], ['-iUDP']].map((a) => ['-nP', ...a, ...(UID === null ? [] : ['-a', '-u', String(UID)]), '-FpPn']);
function parseListeners(outs) {
  const rows = [];
  for (const out of outs) {
    let pid = null;
    let proto = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('P')) proto = line.slice(1);
      else if (line.startsWith('n') && pid) {
        const m = /^(.*):(\d+|\*)$/.exec(line.slice(1));
        if (m && m[2] !== '*') rows.push({ pid, proto: (proto || '').toLowerCase(), address: m[1], port: Number(m[2]) });
      }
    }
  }
  return rows;
}
/** Listening TCP sockets and UDP sockets of this user: [{ pid, proto, address, port }]. Throws when lsof fails. */
export const listeners = () => parseListeners(LISTEN_ARGS.map((a) => sh(LSOF, a, { okCodes: [0, 1] })));
export const listenersAsync = async () => parseListeners(await Promise.all(LISTEN_ARGS.map((a) => shAsync(LSOF, a, { okCodes: [0, 1] }))));

/** lsof prints bytes it takes for unprintable (every non-ASCII one, in the C locale) as \xNN. */
const unescapeName = (s) => (s.includes('\\') ? Buffer.from(s.replace(/\\\\|\\x([0-9a-f]{2})/gi, (m, hex) => (hex ? String.fromCharCode(parseInt(hex, 16)) : '\\')), 'latin1').toString('utf8') : s);

function parseWrites(out) {
  const paths = [];
  let mode = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('f')) mode = '';
    else if (line.startsWith('a')) mode = line.slice(1);
    else if (line.startsWith('n/') && /[wu]/.test(mode)) paths.push(unescapeName(line.slice(1)));
  }
  return paths;
}
/** Paths that the given pids have open for writing (lsof access mode w or u). Throws when lsof fails. */
export const openForWrite = (pids) => (pids.length ? parseWrites(sh(LSOF, ['-p', pids.join(','), '-Fan'], { timeout: 20000, okCodes: [0, 1] })) : []);
/**
 * Everything this user's processes have open (working folders too), from one lsof call:
 * { paths: path -> set of pids, files: "device:inode" -> set of pids }. The second finds a file
 * whatever lsof makes of its name, and under another name of the same file. Throws when lsof fails or
 * shows nothing at all: this process always has files open.
 */
export function openPaths() {
  const paths = new Map();
  const files = new Map();
  const add = (map, key, pid) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(pid); };
  let pid = null;
  let dev = null;
  for (const line of sh(LSOF, ['-nP', ...(UID === null ? [] : ['-u', String(UID)]), '-FpfDin'], { okCodes: [0, 1] }).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('f')) dev = null;
    else if (line.startsWith('D')) dev = Number(line.slice(1));
    else if (line.startsWith('i') && pid && dev !== null) add(files, `${dev}:${line.slice(1)}`, pid);
    else if (line.startsWith('n/') && pid) add(paths, unescapeName(line.slice(1)), pid);
  }
  if (!paths.size) throw new Error('lsof output could not be read');
  return { paths, files };
}
export const openForWriteAsync = async (pids) => (pids.length ? parseWrites(await shAsync(LSOF, ['-p', pids.join(','), '-Fan'], { timeout: 20000, okCodes: [0, 1] })) : []);

/** True when a command line names a root as a whole path (root followed by /, a space, a quote or the end). */
export function commandInRoots(command, roots) {
  return roots.some((root) => {
    let i = command.indexOf(root);
    while (i !== -1) {
      const next = command[i + root.length];
      const prev = i === 0 ? ' ' : command[i - 1];
      if ((next === undefined || next === '/' || /[\s'"=:]/.test(next)) && /[\s'"=:]/.test(prev)) return true;
      i = command.indexOf(root, i + 1);
    }
    return false;
  });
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
 * The run's processes now, from a process table.
 * tracked: Map pid -> start (identity); a tracked pid whose start changed is a reused pid: ignored.
 * runStart: ms; nothing that started before it is taken in by cwd, command line or group.
 * skewMs: how far ps start times are ahead of the wall clock (psClockSkew).
 * adoptParent(row): a parent that started after the run and matches is the run's too (the app,
 * which LaunchServices starts outside the runner's tree, found through its daemon in the roots).
 * runnerChildren: the runner's own children that started after the run began are the run's (a
 * runner process that runs one run at a time: everything it starts belongs to that run).
 * knownBystanders: identities found earlier to be someone else's; never taken in.
 * Returns { procs, bystanders, adopted } (bystanders: in the roots by cwd or command line, but not
 * the run's; adopted: parents taken in through adoptParent).
 */
export function runProcesses({ roots = [], tracked = new Map(), runStart = 0, skewMs = 0, adoptParent = null, runnerChildren = false, knownBystanders = new Set(), table = listProcesses(), cwds = null } = {}) {
  const exclude = selfAndAncestors(table);
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const children = new Map();
  for (const r of table) {
    if (!children.has(r.ppid)) children.set(r.ppid, []);
    children.get(r.ppid).push(r.pid);
  }
  const isBystander = (r) => knownBystanders.has(identity(r));
  // ps start times have 1 s resolution and, on Linux, drift from the wall clock: skewMs corrects
  // the drift (psClockSkew), the 2 s margin covers the rounding.
  const afterStart = (r) => r.start - skewMs >= runStart - 2000;
  const set = new Set();
  const addTree = (pid) => {
    const stack = [pid];
    while (stack.length) {
      const p = stack.pop();
      if (set.has(p) || exclude.has(p)) continue;
      set.add(p);
      stack.push(...(children.get(p) ?? []));
    }
  };
  for (const [pid, start] of tracked) {
    const r = byPid.get(pid);
    if (r && r.start === start) addTree(pid);
  }
  if (runnerChildren) for (const c of children.get(process.pid) ?? []) if (afterStart(byPid.get(c)) && !isBystander(byPid.get(c))) addTree(c);
  const bystanders = [];
  const adopted = [];
  if (roots.length) {
    const c = cwds ?? cwdMap();
    const inRoots = (r) => insideRoots(c.get(r.pid), roots) || commandInRoots(r.command, roots);
    for (const r of table) {
      if (set.has(r.pid) || exclude.has(r.pid) || !inRoots(r)) continue;
      if (isBystander(r)) { bystanders.push({ pid: r.pid, start: r.start, command: r.command }); continue; }
      // Walk up through parents that are themselves in the roots and started after the run.
      // Reaching a run process, or launchd, makes it the run's. Anything else (a shell a person
      // opened there, another agent) is someone else's.
      let up = r;
      let ours = false;
      while (up && afterStart(up) && !isBystander(up)) {
        if (set.has(up.ppid)) { ours = true; break; }
        if (up.ppid <= 1) { ours = true; break; }
        const parent = byPid.get(up.ppid);
        if (!parent || parent === up || isBystander(parent)) break;
        if (adoptParent && afterStart(parent) && !exclude.has(parent.pid) && adoptParent(parent)) { adopted.push(parent); addTree(parent.pid); ours = true; break; }
        if (!inRoots(parent)) break;
        up = parent;
      }
      if (ours) addTree(r.pid);
      else bystanders.push({ pid: r.pid, start: r.start, command: r.command });
    }
  }
  // Same process group as a run process, started after the run (a daemon that forked twice but kept
  // its group). The runner's own group is never used: it is shared with the shell that started it.
  const runnerGroup = byPid.get(process.pid)?.pgid;
  const groups = new Set([...set].map((p) => byPid.get(p)?.pgid).filter((g) => g > 1 && g !== runnerGroup && ![...exclude].some((x) => byPid.get(x)?.pgid === g)));
  if (groups.size) for (const r of table) if (!set.has(r.pid) && !exclude.has(r.pid) && groups.has(r.pgid) && afterStart(r) && !isBystander(r)) addTree(r.pid);
  return { procs: [...set].map((p) => byPid.get(p)).filter(Boolean), bystanders: bystanders.filter((b) => !set.has(b.pid)), adopted };
}

/** Samples the run's process set (and its listeners and written files) while the run goes. */
export class Tracker {
  constructor({ roots = [], intervalMs = 2000, watchDirs = [], runStart = Date.now(), adoptParent = null, runnerChildren = false, onSample = null } = {}) {
    this.roots = roots;
    this.adoptParent = adoptParent;
    this.runnerChildren = runnerChildren;
    this.watchDirs = watchDirs; // files under these (outside the roots) written by the run are recorded for the audit
    this.written = new Set();
    this.intervalMs = intervalMs;
    this.runStart = runStart;
    this.skewMs = psClockSkew();
    this.onSample = onSample;
    this.tracked = new Map(); // pid -> start
    this.seen = new Map(); // identity -> { pid, start, command }
    this.bystanders = new Map(); // identity -> { pid, start, command }
    this.ports = new Map(); // "proto:port" -> { pid, command }
    this.errors = [];
    this.errorStreak = 0;
    this.maxErrorStreak = 0;
    this.timer = null;
    this.busy = false;
  }

  opts(table, cwds) {
    return { roots: this.roots, tracked: this.tracked, runStart: this.runStart, skewMs: this.skewMs, adoptParent: this.adoptParent, runnerChildren: this.runnerChildren, knownBystanders: new Set(this.bystanders.keys()), table, cwds };
  }

  record({ procs, bystanders, adopted }) {
    for (const a of adopted) this.tracked.set(a.pid, a.start);
    for (const b of bystanders) { const id = identity(b); if (!this.bystanders.has(id)) this.bystanders.set(id, b); }
    for (const r of procs) {
      const id = identity(r);
      if (!this.seen.has(id)) this.seen.set(id, { pid: r.pid, start: r.start, command: r.command });
    }
  }

  ok() { this.errorStreak = 0; }
  fail(e) {
    this.errors.push(String(e.message ?? e));
    this.errorStreak++;
    this.maxErrorStreak = Math.max(this.maxErrorStreak, this.errorStreak);
  }

  /** Track a pid the runner knows is the run's (a child it spawned, the app it launched). */
  track(pid) {
    if (!pid) return;
    try {
      const table = listProcesses();
      const r = table.find((x) => x.pid === pid);
      if (r) this.tracked.set(pid, r.start);
      this.record(runProcesses(this.opts(table, this.roots.length ? cwdMap() : null)));
    } catch (e) {
      this.fail(e);
    }
  }

  /** One sample, without blocking the runner. */
  async sample() {
    if (this.busy) return [];
    this.busy = true;
    try {
      const [table, cwds] = await Promise.all([listProcessesAsync(), this.roots.length ? cwdMapAsync() : Promise.resolve(null)]);
      const res = runProcesses(this.opts(table, cwds));
      this.record(res);
      const mine = new Set(res.procs.map((r) => r.pid));
      if (mine.size) {
        const [ls, writes] = await Promise.all([listenersAsync(), this.watchDirs.length ? openForWriteAsync([...mine]) : Promise.resolve([])]);
        for (const l of ls) if (mine.has(l.pid)) this.ports.set(`${l.proto}:${l.port}`, { pid: l.pid, command: res.procs.find((r) => r.pid === l.pid)?.command ?? '' });
        for (const p of writes) if (!insideRoots(p, this.roots) && this.watchDirs.some((d) => p.startsWith(d + '/'))) this.written.add(p);
      }
      this.ok();
      this.onSample?.();
      return res.procs;
    } catch (e) {
      this.fail(e);
      return [];
    } finally {
      this.busy = false;
    }
  }

  start() {
    if (!this.timer) {
      this.timer = setInterval(() => { this.sample(); }, this.intervalMs);
      this.timer.unref?.();
    }
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Every process of the run alive now: the live set, plus earlier-seen processes still running
   * with the same identity (pid and start time) and their descendants. Throws when ps or lsof fails.
   */
  current(table = listProcesses()) {
    const tracked = new Map(this.tracked);
    const byPid = new Map(table.map((r) => [r.pid, r]));
    for (const s of this.seen.values()) if (byPid.get(s.pid)?.start === s.start) tracked.set(s.pid, s.start);
    const res = runProcesses({ ...this.opts(table, this.roots.length ? cwdMap() : null), tracked });
    this.record(res);
    return res.procs;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Signal a process only if it still has the same identity. */
function signalIfSame(r, sig) {
  let now;
  try { now = listProcesses().find((x) => x.pid === r.pid); } catch { return false; }
  if (!now || now.start !== r.start) return false;
  try { process.kill(r.pid, sig); return true; } catch { return false; }
}

/**
 * Stop the run's whole process set: SIGTERM, wait up to graceMs, then SIGKILL. Processes that appear
 * while stopping (a parent respawning a child) are picked up on each pass. Returns what happened.
 * Throws when the process table cannot be read (the caller records that as an audit failure).
 */
export async function killRun(tracker, { graceMs = 10_000, pollMs = 200 } = {}) {
  tracker.stop();
  const terminated = new Map();
  const term = (procs) => {
    const table = listProcesses();
    const byPid = new Map(table.map((r) => [r.pid, r]));
    for (const r of procs) {
      if (terminated.has(identity(r))) continue;
      if (byPid.get(r.pid)?.start !== r.start) continue;
      try { process.kill(r.pid, 'SIGTERM'); terminated.set(identity(r), { pid: r.pid, command: r.command }); } catch {}
    }
  };
  term(tracker.current());
  const end = Date.now() + graceMs;
  let left = [];
  while (Date.now() < end) {
    await sleep(pollMs);
    left = tracker.current().filter((r) => !r.zombie);
    if (!left.length) break;
    term(left);
  }
  const killed = new Map();
  for (let pass = 0; pass < 5; pass++) {
    left = tracker.current().filter((r) => !r.zombie);
    if (!left.length) break;
    for (const r of left) if (signalIfSame(r, 'SIGKILL')) killed.set(identity(r), { pid: r.pid, command: r.command });
    await sleep(pollMs);
  }
  const survivors = tracker.current().filter((r) => !r.zombie);
  return {
    terminated: [...terminated.values()],
    killed: [...killed.values()],
    survivors: survivors.map((r) => ({ pid: r.pid, command: r.command })),
    bystanders: [...tracker.bystanders.values()].map((b) => ({ pid: b.pid, command: b.command })),
  };
}
