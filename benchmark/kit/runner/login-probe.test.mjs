// The one-turn login probe for the person agent and the judges (runner/lib/login-probe.mjs).
// No real CLI is started: a fake runner returns what each CLI prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { probeAccount, probeCommand, probeLogin, probeLogins, readProbe, resetFrom } from './lib/login-probe.mjs';

const ok = (stdout, status = 0) => ({ status, stdout, stderr: '', error: null });

test('claude: a reply passes; is_error, a non-zero exit or no reply fail with the CLI error', () => {
  assert.deepEqual(readProbe('claude', ok(JSON.stringify({ type: 'result', is_error: false, result: 'OK' }))), { ok: true, error: null });
  const due = readProbe('claude', ok(JSON.stringify({ type: 'result', is_error: true, result: 'Your organization has a past due balance. Please update your payment method.' }), 1));
  assert.equal(due.ok, false);
  assert.match(due.error, /past due/);
  assert.match(readProbe('claude', { status: 1, stdout: '', stderr: 'Invalid API key · Please run /login', error: null }).error, /Please run \/login/);
  // Any answer is a working login, whatever the wording.
  assert.equal(readProbe('claude', ok(JSON.stringify({ result: 'Okay.' }))).ok, true);
  assert.equal(readProbe('claude', ok(JSON.stringify({ result: '' }))).ok, false);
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

test('opencode: a weekly limit is a refusal with its reset time; links are dropped', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  const err = { type: 'error', error: { type: 'provider.go-limit', message: 'OpenCode Go weekly usage limit reached. Switch to a free model.', status: 429, response: { body: '{"error":{"message":"usage limit reached (weekly, resets in 1d 21h). See https://example.test/console/wrk_123"}}' }, retryAfterMs: 3_600_000 } };
  const out = [JSON.stringify({ type: 'step_start' }), JSON.stringify(err)].join('\n');
  const r = readProbe('opencode', { status: 1, stdout: out, stderr: '', error: null }, { now });
  assert.equal(r.ok, false);
  assert.match(r.error, /provider\.go-limit: OpenCode Go weekly usage limit reached/);
  assert.equal(r.resets_at, '2026-12-18T01:00:00.000Z', 'retryAfterMs wins');
  assert.doesNotMatch(JSON.stringify(r), /wrk_123|https?:/);
  const okOut = [JSON.stringify({ type: 'step_start' }), JSON.stringify({ type: 'text', part: { type: 'text', text: 'OK' } })].join('\n');
  assert.equal(readProbe('opencode', { status: 0, stdout: okOut, stderr: '', error: null }).ok, true);
  const c = probeCommand({ cli: 'opencode', model: 'opencode-go/glm-5.3' });
  assert.deepEqual(c.args.slice(0, 6), ['run', '--standalone', '-m', 'opencode-go/glm-5.3', '--format', 'json']);
  assert.ok(c.args.includes('--archived'));
});

test('resetFrom: reads "resets in" durations and ISO times', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  assert.equal(resetFrom('Individual quota reached. Resets in ~20h49m.', { now }), '2026-12-18T20:49:00.000Z');
  assert.equal(resetFrom('limit (weekly, resets in 1d 21h)', { now }), '2026-12-19T21:00:00.000Z');
  assert.equal(resetFrom('resets at 2026-12-20T05:00:00Z', { now }), '2026-12-20T05:00:00.000Z');
  assert.equal(resetFrom("You've hit your usage limit. Visit <link> to purchase more credits or try again at Dec 21st, 2026 6:23 PM.", { now }), new Date(2026, 11, 21, 18, 23).toISOString());
  assert.equal(resetFrom('try again at Jan 2nd, 2027 12:05 AM', { now }), new Date(2027, 0, 2, 0, 5).toISOString());
  assert.equal(resetFrom('no idea', { now }), null);
});

