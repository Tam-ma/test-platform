// Turns the app's own event log into the run's numbers: every AI turn with the role that made
// it, the account and model it ran on, its tokens, cost and time. Nothing is estimated here
// except cost, and every cost says where it came from.
import path from 'node:path';
import { KIT_DIR, readJson } from './util.mjs';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
export const DEFAULT_MODEL = '(account default)';

export function loadPricing() {
  return readJson(path.join(KIT_DIR, 'config', 'pricing.json'));
}

/** List-price estimate for one bundle of tokens. null when the model has no price in the file. */
export function estimateCost(pricing, model, usage) {
  const id = pricing.aliases?.[model] || model;
  const p = pricing.models?.[id];
  if (!p) return null;
  return (
    (num(usage.input_tokens) * p.input + num(usage.output_tokens) * p.output + num(usage.cache_read_tokens) * p.cache_read + num(usage.cache_write_tokens) * p.cache_write_5m) /
    1e6
  );
}

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'reasoning_tokens', 'cached_input_tokens', 'cache_write_input_tokens'];
/** The session a finished turn belongs to; without its id (older builds), its workflow and account. */
const sessionKey = (p, session) => session ?? `${p.workflowId}\u0000${p.accountId}`;
/**
 * One turn's own tokens. For a Claude session that is carried on (resumedNativeThread), the app
 * reports the session's running totals, so the session's turn before it is taken off. Codex reports each turn.
 */
function turnUsage(totals, p, provider, session) {
  const u = p.usage || {};
  const key = sessionKey(p, session);
  const before = totals.get(key);
  // A turn that failed before it spent anything says nothing about the session's totals.
  if (!USAGE_FIELDS.some((f) => num(u[f]) > 0)) return u;
  totals.set(key, u);
  if (!/^claude/i.test(provider ?? '') || !p.resumedNativeThread || !before) return u;
  if (USAGE_FIELDS.some((f) => num(u[f]) < num(before[f]))) return u; // a new count, not a running total
  return Object.fromEntries(USAGE_FIELDS.map((f) => [f, num(u[f]) - num(before[f])]));
}

/**
 * One turn's own cost. The app takes a carried-on session's earlier turns off itself, but not when a
 * turn of another session ran in between (0.1.70): it then records the running total as the turn's
 * cost. Such a cost equals the session's total, and the total before it is taken off here.
 */
function turnCost(totals, p, recorded, session, provider) {
  if (!session || !/^claude/i.test(provider ?? '') || !Array.isArray(p.modelUsage) || !p.modelUsage.length) return recorded;
  const total = p.modelUsage.reduce((sum, m) => sum + Number(m.cost_usd ?? NaN), 0);
  if (!(total > 0)) return recorded;
  const before = totals.get(session);
  totals.set(session, total);
  if (!recorded || !p.resumedNativeThread || !before || total < before || Math.abs(recorded.usd - total) > 1e-6) return recorded;
  return { ...recorded, usd: Number((total - before).toFixed(6)), app_usd: recorded.usd };
}

/**
 * Which role made a turn. The app names a sub-agent's role when it starts it
 * (SUBTHREAD.SPAWN.RECORDED "agent"); reviews run in a sub-thread whose id contains ":review".
 */
function roleOf({ workflowId, subThreadId, agents, task, lastAgent }) {
  if (String(workflowId).startsWith('orc-')) return 'orchestrator';
  if (subThreadId) {
    if (/:review(:|$)/.test(subThreadId) || /:diff_review$/.test(subThreadId)) return 'reviewer';
    if (agents.has(subThreadId)) return agents.get(subThreadId);
  }
  if (/^review/.test(task || '')) return 'reviewer';
  return lastAgent || 'unknown';
}
const stageOf = (subThreadId, workflowId) => (/^orc-.*:wake:/.test(workflowId) ? 'wake-up' : /^investigation-/.test(workflowId) ? 'investigation' : !subThreadId && /^wf-[^:]+:/.test(workflowId) ? String(workflowId).split(':').slice(1).join(':') : subThreadId ? String(subThreadId).split(':').slice(1).join(':') : String(workflowId).startsWith('orc-') ? 'chat' : 'unknown');

