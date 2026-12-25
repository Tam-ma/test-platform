// Tests for runner/lib/sandbox: run roots, tree kill, leak audit, retention, the write sandbox.
// Everything happens in a temporary folder; the scan targets are fake HOME/TMPDIR folders there,
// so the tests never depend on (or touch) the real home.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beginRun } from './lib/sandbox/index.mjs';
import { compare, nameHasRunId, snapshot } from './lib/sandbox/audit.mjs';
import { commandInRoots, listProcesses, openPaths, runProcesses } from './lib/sandbox/procs.mjs';
import { createRunRoot, loadRunRoot, localIdFor, sandboxEnv } from './lib/sandbox/run-root.mjs';
import { retain, sweepOld } from './lib/sandbox/retention.mjs';
import { profileText, sandboxAvailable } from './lib/sandbox/seatbelt.mjs';

const isMac = process.platform === 'darwin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function fixture() {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  const bases = { runsBase: path.join(t, 'big', 'runs'), localBase: path.join(t, 'local'), projectsBase: path.join(t, 'projects') };
  fs.mkdirSync(path.join(t, 'big'), { recursive: true });
  const home = path.join(t, 'fakehome');
  const tmp = path.join(t, 'faketmp');
  for (const d of [home, path.join(home, '.cache'), path.join(home, 'Library', 'Caches'), tmp]) fs.mkdirSync(d, { recursive: true });
  const scanTargets = [
    { label: 'home', dir: home },
    { label: 'home/.cache', dir: path.join(home, '.cache') },
    { label: 'home/Library/Caches', dir: path.join(home, 'Library', 'Caches') },
    { label: 'tmpdir', dir: tmp },
  ];
  return { t, bases, home, tmp, scanTargets, done: () => fs.rmSync(t, { recursive: true, force: true }) };
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(50); }
  return fn();
}

