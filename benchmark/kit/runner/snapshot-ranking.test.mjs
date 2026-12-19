// runner/snapshot-ranking.mjs writes a tracked (public) file: it must refuse personal names and paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.join(import.meta.dirname, 'snapshot-ranking.mjs');
const state = {
  registry: { instances: {
    a: { instance_id: 'claude', driver: 'claudeAgent', state: 'active', account_home: 'system', models: ['opus'] },
    b: { instance_id: 'claude-Someone', driver: 'claudeAgent', state: 'active', account_home: { custom: '/x/home/.claude-someone' }, models: ['opus'] },
    c: { instance_id: 'zed-Person', driver: 'x', state: 'removed' },
  } },
  chains: { chains: { c1: { id: 'desktop-chat', scope: { role: 'chat' }, entries: [{ instance_id: 'claude-Someone', model: 'opus' }, { instance_id: 'claude', model: 'opus' }] } } },
};
function snap(env, extra = []) {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-'));
  fs.mkdirSync(path.join(t, 'app', 'providers'), { recursive: true });
  fs.writeFileSync(path.join(t, 'app', 'providers', 'state.json'), JSON.stringify(state));
  const out = path.join(t, 'r.json');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^BENCH_/.test(k)));
  const r = spawnSync(process.execPath, [SCRIPT, '--from', path.join(t, 'app'), '--out', out, ...extra], { env: { ...clean, ...env }, encoding: 'utf8' });
  const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null;
  fs.rmSync(t, { recursive: true, force: true });
  return { status: r.status, stderr: r.stderr, text };
}

test('refuses a sign-in folder no variable names, and a personal account name', () => {
  const r = snap({});
  assert.equal(r.status, 2);
  assert.equal(r.text, null);
  assert.match(r.stderr, /not named by an exported BENCH_<TOOL>_HOME_<n>/);
  assert.match(r.stderr, /not a neutral label/);
});

test('refuses a folder two variables name (the ranking id would depend on which one)', () => {
  const r = snap({ BENCH_CLAUDE_HOME_2: '/x/home/.claude-someone', BENCH_CLAUDE_HOME_9: '/x/home/.claude-someone' }, ['--rename', 'claude-Someone=claude-2']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /BENCH_CLAUDE_HOME_2 and BENCH_CLAUDE_HOME_9/);
});

test('writes neutral labels and variables only; the kit agents\' variable is not an account folder', () => {
  const r = snap({ BENCH_CLAUDE_HOME_2: '/x/home/.claude-someone', BENCH_KIT_CLAUDE_HOME: '/x/home/.claude-someone' }, ['--rename', 'claude-Someone=claude-2']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.text, /Someone|someone|Person|\/x\/home/);
  const j = JSON.parse(r.text);
  assert.deepEqual(j.accounts.map((a) => [a.account, a.account_home]), [['claude', 'system'], ['claude-2', { custom: '${BENCH_CLAUDE_HOME_2}' }]]);
  assert.deepEqual(j.chains[0].entries.map((e) => e.instance_id), ['claude-2', 'claude']);
  assert.deepEqual(j.not_copied.map((x) => x.account), ['not-copied-1']);
});
