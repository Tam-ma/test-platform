// The UI driver's use of the sandbox (runner/lib/run-sandbox.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { agentWriteSandbox, OPENCODE_STANDALONE, pointRunnerAtRun, SELF_SANDBOXED, signinPaths, writeAgentShims } from './lib/run-sandbox.mjs';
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
  assert.deepEqual(signinPaths('claude', { CLAUDE_CONFIG_DIR: '/h/.claude-x' }, '/h'), { dirs: ['/h/.claude-x'], patterns: [] });
  const sys = signinPaths('/usr/local/bin/claude', {}, '/h');
  assert.deepEqual(sys.dirs, ['/h/.claude']);
  assert.ok(new RegExp(sys.patterns[0]).test('/h/.claude.json.lock') && !new RegExp(sys.patterns[0]).test('/h/.claudeX'));
  assert.deepEqual(signinPaths('opencode', {}, '/h').dirs, ['/h/.local/share/opencode', '/h/.local/state/opencode', '/h/.config/opencode']);
  assert.deepEqual(signinPaths('kimi', {}, '/h').dirs, ['/h/.kimi-code']);
  assert.deepEqual(signinPaths('mystery', {}, '/h').dirs, []);
});

test('agent_write_sandbox: uncapped when the app ran claude, codex or agy; off when wrap_agents is off', () => {
  const on = { enabled: true, wrapAgents: true };
  assert.equal(agentWriteSandbox(on, ['opencode', 'kimi']), 'run-root');
  assert.equal(agentWriteSandbox(on, ['opencode', 'codex']), 'app-profile-uncapped');
  assert.equal(agentWriteSandbox({ enabled: true, wrapAgents: false }, ['opencode']), 'off');
  for (const c of ['claude', 'codex', 'agy']) assert.ok(SELF_SANDBOXED.has(c));
});

test('agent shims: only CLIs that do not sandbox their own commands; opencode runs standalone', () => {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shim-')));
  try {
    const bin = path.join(t, 'bin');
    fs.mkdirSync(bin);
    for (const n of ['claude', 'codex', 'opencode', 'kimi']) fs.writeFileSync(path.join(bin, n), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    const bases = { runsBase: path.join(t, 'runs'), localBase: path.join(t, 'local'), projectsBase: path.join(t, 'projects') };
    fs.mkdirSync(bases.runsBase, { recursive: true });
    const rr = createRunRoot({ runId: 'shim', ...bases });
    const sb = { rr, sandboxed: true };
    const out = writeAgentShims(sb, { agentWritable: [] }, { PATH: `${bin}:/usr/bin:/bin` });
    assert.deepEqual(out.wrapped.sort(), ['kimi', 'opencode']);
    // On the internal disk (the local root), never the main root on the external volume.
    const shims = path.join(rr.local, 'agent-sandbox', 'bin');
    assert.ok(out.env.PATH.startsWith(shims + ':'));
    assert.ok(!fs.existsSync(path.join(shims, 'claude')) && !fs.existsSync(path.join(shims, 'codex')));
    const shim = fs.readFileSync(path.join(shims, 'opencode'), 'utf8');
    assert.ok(shim.includes(OPENCODE_STANDALONE.trim()) && shim.includes('/usr/bin/sandbox-exec'));
    const profile = fs.readFileSync(path.join(rr.local, 'agent-sandbox', 'agents.sb'), 'utf8');
    assert.match(profile, /agent-sandbox/, 'the agents cannot rewrite their shims or profile');
    assert.match(profile, /\.local\/share\/opencode/);
    assert.match(profile, /\.kimi-code/);
    assert.doesNotMatch(profile, /\.claude/);
    if (process.platform === 'darwin') {
      const r = spawnSync(path.join(shims, 'opencode'), ['run', '-m', 'm', 'hi'], { encoding: 'utf8' });
      assert.equal(r.stdout.trim(), 'run --standalone -m m hi');
      assert.match(fs.readFileSync(out.log, 'utf8'), /opencode run/);
    }
  } finally { fs.rmSync(t, { recursive: true, force: true }); }
});