test('resetFrom: reads "resets <time> (<zone>)" as the next time that wall clock comes round in the zone', () => {
  // The exact message the claude CLI gave on 2026-12-19 at about 23:05Z (18:05 in New York, EST = UTC-5).
  const seen = "You've hit your weekly limit · resets 12am (America/New_York)";
  assert.equal(resetFrom(seen, { now: Date.parse('2026-12-19T23:05:00Z') }), '2026-12-20T05:00:00.000Z');
  // With minutes, and the time already past today in that zone: tomorrow.
  assert.equal(resetFrom('resets 3:30pm (Europe/London)', { now: Date.parse('2026-12-19T15:30:00Z') }), '2026-12-20T15:30:00.000Z');
  assert.equal(resetFrom('resets 3:30pm (Europe/London)', { now: Date.parse('2026-12-19T15:29:00Z') }), '2026-12-19T15:30:00.000Z');
  // The zone's date, not UTC's: 01:00Z on Dec 20 is still Dec 19 in New York, so 11pm is that evening.
  assert.equal(resetFrom('resets 11pm (America/New_York)', { now: Date.parse('2026-12-20T01:00:00Z') }), '2026-12-20T04:00:00.000Z');
  // 12pm is noon; zones east of UTC; summer time (EDT = UTC-4).
  assert.equal(resetFrom('resets 12pm (Asia/Tokyo)', { now: Date.parse('2026-12-19T00:00:00Z') }), '2026-12-19T03:00:00.000Z');
  assert.equal(resetFrom('resets 12am (America/New_York)', { now: Date.parse('2026-07-01T12:00:00Z') }), '2026-07-02T04:00:00.000Z');
  // Across the autumn change in New York (Nov 1, 2026): midnight after it is EST.
  assert.equal(resetFrom('resets 9am (America/New_York)', { now: Date.parse('2026-10-31T20:00:00Z') }), '2026-11-01T14:00:00.000Z');
  // DST edges in New York: 1:30am happens twice on Nov 1, 2026 (first one, EDT); 2:30am never happens on Mar 14, 2027 (3:30am EDT).
  assert.equal(resetFrom('resets 1:30am (America/New_York)', { now: Date.parse('2026-11-01T04:00:00Z') }), '2026-11-01T05:30:00.000Z');
  assert.equal(resetFrom('resets 2:30am (America/New_York)', { now: Date.parse('2027-03-14T05:00:00Z') }), '2027-03-14T07:30:00.000Z');
  // An unknown zone is not a reset time.
  assert.equal(resetFrom('resets 12am (Nowhere/Atlantis)', { now: Date.parse('2026-12-19T00:00:00Z') }), null);
});

test('readProbe: records the wall-clock reset time the claude CLI gives', () => {
  const r = readProbe('claude', { status: 1, stdout: JSON.stringify({ type: 'result', is_error: true, result: "You've hit your weekly limit · resets 12am (America/New_York)" }), stderr: '', error: null }, { now: Date.parse('2026-12-19T23:05:00Z') });
  assert.equal(r.ok, false);
  assert.equal(r.resets_at, '2026-12-20T05:00:00.000Z');
});

test('probeAccount: probes the orchestrator account through the CLI the app drives, with its own sign-in folder', () => {
  let seen = null;
  const runner = (cmd, args, o) => { seen = { cmd, args, env: o.env }; return { status: 1, stdout: JSON.stringify({ type: 'error', error: { type: 'provider.go-limit', message: 'weekly usage limit reached', retryAfterMs: 60_000 } }), stderr: '', error: null }; };
  const r = probeAccount({ account: 'opencode', driver: 'opencode', model: 'opencode-go/kimi-k3.1-pro' }, { runner, useCache: false });
  assert.equal(seen.cmd, 'opencode');
  assert.equal(r.ok, false);
  assert.match(r.problem, /^account probe: the app's orchestrator account "opencode" .*weekly usage limit reached \(resets 20/);
  assert.ok(r.probe.resets_at);
  probeAccount({ account: 'claude-2', driver: 'claudeAgent', model: 'sonnet', home: '/x/.claude-p' }, { runner: (cmd, a, o) => { seen = { cmd, env: o.env }; return ok(JSON.stringify({ result: 'OK' })); }, useCache: false });
  assert.equal(seen.cmd, 'claude');
  assert.equal(seen.env.CLAUDE_CONFIG_DIR, '/x/.claude-p');
  const none = probeAccount({ account: 'x', driver: 'mystery', model: 'm' }, { runner: () => { throw new Error('not called'); } });
  assert.equal(none.ok, true);
  assert.equal(none.probe.ok, null);
});

test('probe reading: passing notices, missing CLIs and error objects', () => {
  // Codex reconnect notices are "error" events; the turn still answered.
  const codex = [JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } })].join('\n');
  assert.equal(readProbe('codex', ok(codex)).ok, true);
  assert.equal(readProbe('codex', ok([JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit' } })].join('\n'), 1)).ok, false);
  // A CLI that is not installed is "not probed", never a refusal that stops the batch.
  const missing = readProbe('kimi', { status: null, stdout: '', stderr: '', error: 'spawnSync kimi ENOENT' });
  assert.equal(missing.ok, null);
  const r = probeAccount({ account: 'k', driver: 'acpRegistry:kimi-code', model: '' }, { runner: () => ({ status: null, stdout: '', stderr: '', error: 'spawnSync kimi ENOENT' }), useCache: false });
  assert.equal(r.ok, true);
  assert.equal(r.problem, null);
  // Only type, message and status of an error object are kept.
  const odd = readProbe('kimi', ok(JSON.stringify({ error: { name: 'APIError', data: { message: 'denied', headers: { 'x-org-id': 'org_secret', 'set-cookie': 'sid=abc' } }, status: 403 } }), 1));
  assert.match(odd.error, /APIError: denied: 403/);
  assert.doesNotMatch(odd.error, /org_secret|sid=abc/);
});
