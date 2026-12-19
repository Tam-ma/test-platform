// The one-turn login probe for the person agent and the judges (runner/lib/login-probe.mjs).
// No real CLI is started: a fake runner returns what each CLI prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { probeCommand, probeLogin, probeLogins, readProbe } from './lib/login-probe.mjs';

const ok = (stdout, status = 0) => ({ status, stdout, stderr: '', error: null });

test('claude: a reply passes; is_error, a non-zero exit or no reply fail with the CLI error', () => {
  assert.deepEqual(readProbe('claude', ok(JSON.stringify({ type: 'result', is_error: false, result: 'OK' }))), { ok: true, error: null });
  const due = readProbe('claude', ok(JSON.stringify({ type: 'result', is_error: true, result: 'Your organization has a past due balance. Please update your payment method.' }), 1));
  assert.equal(due.ok, false);
  assert.match(due.error, /past due/);
  assert.match(readProbe('claude', { status: 1, stdout: '', stderr: 'Invalid API key · Please run /login', error: null }).error, /Please run \/login/);
  assert.equal(readProbe('claude', ok(JSON.stringify({ result: 'I cannot help' }))).ok, false);
  assert.match(readProbe('claude', { status: null, stdout: '', stderr: '', error: 'spawnSync claude ETIMEDOUT' }).error, /time limit/);
});

test('agy and codex: quota and auth errors are reported', () => {
  const agy = readProbe('agy', ok(JSON.stringify({ is_error: true, result: 'Individual quota reached. Resets in 20h49m.' }), 1));
  assert.equal(agy.ok, false);
  assert.match(agy.error, /quota reached/);
  const codexOk = [JSON.stringify({ type: 'thread.started' }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } })].join('\n');
  assert.equal(readProbe('codex', ok(codexOk)).ok, true);
  const codexBad = [JSON.stringify({ type: 'error', message: "You've hit your usage limit." })].join('\n');
  assert.match(readProbe('codex', ok(codexBad, 1)).error, /usage limit/);
});

test('errors are masked: no home paths or e-mail addresses', () => {
  const r = readProbe('claude', { status: 1, stdout: '', stderr: 'not logged in at /Users/someone/.claude-x for someone@example.com', error: null });
  assert.doesNotMatch(r.error, /\/Users\/someone|someone@example\.com/);
});

test('probe command: one turn, no tools, no MCP, no saved session', () => {
  const c = probeCommand({ cli: 'claude', model: 'm' });
  for (const a of ['--max-turns', '--strict-mcp-config', '--no-session-persistence', '--tools']) assert.ok(c.args.includes(a), a);
  assert.equal(probeCommand({ cli: 'agy', model: 'm' }).kind, 'agy');
  assert.equal(probeCommand({ cli: 'codex', bin: '/x/codex', model: 'm' }).kind, 'codex');
});

test('probeLogins: problems name the role and the error; successes are cached, failures are not', () => {
  let calls = 0;
  const runner = (cmd) => {
    calls++;
    return cmd === 'agy' ? ok(JSON.stringify({ is_error: true, result: 'Individual quota reached.' }), 1) : ok(JSON.stringify({ result: 'OK' }));
  };
  const who = { person: { cli: 'claude', model: 'sonnet', env: { CLAUDE_CONFIG_DIR: '/Users/someone/.claude-x' } }, judges: [{ name: 'fable', cli: 'claude', model: 'fable' }, { name: 'neon', cli: 'agy', model: 'neon' }] };
  const r = probeLogins(who, { runner, useCache: true });
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /judge "neon".*Individual quota reached/);
  assert.equal(r.probes.find((p) => p.role === 'person agent').account, '~/.claude-x');
  const before = calls;
  probeLogins(who, { runner, useCache: true });
  assert.equal(calls - before, 1, 'only the failed login is probed again');
  // The probe runs with a clean environment: no BENCH secrets.
  let seenEnv = null;
  probeLogin({ cli: 'claude', model: 'x' }, { runner: (c, a, o) => { seenEnv = o.env; return ok(JSON.stringify({ result: 'OK' })); }, useCache: false });
  assert.equal(seenEnv.BENCH_API_KEY, undefined);
  assert.equal(seenEnv.TAMMA_HOME, undefined);
});