test('run root: all roots and sandbox env point inside the run', () => {
  const f = fixture();
  try {
    const rr = createRunRoot({ runId: 's1__x__run-1', ...f.bases });
    assert.equal(rr.roots.length, 3);
    const env = sandboxEnv(rr, { PATH: '/usr/bin', HOME: '/Users/real' });
    for (const k of ['HOME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'CARGO_HOME', 'CARGO_TARGET_DIR', 'CARGO_BUILD_BUILD_DIR', 'npm_config_cache', 'npm_config_store_dir', 'BUN_INSTALL_CACHE_DIR', 'UIDRIVER_FRAMES_ROOT']) {
      assert.ok(env[k].startsWith(rr.root), `${k}=${env[k]}`);
    }
    assert.equal(sandboxEnv(rr, { HOME: '/Users/real' }, { keepHome: true }).HOME, '/Users/real');
    // keepLogins (the app and its agents): HOME and XDG config/data stay, temp and caches move.
    const app = sandboxEnv(rr, { HOME: '/Users/real' }, { keepLogins: true });
    assert.equal(app.HOME, '/Users/real');
    assert.equal(app.XDG_DATA_HOME, undefined);
    assert.equal(app.XDG_CONFIG_HOME, undefined);
    assert.ok(app.TMPDIR.startsWith(rr.root) && app.XDG_CACHE_HOME.startsWith(rr.root) && app.CARGO_TARGET_DIR.startsWith(rr.root));
    // A short local id (the daemon socket path is limited to 104 bytes).
    const long = 'u41m-kimi-k3.1-pro__s3__roombook-move__run-1';
    const short = createRunRoot({ runId: long, ...f.bases });
    assert.equal(path.basename(short.local), localIdFor(path.basename(short.root)));
    assert.ok(path.basename(short.local).length <= 13);
    assert.ok(path.basename(short.root).length <= 32);
    assert.equal(loadRunRoot(short.root, f.bases).local, short.local);
    assert.throws(() => createRunRoot({ runId: 's1__x__run-1', ...f.bases }), /already exists/);
    assert.throws(() => createRunRoot({ runId: 'y', ...f.bases, runsBase: path.join(f.t, 'not-mounted', 'runs') }), /does not exist/);
  } finally { f.done(); }
});

test('ownership: whole-path matching, pid reuse, run ids as whole tokens', () => {
  assert.equal(commandInRoots('node dev.js --project /h/TammaBench/s1__run-10', ['/h/TammaBench/s1__run-1']), false);
  assert.equal(commandInRoots('node dev.js --project /h/TammaBench/s1__run-1/app', ['/h/TammaBench/s1__run-1']), true);
  assert.equal(commandInRoots('tammad run --home=/h/l/u1', ['/h/l/u1']), true);
  assert.equal(nameHasRunId('cache-s1__run-10', 's1__run-1'), false);
  assert.equal(nameHasRunId('cache-s1__run-1.tmp', 's1__run-1'), true);
  // A tracked pid whose start time changed is a reused pid: not the run's, nor its children.
  const table = [
    { pid: 500, ppid: 1, pgid: 500, start: 2000, command: 'someone-else', zombie: false },
    { pid: 501, ppid: 500, pgid: 500, start: 2001, command: 'child', zombie: false },
  ];
  assert.deepEqual(runProcesses({ tracked: new Map([[500, 1000]]), table, roots: [] }).procs, []);
  assert.equal(runProcesses({ tracked: new Map([[500, 2000]]), table, roots: [] }).procs.length, 2);
  // In the roots by cwd, but its parent is someone else's (a shell a person opened there): a bystander.
  const t2 = [
    { pid: 600, ppid: 1, pgid: 600, start: 10, command: 'Terminal', zombie: false },
    { pid: 601, ppid: 600, pgid: 601, start: 5000, command: '-zsh', zombie: false },
    { pid: 602, ppid: 1, pgid: 602, start: 5000, command: 'node server.js', zombie: false },
    { pid: 603, ppid: 1, pgid: 603, start: 10, command: 'node old.js', zombie: false },
  ];
  const cwds = new Map([[601, '/r/proj'], [602, '/r/proj'], [603, '/r/proj']]);
  const r = runProcesses({ roots: ['/r/proj'], tracked: new Map(), runStart: 4000, table: t2, cwds });
  assert.deepEqual(r.procs.map((x) => x.pid), [602], 'only the orphan started after the run is the run\'s');
  assert.deepEqual(r.bystanders.map((x) => x.pid).sort(), [601, 603]);
  // runnerChildren: the runner's children started after the run are the run's; older ones are not.
  const t3 = [
    { pid: process.pid, ppid: 1, pgid: process.pid, start: 1, command: 'runner', zombie: false },
    { pid: 700, ppid: process.pid, pgid: 700, start: 5000, command: 'judge', zombie: false },
    { pid: 701, ppid: 700, pgid: 700, start: 5001, command: 'npm test', zombie: false },
    { pid: 702, ppid: process.pid, pgid: 702, start: 100, command: 'earlier child', zombie: false },
  ];
  assert.deepEqual(runProcesses({ runnerChildren: true, runStart: 4000, table: t3 }).procs.map((x) => x.pid).sort(), [700, 701]);
  // A bystander whose parent exits (re-parented to launchd) stays a bystander once known.
  const t4 = [{ pid: 601, ppid: 1, pgid: 601, start: 5000, command: '-zsh', zombie: false }];
  const known = new Set(['601@5000']);
  assert.deepEqual(runProcesses({ roots: ['/r/proj'], runStart: 4000, table: t4, cwds, knownBystanders: known }).procs, []);
  assert.equal(runProcesses({ roots: ['/r/proj'], runStart: 4000, table: t4, cwds }).procs.length, 1, 'unknown, it would be taken in');
  // Same process group as a run process, started after the run: the run's (a double-forked daemon).
  const t5 = [
    { pid: 800, ppid: 1, pgid: 800, start: 5000, command: 'tracked', zombie: false },
    { pid: 801, ppid: 1, pgid: 800, start: 5001, command: 'daemon', zombie: false },
    { pid: 802, ppid: 1, pgid: 800, start: 10, command: 'older, same group', zombie: false },
  ];
  assert.deepEqual(runProcesses({ tracked: new Map([[800, 5000]]), runStart: 4000, table: t5 }).procs.map((x) => x.pid).sort(), [800, 801]);
});

test('tree kill: stops the tracked child, its grandchild and a detached child whose parent exited', { skip: process.platform === 'win32' }, async () => {
  const f = fixture();
  try {
    const sb = await beginRun({ runId: 'kill', bases: f.bases, scanTargets: f.scanTargets, requireSandbox: false, graceMs: 2000, intervalMs: 100 });
    const pidsFile = path.join(sb.rr.dirs.tmp, 'pids.json');
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const forever = ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'];
      const g = spawn(process.execPath, forever, { stdio: 'ignore' });
      const d = spawn(process.execPath, forever, { stdio: 'ignore', detached: true, cwd: '/' });
      d.unref();
      fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ g: g.pid, d: d.pid }));
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore', cwd: '/' });
    sb.track(child.pid);
    const pids = await waitFor(() => fs.existsSync(pidsFile) && JSON.parse(fs.readFileSync(pidsFile, 'utf8')));
    // A sample may be running already (then this one is skipped): sample until the tracker has seen both.
    const seen = () => [pids.g, pids.d].every((p) => [...sb.tracker.seen.values()].some((r) => r.pid === p));
    for (let i = 0; i < 50 && !seen(); i++) { await sb.tracker.sample(); if (!seen()) await sleep(100); }
    assert.ok(seen(), 'the tracker saw the grandchild and the detached child');
    // The parent goes away: the detached child is now an orphan with its own session and no tie
    // to the run except the tracker having seen it.
    process.kill(child.pid, 'SIGKILL');
    await waitFor(() => !alive(child.pid));
    assert.ok(alive(pids.g) && alive(pids.d));
    const end = await sb.end();
    assert.equal(alive(pids.g), false, 'grandchild stopped');
    assert.equal(alive(pids.d), false, 'detached child stopped');
    assert.ok(end.containment.killed.length >= 1, 'SIGTERM-ignoring processes were force-killed');
    assert.deepEqual(end.containment.survivors, []);
  } finally { f.done(); }
});

