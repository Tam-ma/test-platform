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
import { compare, snapshot } from './lib/sandbox/audit.mjs';
import { createRunRoot, sandboxEnv } from './lib/sandbox/run-root.mjs';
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
    assert.throws(() => createRunRoot({ runId: 's1__x__run-1', ...f.bases }), /already exists/);
    assert.throws(() => createRunRoot({ runId: 'y', ...f.bases, runsBase: path.join(f.t, 'not-mounted', 'runs') }), /does not exist/);
  } finally { f.done(); }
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
    sb.tracker.sample();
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

test('audit: flags a stray HOME file, a stray listener and a stray process', async () => {
  const f = fixture();
  const procs = [];
  try {
    const rr = createRunRoot({ runId: 'audit', ...f.bases });
    const before = snapshot(f.scanTargets);
    const start = Date.now();
    // A file the run wrote outside its roots.
    fs.writeFileSync(path.join(f.home, '.stray-config'), 'x');
    // A dev server started in the project folder, still listening.
    const server = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(0, "127.0.0.1"); setInterval(() => {}, 1000)'], { cwd: rr.projects, stdio: 'ignore' });
    procs.push(server);
    // A process pointed at the run root that is still alive.
    const stray = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', rr.root], { cwd: '/', stdio: 'ignore' });
    procs.push(stray);
    await sleep(800);
    const after = snapshot(f.scanTargets);
    const { leaks } = compare(before, after, { runId: rr.runId, roots: rr.roots, start, pids: [] });
    const kinds = (k) => leaks.filter((l) => l.kind === k);
    assert.ok(kinds('file').some((l) => l.where === 'home/.stray-config'), JSON.stringify(leaks));
    assert.ok(kinds('listener').some((l) => l.pid === server.pid), JSON.stringify(leaks));
    assert.ok(kinds('process').some((l) => l.pid === stray.pid), JSON.stringify(leaks));
    // Nothing new: no leaks.
    const clean = compare(after, snapshot(f.scanTargets), { runId: rr.runId, roots: [], start: Date.now(), pids: [] });
    assert.equal(clean.leaks.filter((l) => l.kind === 'file').length, 0);
  } finally {
    for (const p of procs) try { p.kill('SIGKILL'); } catch {}
    f.done();
  }
});

test('end(): a stray file written by a run process is reported, cleaned into leaks/, and the record is not clean', async () => {
  const f = fixture();
  try {
    const sb = await beginRun({ runId: 'leaky', bases: f.bases, scanTargets: f.scanTargets, requireSandbox: false, graceMs: 1000, intervalMs: 100 });
    const stray = path.join(f.tmp, `cache-${sb.rr.runId}`);
    const child = spawn(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(stray)}, 'x'); setInterval(() => {}, 1000)`], { stdio: 'ignore' });
    sb.track(child.pid);
    await waitFor(() => fs.existsSync(stray));
    const end = await sb.end();
    assert.equal(end.machine_leaks.clean, false);
    const leak = end.machine_leaks.leaks.find((l) => l.where === `tmpdir/cache-${sb.rr.runId}`);
    assert.ok(leak?.cleaned, JSON.stringify(end.machine_leaks));
    assert.equal(fs.existsSync(stray), false);
    assert.equal(fs.readdirSync(sb.rr.dirs.leaks).length, 1);
    assert.ok(fs.existsSync(path.join(sb.rr.root, 'machine-leaks.json')));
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
      fs.utimesSync(path.join(r.root, '.bench-run.json'), past, past);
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
