// A run that ends not_started always carries a typed failure (runner/lib/not-started.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { notStartedFailure } from './lib/not-started.mjs';

const base = (over = {}) => ({ outcome: 'not_started', failures: [], plan_usage_after: [], ...over });

test('every provider out of usage: provider_quota with each account state', () => {
  const r = base({ plan_usage_after: [
    { account: 'opencode', status: 'exhausted', live_pct: 100, resets_at: Date.parse('2026-12-20T00:00:00Z') },
    { account: 'kimi-code', status: 'ok', live_pct: 40, resets_at: null },
  ] });
  const f = notStartedFailure(r, { events: [{ type: 'ORC.MESSAGE.APPENDED', payload: { author: 'orc', text: 'Your message was saved. Check your provider connection.' } }] });
  assert.equal(f.stage, 'provider_quota');
  assert.match(f.reason, /"opencode" is out of usage/);
  assert.match(f.detail, /Check your provider connection/);
  assert.deepEqual(f.accounts.map((a) => [a.account, a.status, a.used_pct]), [['opencode', 'exhausted', 100], ['kimi-code', 'ok', 40]]);
  assert.equal(f.accounts[0].resets_at, '2026-12-20T00:00:00.000Z');
});

test('the person reports every provider out of usage (no account flagged): still provider_quota', () => {
  const f = notStartedFailure(base(), { person: { finish: { summary: 'Every provider is out of usage; the app said "Check your provider connection".' } } });
  assert.equal(f.stage, 'provider_quota');
});

test('no cause at all: a plain not_started failure with what was said; never an empty list', () => {
  const f = notStartedFailure(base(), { person: { sessions: [{ last_text: 'The window never showed a reply.' }] } });
  assert.equal(f.stage, 'not_started');
  assert.match(f.detail, /never showed a reply/);
});

test('nothing added when a cause is already recorded or the run started', () => {
  assert.equal(notStartedFailure(base({ failures: [{ stage: 'quota', reason: 'x' }] })), null);
  assert.equal(notStartedFailure(base({ failures: [{ stage: 'request', reason: 'never sent' }] })), null);
  assert.equal(notStartedFailure({ outcome: 'completed', failures: [] }), null);
});

test('a reset time that is not a date never throws', () => {
  const f = notStartedFailure(base({ plan_usage_after: [{ account: 'a', status: 'exhausted', resets_at: 'in 3h' }, { account: 'b', status: 'ok', resets_at: 1797647172527 }] }));
  assert.equal(f.accounts[0].resets_at, null);
  assert.match(f.accounts[1].resets_at, /^2026-/);
});
