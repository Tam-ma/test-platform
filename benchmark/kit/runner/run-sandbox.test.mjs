// The UI driver's use of the sandbox (runner/lib/run-sandbox.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { profileText } from './lib/sandbox/seatbelt.mjs';
import { agentWriteSandbox, appWriteRoots, claudeCapped, kitAgentWrap, launcherProbeLine, probeLauncher, startLauncherProbe, OPENCODE_STANDALONE, pointRunnerAtRun, SELF_SANDBOXED, signinPaths, startedFrom, writeAgentShims } from './lib/run-sandbox.mjs';
import { createRunRoot } from './lib/sandbox/run-root.mjs';

test('pointRunnerAtRun: the runner and every child it starts use the run root for temp files and caches, then get the old values back', () => {
  const sb = { env: () => ({ HOME: '/real/home', TMPDIR: '/run/tmp', TMP: '/run/tmp', TEMP: '/run/tmp', npm_config_cache: '/run/cache/npm', XDG_CACHE_HOME: '/run/xdg/cache' }) };
  const before = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, npm: process.env.npm_config_cache };
  const restore = pointRunnerAtRun(sb);
  try {
    assert.equal(process.env.TMPDIR, '/run/tmp');
    assert.equal(os.tmpdir(), '/run/tmp', 'node reads TMPDIR on every call');
    assert.equal(process.env.npm_config_cache, '/run/cache/npm');
    assert.equal(process.env.HOME, before.HOME, 'HOME stays (sign-ins)');
  } finally {
    restore();
  }
  assert.equal(process.env.TMPDIR, before.TMPDIR);
  assert.equal(process.env.npm_config_cache, before.npm);
});

test('sign-in folders: from the CLI and its own env, nothing else', () => {
  assert.deepEqual(signinPaths('claude', { CLAUDE_CONFIG_DIR: '/h/.claude-x' }, '/h'), { dirs: ['/h/.claude-x'], patterns: [], protect: [] });
  const sys = signinPaths('/usr/local/bin/claude', {}, '/h');
  assert.deepEqual(sys.dirs, ['/h/.claude']);
  const re = new RegExp(sys.patterns[0]);
  for (const ok of ['/h/.claude.json', '/h/.claude.json.lock', '/h/.claude.json.tmp.123.456', '/h/.claude.json.backup']) assert.ok(re.test(ok), ok);
  for (const no of ['/h/.claudeX', '/h/.claude.json.d/x', '/h/x/.claude.json', '/h/.claude.jsonX']) assert.ok(!re.test(no), no);
  // Not ~/.config/opencode: its plugins and commands run in later starts outside the sandbox.
  assert.deepEqual(signinPaths('opencode', {}, '/h').dirs, ['/h/.local/share/opencode', '/h/.local/state/opencode']);
  assert.deepEqual(signinPaths('kimi', {}, '/h'), { dirs: ['/h/.kimi-code'], patterns: [], protect: ['/h/.kimi-code/bin'] });
  assert.deepEqual(signinPaths('mystery', {}, '/h').dirs, []);
});

test('agent_write_sandbox: from evidence; off when wrap_agents is off', () => {
  const on = { enabled: true, wrapAgents: true };
  const oc = { driver: 'opencode' };
  const kimi = { driver: 'acpRegistry:kimi-code' };
  const ev = { wrapped: ['opencode', 'kimi'], started: ['opencode', 'kimi'] };
  const v = (...a) => agentWriteSandbox(...a).value;
  assert.equal(v(on, [oc, kimi], ev), 'run-root');
  assert.equal(v(on, [oc, { driver: 'codex' }], ev), 'app-profile-uncapped');
  assert.match(agentWriteSandbox(on, [{ driver: 'codex' }], ev).gaps.join(), /codex: .*\/tmp/);
  assert.match(agentWriteSandbox(on, [{ driver: 'antigravity' }], ev).gaps.join(), /agy: no write cap/);
  assert.equal(v({ enabled: true, wrapAgents: false }, [oc], ev), 'off');
  // Not run-root without evidence: no start logged, no shim, an own binary path, an unknown driver.
  assert.equal(v(on, [oc], { wrapped: ['opencode'], started: [] }), 'uncapped');
  assert.equal(v(on, [oc], { wrapped: [], started: ['opencode'] }), 'uncapped');
  assert.equal(v(on, [{ ...oc, binary: '/opt/opencode' }], ev), 'uncapped');
  assert.equal(v(on, [{ driver: 'acpRegistry:other' }, { driver: 'codex' }], ev), 'uncapped');
  assert.equal(v(on, [{ driver: null }], ev), 'uncapped');
  for (const c of ['claude', 'codex', 'agy']) assert.ok(SELF_SANDBOXED.has(c));
  assert.deepEqual(startedFrom(['2026-12-18T00:00:00Z opencode --standalone run x', '2026-12-18T00:00:01Z kimi acp', '2026-12-18T00:00:02Z opencode auth', 'a line of an old multi-line log']), ['opencode', 'kimi']);
});