test('tracker: adopts the parent of a run process (the app, launched outside the runner tree)', { skip: process.platform === 'win32' }, async () => {
  const f = fixture();
  let sb = null;
  try {
    sb = await beginRun({ runId: 'adopt', bases: f.bases, scanTargets: f.scanTargets, requireSandbox: false, graceMs: 2000, intervalMs: 200, adoptParent: (row) => row.command.includes('fake-app-marker') });
    // The "app": started outside the run roots (cwd /, nothing about the run in its command line),
    // it starts a "daemon" whose command line names the run's data folder.
    const app = spawn(process.execPath, ['-e', 'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--home", process.env.FAKE_HOME], { stdio: "ignore" }); setInterval(() => {}, 1000)', 'fake-app-marker'], { cwd: '/', stdio: 'ignore', detached: true, env: { ...process.env, FAKE_HOME: sb.rr.dirs.appHome } });
    app.unref();
    const adopted = await waitFor(() => sb.tracker.tracked.has(app.pid), 10000);
    assert.ok(adopted, `the app pid was adopted (skew ${sb.tracker.skewMs} ms, errors ${JSON.stringify(sb.tracker.errors.slice(0, 3))}, bystanders ${JSON.stringify([...sb.tracker.bystanders.values()].map((b) => [b.pid, b.start, b.command.slice(0, 80)]))}, run start ${sb.tracker.runStart})`);
    const end = await sb.end();
    assert.ok(end.containment.terminated.some((r) => r.pid === app.pid));
    assert.ok(!alive(app.pid));
    assert.equal(end.machine_leaks.clean, true, JSON.stringify(end.machine_leaks));
  } finally {
    if (sb) await sb.end();
    // Never leave the fake app (this test's own process) behind, even when the test fails.
    for (const r of listProcesses()) if (r.command.startsWith(process.execPath) && r.command.includes('fake-app-marker')) try { process.kill(r.pid, 'SIGKILL'); } catch {}
    f.done();
  }
});

