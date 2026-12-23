// AI turns, tokens and cost of a run (runner/lib/metrics.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectMetrics } from './lib/metrics.mjs';

const pricing = { models: { m: { input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5 } } };
let n = 0;
const turn = (workflowId, { usage, cost = null, resumed = false, provider = 'claude', role = 'orchestrator', ok = true }) => {
  const id = `a${++n}`;
  const e = (type, payload) => ({ type, recorded_at: new Date(Date.UTC(2026, 11, 23) + n * 1000).toISOString(), payload });
  return [
    e('PROVIDER_RUN.TURN.STREAMED', { workflowId, turnId: `t${n}`, event: { type: 'turn_started' } }),
    e(`PROVIDER_RUN.FINISH.${ok ? 'SUCCEEDED' : 'FAILED'}`, { workflowId, accountId: 'acct', attemptId: id, model: 'm', role, resumedNativeThread: resumed, usage }),
    ...(cost === null ? [] : [e('COST.TURN.RECORDED', { turn_id: id, role, provider, equivalent_cost_usd: String(cost), cost_basis: 'list_price' })]),
    e('PROVIDER_RUN.TURN.STREAMED', { workflowId, turnId: `t${n}`, event: { type: 'turn_finished' } }),
  ];
};
const use = (input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens) => ({ input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_tokens: 0 });
const metrics = (events) => collectMetrics(events, {}, { workflowId: 'wf-1', projectId: 'default', requestAt: '2026-12-23T00:00:00Z', accounts: [], pricing }).ai;

test("a carried-on Claude session's running totals are split into turns; the app's own cost is used", () => {
  const ai = metrics([
    ...turn('orc-default', { usage: use(2, 0, 250, 30), cost: 2.02 }),
    ...turn('orc-default', { usage: use(6, 250, 480, 49), cost: 1.89, resumed: true }),
    ...turn('orc-default', { usage: use(10, 730, 700, 80), cost: 1.85, resumed: true }),
  ]);
  assert.deepEqual(ai.turns.map((t) => [t.input_tokens, t.cache_read_tokens, t.cache_write_tokens, t.output_tokens]), [[2, 0, 250, 30], [4, 250, 230, 19], [4, 480, 220, 31]]);
  assert.equal(ai.totals.cost_usd_est, 5.76);
  assert.ok(ai.turns.every((t) => t.cost_source === 'reported by the tool'));
});

test('Codex reports each turn: nothing is taken off; no recorded cost means the list-price estimate', () => {
  const ai = metrics([...turn('orc-default', { usage: use(100, 10, 0, 5), cost: 1, provider: 'codex' }), ...turn('orc-default', { usage: use(200, 20, 0, 9), cost: 1, provider: 'codex', resumed: true })]);
  assert.equal(ai.totals.input_tokens, 300);
  const est = metrics(turn('wf-1', { usage: use(1e6, 0, 0, 0), role: 'developer' }));
  assert.equal(est.totals.cost_usd_est, 4);
  assert.equal(est.turns[0].cost_source, 'estimated at list price');
});

test('wake-ups, helper turns and a workflow started again count; failed background route checks do not', () => {
  const ai = metrics([
    ...turn('orc-default:wake:w1', { usage: use(1, 0, 0, 1), cost: 1 }),
    ...turn('wf-1:premerge-ask:review', { usage: use(1, 0, 0, 1), cost: 1 }),
    ...turn('investigation-wf-1', { usage: use(1, 0, 0, 1), cost: 1, role: 'architect' }),
    ...turn('wf-0', { usage: use(1, 0, 0, 1), cost: 1, role: 'developer' }),
    ...turn('orc-judge-9', { ok: false }),
    ...turn('wf-1:visual_verify:flow:1:1', { ok: false }),
  ]);
  assert.equal(ai.totals.turns, 4);
  assert.equal(ai.totals.cost_usd_est, 4);
  assert.deepEqual(ai.turns.map((t) => t.stage), ['wake-up', 'premerge-ask:review', 'investigation', 'unknown', 'visual_verify:flow:1:1']);
  assert.equal(ai.turns.at(-1).role, 'orchestrator');
  assert.equal(ai.totals.failed_turns, 1);
});