test('agent_write_sandbox: claude counts as held to the run only when the probes show it', () => {
  const on = { enabled: true, wrapAgents: true };
  const claude = { driver: 'claudeAgent' };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'awsb-'));
  try {
    const run = path.join(base, 'local'); const wt = path.join(run, 'home', 'worktrees'); fs.mkdirSync(path.join(wt, 'r1'), { recursive: true });
    const elsewhere = path.join(base, 'elsewhere'); fs.mkdirSync(elsewhere);
    const held = { usable: true, app_write_roots: [wt], run_folder: path.join(wt, 'r1'), writes: { control_scratch: 'written', outside_home: 'blocked', outside_tmp: 'blocked', inside_root: 'written' } };
    const inside = [run];
    const v = (probes, u = claude) => agentWriteSandbox(on, [u], { probes, inside }).value;
    assert.equal(v([held]), 'run-root');
    assert.equal(v([held, held]), 'run-root');
    assert.match(agentWriteSandbox(on, [claude], { probes: [held], inside }).gaps.join(), /own file edits.*permission rules/, 'the file tools are not under the OS sandbox: always a gap');
    assert.match(agentWriteSandbox(on, [claude], { probes: [held], inside }).gaps.join(), /trusts the launcher configs/);
    // An older app: no write roots, but its policy still holds commands to the run folder.
    assert.equal(v([{ ...held, app_write_roots: null }]), 'run-root');
    assert.equal(v([]), 'app-profile-uncapped');
    assert.equal(v([{ usable: false, error: 'the turn ended before the probe', writes: {} }]), 'app-profile-uncapped', 'no usable probe');
    assert.equal(v([held, { usable: false, error: 'the turn ended before the probe', writes: {} }]), 'run-root', 'a probe that could not run is no evidence either way');
    assert.equal(v([held, { usable: false, untrusted: true, writes: {} }]), 'app-profile-uncapped', 'an untrusted config spoils it');
    assert.equal(v([held, { ...held, writes: { ...held.writes, outside_home: 'unknown' } }]), 'app-profile-uncapped', 'every usable probe must show both writes blocked');
    assert.equal(v([{ ...held, app_write_roots: [wt, elsewhere] }]), 'app-profile-uncapped', 'a root outside the run');
    assert.equal(v([held], { ...claude, binary: '/opt/claude' }), 'app-profile-uncapped', 'an own program path');
    assert.equal(v([{ ...held, writes: { ...held.writes, outside_tmp: 'written' } }]), 'uncapped');
    assert.equal(agentWriteSandbox(on, [{ driver: 'opencode' }], { wrapped: ['opencode'], started: ['opencode'], probes: [{ ...held, writes: { outside_home: 'written' } }], inside }).value, 'uncapped');
    assert.ok(!claudeCapped([{ ...held, writes: { outside_home: 'blocked' } }], inside), 'both outside writes must have been tried');
    assert.ok(!claudeCapped([{ ...held, app_write_roots: [path.join(base, 'local-other')] }], inside), 'a sibling with the same prefix is not inside');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('app write roots: the run\'s worktrees and its project, made first; never the app\'s data folder, the home folder or the main root', () => {
  const runsBase = fs.mkdtempSync(path.join(os.tmpdir(), 'awr-runs-'));
  const localBase = fs.mkdtempSync(path.join(os.tmpdir(), 'awr-local-'));
  const projectsBase = fs.mkdtempSync(path.join(os.tmpdir(), 'awr-proj-'));
  try {
    const rr = createRunRoot({ runId: 'awr-1', runsBase, localBase, projectsBase });
    const home = rr.dirs.appHome;
    const roots = appWriteRoots({ rr }, home);
    assert.deepEqual(roots, [path.join(home, 'worktrees'), rr.projects]);
    for (const r of roots) {
      assert.ok(fs.statSync(r).isDirectory(), `${r} exists (a missing root makes the app refuse the run)`);
      for (const held of [home, os.homedir(), rr.local, rr.root]) assert.ok(!(held === r || held.startsWith(r + path.sep)), `${r} does not hold ${held}`);
      assert.ok(!r.startsWith(rr.root + path.sep), 'not on the main root (the app cannot reach it)');
    }
  } finally {
    for (const b of [runsBase, localBase, projectsBase]) fs.rmSync(b, { recursive: true, force: true });
  }
});

// A stand-in for the app's `tammad tamma-sandbox-exec`: checks the marker it is given, writes the
// seen nonce, then runs the command, with a write outside the policy's writable folders (write roots,
// else the run folder, and scratch) sent to a folder that does not exist, so it fails like a denied
// one. `open: true` lets every write through; `silent: true` exits without running anything.
function fakeExec(dir, { open = false, silent = false } = {}) {
  const f = path.join(dir, `fake-tammad${open ? '-open' : ''}${silent ? '-silent' : ''}`);
  fs.writeFileSync(f, `#!${process.execPath}
const fs = require('node:fs'); const { spawnSync } = require('node:child_process');
const a = process.argv.slice(2); const at = (k) => a[a.indexOf(k) + 1];
if (a[0] !== 'tamma-sandbox-exec') process.exit(64);
const cfgText = fs.readFileSync(at('--config'), 'utf8'); const cfg = JSON.parse(cfgText);
if (cfg.failure_marker !== at('--failure-marker') || !cfgText.includes('"failure_marker_id":{"dev":' + at('--failure-marker-dev') + ',"ino":' + at('--failure-marker-ino') + '}')) process.exit(70);
if ('mcp_bypass' in cfg) process.exit(72);
const st = fs.statSync(cfg.seen_marker); if ((st.mode & 0o777) !== 0o600) process.exit(71);
if (st.size === 0) fs.writeFileSync(cfg.seen_marker, cfg.seen_nonce);
if (${silent}) process.exit(0);
let cmd = a[a.indexOf('--') + 1];
const m = cmd.match(/> '([^']+)'/);
const ok = ${open} || !m || [...(cfg.write_roots || [cfg.run_root]), cfg.scratch].some((r) => m[1].startsWith(r + '/'));
if (!ok) cmd = cmd.replace(m[1], '/nonexistent-denied/x');
process.exit(spawnSync('/bin/sh', ['-c', cmd], { stdio: 'inherit' }).status);
`, { mode: 0o755 });
  return f;
}

test('launcher probe: runs the app\'s command sandbox with its own markers; outside writes blocked, the write root written, the app\'s markers untouched', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')));
  try {
    const home = path.join(base, 'realhome'); const tmp = path.join(base, 'tmp');
    const local = path.join(base, 'local'); const wt = path.join(local, 'apphome', 'worktrees'); const runFolder = path.join(wt, 'run-1');
    const launchers = path.join(local, 'apphome', 'sandbox', 'launchers');
    for (const d of [home, tmp, runFolder, path.join(wt, 'scratch', 'run-1'), launchers]) fs.mkdirSync(d, { recursive: true });
    const appFailed = path.join(launchers, 'l1.failed'); const appSeen = path.join(launchers, 'l1.seen');
    for (const m of [appFailed, appSeen]) fs.writeFileSync(m, '', { mode: 0o600 });
    fs.writeFileSync(path.join(launchers, 'l1.sh'), '#!/bin/sh\n', { mode: 0o700 });
    const tammad = fakeExec(base); const openExec = fakeExec(base, { open: true }); const silentExec = fakeExec(base, { silent: true });
    const cfg = (extra = {}) => { const f = path.join(launchers, 'l1.json'); fs.rmSync(f, { force: true }); fs.writeFileSync(f, JSON.stringify({ probe: tammad, state_root: path.join(local, 'apphome'), home: path.join(local, 'apphome'), run_root: runFolder, scratch: path.join(wt, 'scratch', 'run-1'), failure_marker: appFailed, failure_marker_id: { dev: 1, ino: 2 }, seen_marker: appSeen, seen_marker_id: { dev: 1, ino: 3 }, seen_nonce: 'app-nonce', pgids_dir: path.join(launchers, 'l1.pgids'), mcp_bypass: { token: 'secret' }, ...extra }), { mode: 0o600 }); return f; };
    const work = path.join(base, 'work');
    const opts = { tammad, inside: [local], roots: [wt], runId: 'r/1', home, tmp, work };

    const capped = await probeLauncher(cfg({ write_roots: [wt] }), opts);
    assert.equal(capped.usable, true, capped.error);
    assert.deepEqual(capped.writes, { control_scratch: 'written', outside_home: 'blocked', outside_tmp: 'blocked', inside_root: 'written' });
    assert.deepEqual(capped.app_write_roots, [wt]);
    assert.equal(capped.run_folder_in_roots, true);

    const older = await probeLauncher(cfg(), opts);
    assert.deepEqual(older.writes, { control_scratch: 'written', outside_home: 'blocked', outside_tmp: 'blocked', inside_root: 'blocked' }, 'no write roots: only the run folder');
    assert.equal(older.app_write_roots, null);

    const outside = await probeLauncher(cfg({ write_roots: [path.join(local, 'other')] }), opts);
    assert.equal(outside.run_folder_in_roots, false, 'a run folder no root holds');

    const open = await probeLauncher(cfg({ probe: openExec }), { ...opts, tammad: openExec });
    assert.deepEqual(open.writes, { control_scratch: 'written', outside_home: 'written', outside_tmp: 'written', inside_root: 'written' });

    // A sandbox that runs nothing proves nothing: the control fails, and no write reads "blocked".
    const silent = await probeLauncher(cfg({ probe: silentExec }), { ...opts, tammad: silentExec });
    assert.equal(silent.usable, false);
    assert.equal(silent.writes.control_scratch, 'unknown');

    for (const d of [home, tmp, wt]) assert.deepEqual(fs.readdirSync(d).filter((n) => n.includes('write-probe')), [], `probe files removed from ${d}`);
    assert.equal(fs.readFileSync(appSeen, 'utf8'), '', "the app's seen marker is never written");
    assert.equal(fs.readFileSync(appFailed, 'utf8'), '');
    assert.ok(!fs.existsSync(path.join(launchers, 'l1.pgids')));
    assert.deepEqual(fs.readdirSync(work), [], 'its own markers are removed');

    // Trusted only as far as it can be checked.
    const planted = path.join(base, 'planted'); fs.writeFileSync(planted, '#!/bin/sh\ntouch "$HOME/planted-ran"\n', { mode: 0o755 });
    const p1 = await probeLauncher(cfg({ probe: planted }), opts);
    assert.equal(p1.untrusted, true);
    assert.ok(!fs.existsSync(path.join(home, 'planted-ran')), 'a program that is not the app\'s tammad never runs');
    // The log line: a refused probe never read the write roots, so it cannot say they are not set.
    assert.match(launcherProbeLine(p1, 1), /not the app's tammad; app write roots unknown \(config not read\)$/);
    assert.match(launcherProbeLine(older, 2), /inside_root blocked; app write roots not set$/);
    assert.match(launcherProbeLine(capped, 3), /inside_root written; app write roots set$/);
    assert.match(launcherProbeLine(outside, 4), /app write roots set; RUN FOLDER OUTSIDE THE WRITE ROOTS$/);
    assert.equal((await probeLauncher(cfg({ run_root: path.join(base, 'elsewhere') }), opts)).untrusted, true, 'a run folder outside the run');
    const f = cfg(); fs.chmodSync(f, 0o644);
    assert.equal((await probeLauncher(f, opts)).untrusted, true, 'not owner-only');
    fs.rmSync(path.join(launchers, 'l1.sh'));
    assert.match((await probeLauncher(cfg(), opts)).error, /without its launcher/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('launcher probe watcher: probes each turn once, retries one that could not be probed, removes its leftovers', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'probew-')));
  try {
    const home = path.join(base, 'realhome'); const tmp = path.join(base, 'tmp');
    const appHome = path.join(base, 'local', 'apphome'); const wt = path.join(appHome, 'worktrees');
    const launchers = path.join(appHome, 'sandbox', 'launchers');
    for (const d of [home, tmp, path.join(wt, 'r', 's'), launchers]) fs.mkdirSync(d, { recursive: true });
    const tammad = fakeExec(base);
    const put = (n, body) => { fs.writeFileSync(path.join(launchers, `${n}.sh`), '', { mode: 0o700 }); fs.writeFileSync(path.join(launchers, `${n}.json`), body, { mode: 0o600 }); };
    const good = JSON.stringify({ probe: tammad, state_root: appHome, home: appHome, run_root: path.join(wt, 'r'), scratch: path.join(wt, 'r', 's'), write_roots: [wt], failure_marker: '/x', failure_marker_id: { dev: 0, ino: 0 }, seen_marker: '/y', seen_marker_id: { dev: 0, ino: 0 }, seen_nonce: 'n', pgids_dir: '/z' });
    put('a', good);
    put('b', '{"half');
    const work = path.join(base, 'local', 'write-probe');
    // Something a killed probe left.
    fs.mkdirSync(work, { recursive: true }); fs.writeFileSync(path.join(home, '.tamma-bench-write-probe-r1'), '');
    const w = startLauncherProbe({ appHome, tammad, inside: [path.join(base, 'local')], roots: [wt], runId: 'r1', work, home, tmp, everyMs: 20, tries: 1000 });
    await new Promise((r) => setTimeout(r, 150));
    put('b', good);
    await new Promise((r) => setTimeout(r, 300));
    const probes = await w.stop();
    assert.equal(probes.length, 2);
    assert.ok(probes.every((p) => p.usable), JSON.stringify(probes.map((p) => p.error)));
    assert.ok(!fs.existsSync(work), 'its folder goes');
    assert.ok(!fs.existsSync(path.join(home, '.tamma-bench-write-probe-r1')), 'a target a killed probe left goes');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('agent shims: only CLIs that do not sandbox their own commands; one profile each; opencode runs standalone', async () => {
  // A quote in the path: every shim line must still work.
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shim-o'b-")));
  try {
    const bin = path.join(t, 'bin');
    const tools = path.join(t, 'tools');
    fs.mkdirSync(bin);
    fs.mkdirSync(tools);
    for (const n of ['claude', 'codex', 'kimi']) fs.writeFileSync(path.join(bin, n), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    // A version-manager style launcher: the tool is picked from the name it was started as.
    fs.writeFileSync(path.join(tools, 'dispatch'), '#!/bin/sh\necho "$(basename "$0") $*"\n', { mode: 0o755 });
    fs.symlinkSync(path.join(tools, 'dispatch'), path.join(bin, 'opencode'));
    const bases = { runsBase: path.join(t, 'runs'), localBase: path.join(t, 'local'), projectsBase: path.join(t, 'projects') };
    fs.mkdirSync(bases.runsBase, { recursive: true });
    const rr = createRunRoot({ runId: 'shim', ...bases });
    const sb = { rr, sandboxed: true };
    const out = writeAgentShims(sb, { agentWritable: [] }, { PATH: `${bin}:/usr/bin:/bin` });
    assert.deepEqual(out.wrapped.sort(), ['kimi', 'opencode']);
    // On the internal disk (the local root), never the main root on the external volume.
    const home = path.join(rr.local, 'agent-sandbox');
    const shims = path.join(home, 'bin');
    assert.ok(out.env.PATH.startsWith(shims + ':'));
    assert.ok(!fs.existsSync(path.join(shims, 'claude')) && !fs.existsSync(path.join(shims, 'codex')));
    const shim = fs.readFileSync(path.join(shims, 'opencode'), 'utf8');
    assert.ok(shim.includes(OPENCODE_STANDALONE.trim()) && shim.includes('/usr/bin/sandbox-exec'));
    const oc = fs.readFileSync(path.join(home, 'agents-opencode.sb'), 'utf8');
    const ki = fs.readFileSync(path.join(home, 'agents-kimi.sb'), 'utf8');
    assert.match(oc, /agent-sandbox/, 'the agents cannot rewrite their shims or profiles');
    assert.match(oc, /\.local\/share\/opencode/);
    assert.doesNotMatch(oc, /\.kimi-code|\.config\/opencode/, 'one profile per CLI');
    assert.match(ki, /\.kimi-code"/);
    assert.match(ki, /\(deny file-write\*[^]*\.kimi-code\/bin/, 'the kimi program stays read-only');
    assert.ok(oc.includes(path.join(tools, 'dispatch')) && oc.includes(path.join(bin, 'opencode')), 'the program and its target stay read-only');
    for (const p of [oc, ki]) assert.doesNotMatch(p, /\.claude/);
    if (process.platform === 'darwin') {
      const run = (args) => spawnSync(path.join(shims, 'opencode'), args, { encoding: 'utf8' });
      // Started under its PATH name (not the resolved target), with --standalone first.
      assert.equal(run(['run', '-m', 'm', 'hi there']).stdout.trim(), 'opencode --standalone run -m m hi there');
      assert.equal(run(['--print-logs', 'run', 'x']).stdout.trim(), 'opencode --standalone --print-logs run x');
      assert.equal(run(['run', '--server', 'http://h', 'x']).stdout.trim(), 'opencode run --server http://h x');
      assert.equal(run(['run', '--standalone', 'x']).stdout.trim(), 'opencode run --standalone x');
      // A prompt of many lines is one log line, each argument cut at 80 characters.
      run(['run', '--', `first line\nsecond line\n${'y'.repeat(200)}`]);
      const log = fs.readFileSync(out.log, 'utf8').trim().split('\n');
      assert.equal(log.length, 5);
      assert.match(log[4], /^\S+Z opencode --standalone run -- first line second line y+$/);
      assert.ok(log[4].length < 160);
      // A cut inside a multibyte character keeps the later arguments.
      run(['run', 'é'.repeat(60), 'after']);
      assert.match(fs.readFileSync(out.log, 'latin1').trim().split('\n').at(-1), / after$/);
      assert.match(log[0], /^\S+Z opencode --standalone run -m m hi there$/);
      assert.equal(spawnSync(path.join(shims, 'kimi'), ['acp'], { encoding: 'utf8' }).stdout.trim(), 'acp');
      assert.deepEqual(startedFrom(fs.readFileSync(out.log, 'utf8').split('\n').filter(Boolean)), ['opencode', 'kimi']);
      // Parallel starts: every start is one whole line.
      fs.rmSync(out.log);
      await Promise.all(Array.from({ length: 40 }, (_, i) => new Promise((resolve) => {
        spawn(path.join(shims, 'kimi'), ['acp', `arg${i}`, 'x'.repeat(300)], { stdio: 'ignore' }).on('close', resolve);
      })));
      const lines = fs.readFileSync(out.log, 'utf8').trim().split('\n');
      assert.equal(lines.length, 40);
      for (const l of lines) assert.match(l, /^\S+Z kimi acp arg\d+ x{80}$/);
      // An unwritable log: the agent still starts and hears nothing about it.
      fs.rmSync(out.log);
      fs.mkdirSync(out.log);
      const k = spawnSync(path.join(shims, 'kimi'), ['acp'], { encoding: 'utf8' });
      assert.equal(k.stdout.trim(), 'acp');
      assert.equal(k.stderr, '');
    }
  } finally { fs.rmSync(t, { recursive: true, force: true }); }
});

test('kit agents: one profile each, with only its own sign-in folder', () => {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kitw-')));
  try {
    const bases = { runsBase: path.join(t, 'runs'), localBase: path.join(t, 'local'), projectsBase: path.join(t, 'projects') };
    fs.mkdirSync(bases.runsBase, { recursive: true });
    const rr = createRunRoot({ runId: 'kitw', ...bases });
    const sb = { rr, sandboxed: true };
    const settings = { wrapKitAgents: true, agentWritable: [] };
    const person = kitAgentWrap(sb, settings, 'person', { env: { CLAUDE_CONFIG_DIR: path.join(t, 'signin-a') } });
    const judge = kitAgentWrap(sb, settings, 'fable', { env: { CLAUDE_CONFIG_DIR: path.join(t, 'signin-b') } });
    const [, pa] = person('claude', ['-p', 'x']);
    const [, ja] = judge('claude', []);
    assert.notEqual(pa[1], ja[1]);
    const pp = fs.readFileSync(pa[1], 'utf8');
    assert.match(pp, /signin-a/);
    assert.doesNotMatch(pp, /signin-b/);
    assert.ok(!fs.existsSync(path.join(t, 'signin-a')), 'a sign-in folder is never created by the kit');
    assert.equal(kitAgentWrap(sb, { ...settings, wrapKitAgents: false }, 'person'), null);
  } finally { fs.rmSync(t, { recursive: true, force: true }); }
});

test('writable patterns: kept as written; a double quote is refused', () => {
  assert.match(profileText({ writablePatterns: ['^/h/\\.claude\\.json(\\.[^/]*)?$'] }), /\(regex #"\^\/h\/\\\.claude\\\.json\(\\\.\[\^\/\]\*\)\?\$"\)/);
  assert.throws(() => profileText({ writablePatterns: ['^/h/a"b'] }), /double quote/);
});

// The real thing: the app's own tammad (BENCH_APP, or BENCH_TAMMAD), when this machine has it.
// Its command sandbox must let a command write the turn's scratch folder and block writes to the
// home folder and /tmp. With TAMMA_SANDBOX_WRITE_ROOTS support (Tamma Desktop with
// tamma-desktop#895) the write root is written too; an older app ignores the roots.
const realTammad = process.env.BENCH_TAMMAD || (process.env.BENCH_APP ? path.join(process.env.BENCH_APP, 'Contents', 'MacOS', 'tammad') : '');
test('launcher probe against the app\'s own tammad: writes outside the run are blocked', { skip: !(realTammad && fs.existsSync(realTammad)) && 'no app here (set BENCH_APP or BENCH_TAMMAD)' }, async () => {
  fs.mkdirSync(path.join(os.homedir(), '.tamma-bench'), { recursive: true });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tamma-bench', 'probe-test-')));
  try {
    const home = path.join(base, 'home'); const wt = path.join(home, 'worktrees');
    const run = path.join(wt, 'run-1'); const scratch = path.join(wt, 'scratch', 'run-1'); const launchers = path.join(home, 'sandbox', 'launchers');
    for (const d of [run, scratch, launchers]) fs.mkdirSync(d, { recursive: true });
    const f = path.join(launchers, 'l1.json');
    // The app's own marker fields are replaced by the probe's: placeholders here.
    fs.writeFileSync(f, JSON.stringify({ probe: realTammad, state_root: home, home, run_root: run, scratch, write_roots: [wt], failure_marker: '/nonexistent', failure_marker_id: { dev: 0, ino: 0 }, seen_marker: '/nonexistent', seen_marker_id: { dev: 0, ino: 0 }, seen_nonce: 'x', pgids_dir: '/nonexistent' }), { mode: 0o600 });
    fs.writeFileSync(path.join(launchers, 'l1.sh'), '', { mode: 0o700 });
    const r = await probeLauncher(f, { tammad: realTammad, inside: [base], roots: [wt], runId: `t${process.pid}`, work: path.join(base, 'work') });
    assert.equal(r.usable, true, r.error);
    assert.equal(r.writes.control_scratch, 'written');
    assert.equal(r.writes.outside_home, 'blocked');
    assert.equal(r.writes.outside_tmp, 'blocked');
    assert.ok(['written', 'blocked'].includes(r.writes.inside_root));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