test('audit: flags a stray HOME file, a stray listener and a stray process', async () => {
  const f = fixture();
  const procs = [];
  try {
    const rr = createRunRoot({ runId: 'audit', ...f.bases });
    const before = snapshot(f.scanTargets);
    // A file a run process wrote outside its roots (and still has open).
    const writer = spawn(process.execPath, ['-e', 'const fs = require("node:fs"); fs.openSync(process.argv[1], "w"); setInterval(() => {}, 1000)', path.join(f.home, '.stray-config')], { cwd: rr.projects, stdio: 'ignore' });
    procs.push(writer);
    // A file some other program wrote: listed, not a leak (the machine is shared).
    fs.writeFileSync(path.join(f.home, '.someone-else'), 'x');
    // A dev server started in the project folder, still listening.
    const server = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(0, "127.0.0.1"); setInterval(() => {}, 1000)'], { cwd: rr.projects, stdio: 'ignore' });
    procs.push(server);
    // A process pointed at the run root that is still alive.
    const stray = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', rr.root], { cwd: '/', stdio: 'ignore' });
    procs.push(stray);
    await waitFor(() => fs.existsSync(path.join(f.home, '.stray-config')));
    await sleep(300);
    const after = snapshot(f.scanTargets);
    // The run's processes, as the tracker would have recorded them (pid and start time).
    const runProcs = listProcesses().filter((r) => [writer.pid, server.pid, stray.pid].includes(r.pid));
    assert.equal(runProcs.length, 3);
    const { leaks, unattributed } = compare(before, after, { runId: rr.runId, roots: rr.roots, procs: runProcs, written: [] });
    const kinds = (k) => leaks.filter((l) => l.kind === k);
    assert.ok(kinds('file').some((l) => l.where === 'home/.stray-config'), JSON.stringify(leaks));
    assert.ok(!leaks.some((l) => l.where === 'home/.someone-else'), JSON.stringify(leaks));
    assert.ok(unattributed.some((l) => l.where === 'home/.someone-else'), JSON.stringify(unattributed));
    assert.ok(kinds('listener').some((l) => l.pid === server.pid), JSON.stringify(leaks));
    assert.ok(kinds('process').some((l) => l.pid === stray.pid), JSON.stringify(leaks));
    // The same process as a zombie has ended: it is not a leak.
    const dead = compare(before, { ...after, processes: after.processes.map((p) => (p.pid === stray.pid ? { ...p, zombie: true, command: '<defunct>' } : p)) }, { runId: rr.runId, roots: rr.roots, procs: runProcs, written: [] });
    assert.ok(!dead.leaks.some((l) => l.kind === 'process' && l.pid === stray.pid), JSON.stringify(dead.leaks));
    // Nothing new: no leaks.
    const clean = compare(after, snapshot(f.scanTargets), { runId: rr.runId, roots: [], procs: [] });
    assert.equal(clean.leaks.filter((l) => l.kind === 'file').length, 0);
  } finally {
    for (const p of procs) try { p.kill('SIGKILL'); } catch {}
    f.done();
  }
});

