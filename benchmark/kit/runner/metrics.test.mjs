// AI turns, tokens and cost of a run (runner/lib/metrics.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectMetrics } from './lib/metrics.mjs';

const pricing = { models: { m: { input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5 } } };
let n = 0;
const turn = (workflowId, { usage, cost = null, session = null, total = null, resumed = false, provider = 'claude', role = 'orchestrator', ok = true }) => {
  const id = `a${++n}`;
  const e = (type, payload) => ({ type, recorded_at: new Date(Date.UTC(2026, 11, 23) + n * 1000).toISOString(), payload });
  return [
    e('PROVIDER_RUN.TURN.STREAMED', { workflowId, turnId: `t${n}`, event: { type: 'turn_started' } }),
    ...(session ? [e('PROVIDER_RUN.TURN.STREAMED', { workflowId, turnId: `t${n}`, event: { type: 'turn_completed', native_thread_id: session } })] : []),
    e(`PROVIDER_RUN.FINISH.${ok ? 'SUCCEEDED' : 'FAILED'}`, { workflowId, accountId: 'acct', attemptId: id, model: 'm', role, resumedNativeThread: resumed, usage, ...(total === null ? {} : { modelUsage: [{ model: 'm', cost_usd: String(total) }] }) }),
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

test('a cancelled turn reports no tokens: the cost says it is only a part', () => {
  const done = turn('orc-default', { usage: use(2, 0, 250, 30), cost: 2 });
  const ended = (status) => ({ type: 'ACT.SESSION.ENDED', recorded_at: '2026-12-23T00:10:00Z', payload: { turnId: 'cut', status } });
  const flags = (events) => { const t = metrics(events).totals; return [t.cost_is_partial, t.cancelled_turns]; };
  assert.deepEqual(flags([...done, ended('completed')]), [false, 0]);
  assert.deepEqual(flags([...done, ended('cancelled'), ended('cancelled')]), [true, 1]);
});

test("another session's turn in between: the session's own last total is taken off, for tokens and for a cost the app recorded as the running total", () => {
  // The 0.1.70 run of 23 Dec, 16:30 to 16:33: developer, architect, developer, architect, developer.
  const ai = metrics([
    ...turn('wf-1', { role: 'developer', session: 'dev', usage: use(128, 6032577, 183197, 36325), cost: 3.399103, total: 3.399103 }),
    ...turn('wf-1', { role: 'architect', session: 'arc1', usage: use(18, 385766, 41396, 5091), cost: 0.510213, total: 0.510213 }),
    ...turn('wf-1', { role: 'developer', session: 'dev', resumed: true, usage: use(146, 7786812, 209944, 40410), cost: 4.045698, total: 4.045698 }),
    ...turn('wf-1', { role: 'architect', session: 'arc2', usage: use(12, 401102, 30000, 3834), cost: 0.410244, total: 0.410244 }),
    ...turn('wf-1', { role: 'developer', session: 'dev', resumed: true, usage: use(152, 8255251, 227278, 41464), cost: 0.253464, total: 4.299162 }),
  ]);
  assert.deepEqual(ai.turns.map((t) => t.cost_usd), [3.399103, 0.510213, 0.646595, 0.410244, 0.253464]);
  assert.deepEqual(ai.turns.map((t) => t.output_tokens), [36325, 5091, 4085, 3834, 1054]);
  assert.deepEqual(ai.turns.map((t) => t.app_recorded_cost_usd), [undefined, undefined, 4.045698, undefined, undefined]);
});

test('a failed turn in a session counts for the next one; Codex costs are never split', () => {
  const s = (o) => turn('wf-1', { role: 'developer', session: 'dev', ...o });
  const ai = metrics([
    ...s({ usage: use(3, 0, 0, 30), cost: 3, total: 3 }),
    ...s({ usage: undefined, ok: false, resumed: true }),
    ...s({ usage: use(4, 0, 0, 40), cost: 4, total: 4, ok: false, resumed: true }),
    ...s({ usage: use(5, 0, 0, 50), cost: 5, total: 5, resumed: true }),
  ]);
  assert.equal(ai.totals.cost_usd_known_part ?? ai.totals.cost_usd_est, 5);
  assert.equal(ai.totals.output_tokens, 50);
  const codex = metrics([1, 1.5].flatMap((cost, i) => turn('wf-1', { provider: 'codex', session: 'c', usage: use(1, 0, 0, 1), cost, total: cost, resumed: i > 0 })));
  assert.equal(codex.totals.cost_usd_est, 2.5);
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