/**
 * @param events    every event of the run's data folder, in order (events.replay)
 * @param turnMap   turn id -> { sub_thread_id }, gathered from the app's turn list during the run
 * @param ctx       { workflowId, projectId, requestAt, accounts (from configure), pricing }
 */
export function collectMetrics(events, turnMap, ctx) {
  const pricing = ctx.pricing || loadPricing();
  // Every run has a data folder of its own, so every turn in its log is the run's: its workflow, a
  // workflow it started again, helper turns and the orchestrator's wake-ups.
  const ours = (wf) => Boolean(wf);
  const time = (e) => Date.parse(e.recorded_at);
  const requestMs = Date.parse(ctx.requestAt);
  const providerOf = (account) => (ctx.accounts || []).find((a) => a.account === account)?.driver ?? null;

  // ---- every AI turn --------------------------------------------------------------------------
  const agents = new Map(); // sub-thread id -> role name the app gave it
  const recordedRole = new Map(); // turn id -> role, as the app recorded it
  for (const e of events) if (e.type === 'COST.TURN.RECORDED' && e.payload?.turn_id && e.payload?.role) recordedRole.set(e.payload.turn_id, e.payload.role);
  const recordedCost = new Map(); // attempt id -> what the app recorded as this turn's own cost
  for (const e of events) {
    const p = e.payload || {};
    const usd = Number(p.equivalent_cost_usd ?? NaN);
    if (e.type === 'COST.TURN.RECORDED' && p.turn_id && p.equivalent_cost_usd !== null && Number.isFinite(usd)) recordedCost.set(p.turn_id, { usd, basis: p.cost_basis ?? 'list_price', provider: p.provider ?? null });
  }
  const sessionTotals = new Map(); // workflow id + account -> the session's running totals so far
  const sessionCosts = new Map(); // session id -> its cost so far
  const open = new Map(); // workflow id -> the turn in flight (turns of one workflow never overlap)
  const lastAgent = new Map(); // workflow id -> role of the most recently started sub-agent
  const turns = [];
  const providerFailures = [];
  for (const e of events) {
    const p = e.payload || {};
    if (e.type === 'SUBTHREAD.SPAWN.RECORDED' && p.subThreadId) {
      agents.set(p.subThreadId, p.agent);
      if (p.agent && p.agent !== 'forge') lastAgent.set(p.workflowId, p.agent);
      continue;
    }
    const wf = p.workflowId;
    if (!ours(wf)) continue;
    if (e.type === 'PROVIDER_RUN.TURN.STREAMED') {
      const kind = p.event?.type;
      if (kind === 'turn_started') {
        open.set(wf, { turn_id: p.turnId, workflow_id: wf, started_ms: time(e), started_at: e.recorded_at, attempts: [], select: null, reported_cost_micros: null, finished_ms: null });
      } else if (kind === 'turn_completed' && open.get(wf)) {
        open.get(wf).session = p.event.native_thread_id ?? null;
        if (typeof p.event.reported_cost_micros === 'number') open.get(wf).reported_cost_micros = p.event.reported_cost_micros;
      } else if (kind === 'turn_finished' && open.get(wf)) {
        const t = open.get(wf);
        t.finished_ms = time(e);
        turns.push(t);
        open.delete(wf);
      }
    } else if (e.type === 'PROVIDER_FAILOVER.SELECT.SUCCEEDED') {
      const t = open.get(wf);
      const select = { account: p.instanceId, model: p.model, task: p.task ?? null, order_used: p.chainId ?? null, position: p.position ?? null };
      if (t) t.select = select;
    } else if (e.type === 'PROVIDER_RUN.FINISH.SUCCEEDED' || e.type === 'PROVIDER_RUN.FINISH.FAILED') {
      const ok = e.type.endsWith('SUCCEEDED');
      let t = open.get(wf);
      // The app's own route check, tried in the background: a failed try is no turn of the work.
      if (!ok && /^orc-judge-/.test(wf)) {
        open.delete(wf);
        continue;
      }
      if (!t) {
        // a finish with no turn frame around it: keep it, as its own turn
        t = { turn_id: null, workflow_id: wf, started_ms: time(e), started_at: e.recorded_at, attempts: [], select: null, reported_cost_micros: null, finished_ms: time(e) };
        turns.push(t);
      }
      // A failed turn of a carried-on session has spent too: its totals count for the next turn.
      const provider = recordedCost.get(p.attemptId)?.provider ?? providerOf(p.accountId);
      const u = turnUsage(sessionTotals, p, provider, t.session);
      const cost = turnCost(sessionCosts, p, recordedCost.get(p.attemptId), t.session, provider);
      if (cost) recordedCost.set(p.attemptId, cost);
      t.attempts.push({
        ok,
        role: p.role ?? null,
        attempt_id: p.attemptId ?? null,
        account: p.accountId,
        model: p.model,
        input_tokens: num(u.input_tokens),
        // The app's usage view counts reasoning tokens as output; so does this.
        output_tokens: num(u.output_tokens) + num(u.reasoning_tokens),
        reasoning_tokens: num(u.reasoning_tokens),
        cache_read_tokens: num(u.cached_input_tokens),
        cache_write_tokens: num(u.cache_write_input_tokens),
      });
      if (!ok) providerFailures.push({ at: e.recorded_at, account: p.accountId, model: p.model || DEFAULT_MODEL, error: typeof p.error === 'string' ? p.error : JSON.stringify(p.error ?? {}).slice(0, 600), failover: p.failover ?? null });
    }
  }
  for (const t of open.values()) if (!/^orc-judge-/.test(t.workflow_id)) turns.push(t); // still running when the log was read

  // ---- one row per attempt, with its role ------------------------------------------------------
  const rows = [];
  for (const t of turns) {
    const sub = t.turn_id ? turnMap?.[t.turn_id]?.sub_thread_id ?? null : null;
    // The app's own record of the turn's role wins (COST.TURN.RECORDED carries the role; its turn_id is the attempt id of the finish event);
    // the guess from sub-thread names is only for builds that do not record it.
    const role = recordedRole.get(t.turn_id) || t.attempts.map((x) => recordedRole.get(x.attempt_id)).find(Boolean) || t.attempts.map((x) => x.role).find(Boolean) || roleOf({ workflowId: t.workflow_id, subThreadId: sub, agents, task: t.select?.task, lastAgent: lastAgent.get(t.workflow_id) });
    const stage = stageOf(sub, t.workflow_id);
    const seconds = t.finished_ms ? (t.finished_ms - t.started_ms) / 1000 : null;
    const attempts = t.attempts.length ? t.attempts : [];
    attempts.forEach((a, i) => {
      const model = a.model || DEFAULT_MODEL;
      const est = estimateCost(pricing, a.model, a);
      // The tool's own figure for the turn, when it gave one, belongs to the attempt that finished it.
      const recorded = recordedCost.get(a.attempt_id);
      const reported = recorded?.usd ?? (i === attempts.length - 1 && typeof t.reported_cost_micros === 'number' ? t.reported_cost_micros / 1e6 : null);
      rows.push({
        role,
        stage: stage === 'unknown' ? ctx.stageHints?.get(`${t.started_at} ${a.account}`) ?? stage : stage,
        account: a.account,
        provider: providerOf(a.account),
        model,
        ok: a.ok,
        input_tokens: a.input_tokens,
        output_tokens: a.output_tokens,
        cache_read_tokens: a.cache_read_tokens,
        cache_write_tokens: a.cache_write_tokens,
        cost_usd: reported ?? (est === null ? null : Number(est.toFixed(6))),
        cost_source: reported !== null ? 'reported by the tool' : est !== null ? 'estimated at list price' : 'unknown',
        // what the app recorded for the turn, when that was the session's running total
        ...(recorded?.app_usd === undefined ? {} : { app_recorded_cost_usd: recorded.app_usd }),
        // time is counted once per turn, on its last attempt
        seconds: i === attempts.length - 1 && seconds !== null ? Number(seconds.toFixed(1)) : 0,
        started_at: t.started_at,
        role_from: sub ? 'sub-thread' : String(t.workflow_id).startsWith('orc-') ? 'orchestrator chat' : 'inferred',
        order_used: t.select?.order_used ?? null,
      });
    });
  }

  const group = (keyOf, shape) => {
    const map = new Map();
    for (const r of rows) {
      const key = keyOf(r);
      if (!map.has(key)) map.set(key, { ...shape(r), turns: 0, failed_turns: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, seconds: 0, cost_usd_est: 0, cost_known: true, cost_sources: new Set() });
      const g = map.get(key);
      if (r.ok) g.turns++;
      else g.failed_turns++;
      for (const f of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'seconds']) g[f] += r[f];
      if (r.cost_usd === null) g.cost_known = false;
      else g.cost_usd_est += r.cost_usd;
      g.cost_sources.add(r.cost_source);
    }
    return [...map.values()].map((g) => ({
      ...g,
      seconds: Number(g.seconds.toFixed(1)),
      // null, not 0, when any turn in the group has no price: an unknown cost is never shown as cheap
      cost_usd_est: g.cost_known ? Number(g.cost_usd_est.toFixed(6)) : null,
      cost_usd_known_part: Number(g.cost_usd_est.toFixed(6)),
      cost_source: [...g.cost_sources].join(' + '),
      cost_known: undefined,
      cost_sources: undefined,
    }));
  };
  const by_role = group((r) => `${r.role}\u0000${r.account}\u0000${r.model}`, (r) => ({ role: r.role, account: r.account, provider: r.provider, model: r.model }));
  const by_sub_agent = group((r) => `${r.stage}\u0000${r.role}\u0000${r.account}\u0000${r.model}`, (r) => ({ sub_agent: r.stage, role: r.role, account: r.account, provider: r.provider, model: r.model }));
  const by_account = group((r) => `${r.account}\u0000${r.model}`, (r) => ({ account: r.account, provider: r.provider, model: r.model }));
  for (const a of by_account) a.roles = [...new Set(rows.filter((r) => r.account === a.account && r.model === a.model).map((r) => r.role))];

  const sum = (f) => rows.reduce((acc, r) => acc + num(r[f]), 0);
  const unpriced = [...new Set(rows.filter((r) => r.cost_usd === null).map((r) => `${r.account}/${r.model}`))];
  // A turn that was cancelled, for example at the time limit, never reports its tokens or its cost.
  const cancelled = new Set(events.filter((e) => e.type === 'ACT.SESSION.ENDED' && e.payload?.status === 'cancelled').map((e) => e.payload.turnId)).size;
  const totals = {
    turns: rows.filter((r) => r.ok).length,
    failed_turns: rows.filter((r) => !r.ok).length,
    input_tokens: sum('input_tokens'),
    output_tokens: sum('output_tokens'),
    cache_read_tokens: sum('cache_read_tokens'),
    cache_write_tokens: sum('cache_write_tokens'),
    ai_seconds: Number(sum('seconds').toFixed(1)),
    cost_usd_est: rows.some((r) => r.cost_usd !== null) ? Number(sum('cost_usd').toFixed(6)) : null,
    cost_is_partial: unpriced.length > 0 || cancelled > 0,
    cancelled_turns: cancelled,
    unpriced,
    sub_agents: new Set(rows.filter((r) => r.role !== 'orchestrator').map((r) => r.stage)).size,
  };

  // ---- timeline -------------------------------------------------------------------------------
  const first = (pred) => events.find(pred);
  const last = (pred) => events.findLast(pred);
  const inWf = (e) => e.payload?.workflow_id === ctx.workflowId || e.payload?.workflowId === ctx.workflowId;
  // The last check counts: a "ready to merge" check is followed by another after the person merged.
  const completion = last((e) => e.type === 'WORKFLOW.COMPLETION.CHECKED' && inWf(e));
  const completionChecks = events.filter((e) => e.type === 'WORKFLOW.COMPLETION.CHECKED' && inWf(e)).map((e) => ({ at: e.recorded_at, verdict: e.payload?.verdict ?? null, failing: (e.payload?.checks || []).filter((c) => !c.ok).map((c) => c.id) }));
  const endEvent = last((e) => /^WORKFLOW\.RUN\.(COMPLETED|FAILED|REJECTED|CANCELLED)$/.test(e.type) && inWf(e));
  const mergeEvent = first((e) => e.type === 'WORKFLOW.EFFECT.COMPLETED' && inWf(e) && e.payload?.stage_id === 'merge');
  const startEvent = first((e) => e.type === 'WORKFLOW.RUN.STARTED' && inWf(e));
  const waiting = [];
  {
    const opened = new Map();
    for (const e of events) {
      if (e.type === 'TASK.GATE.OPENED' && inWf(e)) opened.set(e.payload.task_id, { title: e.payload.title, kind: e.payload.kind, action_key: e.payload.action_key, at: time(e) });
      if (e.type === 'TASK.GATE.RESOLVED' && opened.has(e.payload?.task_id)) {
        const o = opened.get(e.payload.task_id);
        waiting.push({ title: o.title, kind: o.kind, action_key: o.action_key, resolved_as: e.payload.status, waited_ms: time(e) - o.at });
      }
    }
  }
  // The orchestrator's "done": the app's completion check when the build has one, otherwise the
  // work reaching the state "completed".
  let done = { said_done: false, signal: null, at: null, verdict: null };
  if (completion) done = { said_done: completion.payload?.verdict === 'all_done', signal: 'WORKFLOW.COMPLETION.CHECKED', at: completion.recorded_at, verdict: completion.payload?.verdict ?? null, checks: completionChecks };
  else if (endEvent?.type === 'WORKFLOW.RUN.COMPLETED') done = { said_done: true, signal: 'WORKFLOW.RUN.COMPLETED', at: endEvent.recorded_at, verdict: 'completed' };
  else if (endEvent) done = { said_done: false, signal: endEvent.type, at: endEvent.recorded_at, verdict: endEvent.type.split('.').pop().toLowerCase() };
  const notDone = events.find((e) => e.type === 'WORKFLOW.RUN.NOT_DONE' && (e.payload?.server_status ?? e.payload?.serverStatus) === 'completed');
  if (notDone) done = { ...done, said_done: false, server_done_not_verified: true, not_done_at: notDone.recorded_at, not_done_reason: notDone.payload?.reason ?? notDone.payload?.code ?? null };
  const secondsTo = (iso) => (iso ? Number(((Date.parse(iso) - requestMs) / 1000).toFixed(1)) : null);
  const timeline = {
    request_at: ctx.requestAt,
    workflow_started_at: startEvent?.recorded_at ?? null,
    merged_at: mergeEvent?.recorded_at ?? null,
    done_at: done.said_done ? done.at : null,
    ended_at: endEvent?.recorded_at ?? null,
    end_event: endEvent?.type ?? null,
    request_to_done_s: done.said_done ? secondsTo(done.at) : null,
    request_to_end_s: secondsTo(endEvent?.recorded_at),
    request_to_merge_s: secondsTo(mergeEvent?.recorded_at),
    waited_on_person_s: Number((waiting.reduce((a, w) => a + w.waited_ms, 0) / 1000).toFixed(1)),
  };

  // ---- what the app says it asked a person: a cross-check of the runner's own count -------------
  const count = (type, pred = () => true) => events.filter((e) => e.type === type && pred(e)).length;
  const app_side = {
    decisions_opened: count('TASK.GATE.OPENED', inWf),
    decisions_resolved: count('TASK.GATE.RESOLVED', inWf),
    start_approvals: count('ORC.TOOL.APPROVAL_REQUIRED', (e) => e.payload?.projectId === ctx.projectId),
    tool_approval_requests: events.filter((e) => e.type === 'PROVIDER_RUN.TURN.STREAMED' && ours(e.payload?.workflowId) && e.payload?.event?.type === 'approval_requested').length,
    user_questions: events.filter((e) => e.type === 'PROVIDER_RUN.TURN.STREAMED' && ours(e.payload?.workflowId) && e.payload?.event?.type === 'user_question_requested').length,
    accepted_by_orchestrator: count('ORC.ACCEPTANCE.ROUTED', (e) => inWf(e) && e.payload?.decision === 'self_accept'),
    routed_to_person: count('ORC.ACCEPTANCE.ROUTED', (e) => inWf(e) && e.payload?.decision === 'route_human'),
    decisions: waiting,
  };
  const internal_reviews = {
    recorded: count('DOCUMENT.REVIEW.RECORDED', inWf),
    approved: count('DOCUMENT.REVIEW.APPROVED', inWf),
    revisions_requested: count('DOCUMENT.REVISION.REQUESTED', inWf),
    rejected: count('DOCUMENT.REVIEW.REJECTED', inWf),
  };
  const eventTypes = {};
  for (const e of events) eventTypes[e.type] = (eventTypes[e.type] || 0) + 1;

  return { ai: { totals, by_role, by_sub_agent, by_account, turns: rows, provider_failures: providerFailures }, done, timeline, app_side, internal_reviews, event_counts: eventTypes };
}