test('audit: open files are listed once for all new entries, and a failed list is one error, not a pass', async () => {
  const f = fixture();
  const procs = [];
  try {
    const rr = createRunRoot({ runId: 'many', ...f.bases });
    const before = snapshot(f.scanTargets);
    for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(f.tmp, `other-${i}`));
    fs.mkdirSync(path.join(f.tmp, 'held é', 'deep'), { recursive: true });
    const holder = spawn(process.execPath, ['-e', 'require("node:fs").openSync(process.argv[1], "w"); setInterval(() => {}, 1000)', path.join(f.tmp, 'held é', 'deep', 'x')], { cwd: '/', stdio: 'ignore' });
    procs.push(holder);
    const tabbed = spawn(process.execPath, ['-e', 'require("node:fs").openSync(process.argv[1], "w"); setInterval(() => {}, 1000)', path.join(f.tmp, 'tab\tname')], { cwd: '/', stdio: 'ignore' });
    procs.push(tabbed);
    await waitFor(() => fs.existsSync(path.join(f.tmp, 'tab\tname')));
    await waitFor(() => fs.existsSync(path.join(f.tmp, 'held é', 'deep', 'x')));
    const after = snapshot(f.scanTargets);
    const run = { runId: rr.runId, roots: rr.roots, procs: listProcesses().filter((r) => [holder.pid, tabbed.pid].includes(r.pid)), written: [] };
    let calls = 0;
    const { leaks, unattributed } = compare(before, after, run, { listOpen: () => { calls++; return openPaths(); } });
    assert.equal(calls, 1);
    const files = leaks.filter((l) => l.kind === 'file').sort((a, b) => a.where.localeCompare(b.where));
    assert.deepEqual(files.map((l) => [l.where, l.detail, l.cleanable]), [['tmpdir/held é', `held open by run pid ${holder.pid}`, false], ['tmpdir/tab\tname', `held open by run pid ${tabbed.pid}`, true]]);
    assert.equal(unattributed.filter((l) => l.where.startsWith('tmpdir/other-')).length, 300);
    const blind = compare(before, after, run, { listOpen: () => { throw new Error('lsof failed'); } });
    assert.equal(blind.leaks.filter((l) => l.kind === 'audit_error').length, 1);
  } finally {
    for (const p of procs) try { p.kill('SIGKILL'); } catch {}
    f.done();
  }
});

test('end(): a stray file written by a run process is reported, cleaned into leaks/, and the record is not clean', async () => {
  const f = fixture();
  try {
    const sb = await beginRun({ runId: 'leaky', bases: f.bases, scanTargets: f.scanTargets, requireSandbox: false, graceMs: 1000, intervalMs: 100 });
    const stray = path.join(f.tmp, 'stray-cache');
    const named = path.join(f.tmp, `lock-${sb.rr.runId}`);
    fs.writeFileSync(named, 'x'); // named after the run, but no run process touched it: reported, left in place
    const child = spawn(process.execPath, ['-e', `const fs = require('node:fs'); const fd = fs.openSync(${JSON.stringify(stray)}, 'w'); fs.writeSync(fd, 'x'); setInterval(() => {}, 1000)`], { stdio: 'ignore' });
    sb.track(child.pid);
    await waitFor(() => fs.existsSync(stray));
    await waitFor(() => sb.tracker.written.size > 0);
    const end = await sb.end();
    assert.equal(end.machine_leaks.clean, false);
    const leak = end.machine_leaks.leaks.find((l) => l.where === 'tmpdir/stray-cache');
    assert.ok(leak?.cleaned, JSON.stringify(end.machine_leaks));
    assert.equal(fs.existsSync(stray), false);
    assert.equal(fs.readdirSync(sb.rr.dirs.leaks).length, 1);
    const byName = end.machine_leaks.leaks.find((l) => l.where === `tmpdir/lock-${sb.rr.runId}`);
    assert.ok(byName && !byName.cleaned, JSON.stringify(end.machine_leaks));
    assert.ok(fs.existsSync(named), 'a name-only match is never moved');
    assert.ok(fs.existsSync(path.join(sb.rr.root, 'machine-leaks.json')));
    assert.ok(fs.existsSync(path.join(sb.rr.root, '.ended')));
    assert.equal(await sb.discard(), false, 'a root with leaks is kept as evidence');
    assert.ok(fs.existsSync(sb.rr.root));
  } finally { f.done(); }
});

test('end(): a run that stays inside its roots has an empty leak audit', async () => {
  const f = fixture();
  try {
    const sb = await beginRun({ runId: 'tidy', bases: f.bases, scanTargets: f.scanTargets, requireSandbox: false, graceMs: 1000, intervalMs: 100 });
    const env = sb.env({}, { PATH: process.env.PATH });
    const child = spawn(process.execPath, ['-e', 'const fs=require("node:fs"),p=require("node:path"),os=require("node:os"); fs.writeFileSync(p.join(os.tmpdir(),"t"),"x"); fs.mkdirSync(p.join(os.homedir(),".cache","tool"),{recursive:true}); require("node:net").createServer().listen(0,"127.0.0.1"); setInterval(()=>{},1000)'], { env, cwd: sb.rr.projects, stdio: 'ignore' });
    sb.track(child.pid, { group: false });
    await sleep(600);
    const end = await sb.end();
    assert.equal(end.machine_leaks.clean, true, JSON.stringify(end.machine_leaks));
    assert.deepEqual(end.machine_leaks.leaks, []);
    assert.equal(alive(child.pid), false);
    assert.equal(await sb.discard(), true);
    assert.equal(fs.existsSync(sb.rr.root), false);
  } finally { f.done(); }
});

test('retention: keeps only the result JSON, timeline, recording, app database and judge outputs', () => {
  const f = fixture();
  try {
    const rr = createRunRoot({ runId: 'keep', ...f.bases });
    const put = (p, s = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
    const W = rr.dirs.work;
    put(path.join(W, 's1__orch-m__task-t__run-1.json'));
    put(path.join(W, 's1__orch-m__task-t__run-1.timeline.json'));
    put(path.join(W, 'timeline.jsonl'));
    put(path.join(W, 's1__orch-m__task-t__run-1.mov'));
    put(path.join(W, 'judge-fable.stdout.txt'));
    put(path.join(W, 'judge-neon.stderr.txt'));
    put(path.join(W, 'judge-prompt.txt'));
    put(path.join(rr.local, 'home', 'tamma.db'));
    put(path.join(rr.local, 'home', 'tamma.db-wal'));
    put(path.join(rr.local, 'home', 'tamma.db-shm'));
    put(path.join(rr.local, 'home', 'logs', 'daemon.log'));
    put(path.join(W, 'judge-fable-123', 'repo', 'node_modules', 'a.js'));
    put(path.join(rr.dirs.cargoTarget, 'debug', 'big.bin'), 'x'.repeat(1000));
    put(path.join(rr.dirs.frames, 'f_1.jpg'));
    put(path.join(rr.projects, 'app', 'src', 'index.js'));
    put(path.join(W, 'events.json'));
    put(path.join(W, 'ro', 'deep', 'x.txt'));
    fs.chmodSync(path.join(W, 'ro', 'deep'), 0o500);
    fs.chmodSync(path.join(W, 'ro'), 0o500);
    const stats = retain(rr);
    const left = [];
    const walk = (d) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.lstatSync(p).isDirectory()) walk(p); else left.push(path.relative(rr.root, p)); } };
    walk(rr.root);
    assert.deepEqual(left.sort(), [
      '.bench-run.json', '.retained',
      'app/tamma.db', 'app/tamma.db-shm', 'app/tamma.db-wal',
      'work/judge-fable.stdout.txt', 'work/judge-neon.stderr.txt', 'work/judge-prompt.txt',
      'work/s1__orch-m__task-t__run-1.json', 'work/s1__orch-m__task-t__run-1.mov', 'work/s1__orch-m__task-t__run-1.timeline.json',
      'work/timeline.jsonl',
    ].sort());
    assert.equal(fs.existsSync(rr.local), false);
    assert.equal(fs.existsSync(rr.projects), false);
    assert.ok(stats.removedBytes >= 1000);
  } finally { f.done(); }
});

test('startup sweep: removes old unused run roots, keeps retained, recent and in-use ones', async () => {
  const f = fixture();
  let holder = null;
  try {
    const mk = (id) => createRunRoot({ runId: id, ...f.bases });
    const old = mk('old');
    const kept = mk('kept');
    const busy = mk('busy');
    const fresh = mk('fresh');
    fs.writeFileSync(path.join(kept.root, '.retained'), 'x');
    holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: busy.root, stdio: 'ignore' });
    await sleep(300);
    const past = (Date.now() - 48 * 3600 * 1000) / 1000;
    for (const r of [old, kept, busy]) {
      for (const n of ['.bench-run.json', '.alive']) fs.utimesSync(path.join(r.root, n), past, past);
      for (const d of [r.local, r.projects]) fs.utimesSync(d, past, past);
    }
    const removed = sweepOld(f.bases);
    assert.ok(removed.includes(old.root) && removed.includes(old.local) && removed.includes(old.projects), JSON.stringify(removed));
    for (const r of [kept, busy, fresh]) assert.ok(fs.existsSync(r.root), r.root);
  } finally {
    try { holder?.kill('SIGKILL'); } catch {}
    f.done();
  }
});

test('retention: never copies the app database through a link', () => {
  const f = fixture();
  try {
    const rr = createRunRoot({ runId: 'links', ...f.bases });
    const secret = path.join(f.home, 'secret.db');
    fs.writeFileSync(secret, 'owner data');
    fs.mkdirSync(path.join(rr.local, 'home'), { recursive: true });
    fs.symlinkSync(secret, path.join(rr.local, 'home', 'tamma.db'));
    fs.writeFileSync(path.join(rr.local, 'home', 'tamma.db-wal'), 'wal');
    // app/ planted as a link to a folder outside the run.
    const outside = path.join(f.home, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(rr.root, 'app'));
    retain(rr);
    assert.equal(fs.existsSync(path.join(rr.root, 'app', 'tamma.db')), false, 'the linked db is not copied');
    assert.equal(fs.readFileSync(path.join(rr.root, 'app', 'tamma.db-wal'), 'utf8'), 'wal');
    assert.ok(fs.lstatSync(path.join(rr.root, 'app')).isDirectory());
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing written through the planted link');
    assert.equal(fs.readFileSync(secret, 'utf8'), 'owner data');
  } finally { f.done(); }
});

test('startup sweep: an ended run waiting for import is kept up to 14 days', () => {
  const f = fixture();
  try {
    const mk = (id, ageH) => {
      const r = createRunRoot({ runId: id, ...f.bases });
      fs.writeFileSync(path.join(r.root, '.ended'), 'x');
      const t = (Date.now() - ageH * 3600 * 1000) / 1000;
      for (const n of ['.bench-run.json', '.alive', '.ended']) fs.utimesSync(path.join(r.root, n), t, t);
      return r;
    };
    const waiting = mk('waiting', 48);
    const stale = mk('stale', 15 * 24);
    const removed = sweepOld(f.bases);
    assert.ok(fs.existsSync(waiting.root));
    assert.ok(removed.skipped.some((s) => s.root === waiting.root));
    assert.ok(removed.includes(stale.root) && !fs.existsSync(stale.root));
  } finally { f.done(); }
});

test('write sandbox: a sandboxed program writes inside the run root only, and can still read', { skip: !isMac || !sandboxAvailable() ? 'needs macOS sandbox-exec' : false }, () => {
  const f = fixture();
  try {
    const rr = createRunRoot({ runId: 'sb', ...f.bases });
    const profile = path.join(rr.dirs.sandbox, 'p.sb');
    fs.writeFileSync(profile, profileText({ writable: rr.roots }));
    const inside = path.join(rr.dirs.tmp, 'ok');
    const outside = path.join(f.home, 'escaped');
    const r = spawnSync('/usr/bin/sandbox-exec', ['-f', profile, '/bin/sh', '-c', `echo a > '${inside}'; echo b > '${outside}'; cat /etc/hosts >/dev/null && echo read-ok`], { encoding: 'utf8' });
    assert.ok(fs.existsSync(inside), 'write inside the root allowed');
    assert.equal(fs.existsSync(outside), false, 'write outside the root denied');
    assert.match(r.stdout, /read-ok/);
    // Children inherit the profile.
    const r2 = spawnSync('/usr/bin/sandbox-exec', ['-f', profile, process.execPath, '-e', `require('node:child_process').spawnSync('/usr/bin/touch', [${JSON.stringify(outside)}])`], { encoding: 'utf8' });
    assert.equal(r2.status, 0);
    assert.equal(fs.existsSync(outside), false, 'a child of the sandboxed program is held too');
  } finally { f.done(); }
});
