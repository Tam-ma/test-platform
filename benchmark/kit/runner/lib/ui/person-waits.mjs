// How long a UI run waited on the person, and where the rest of its time went, from the app's own
// events (events.json) and its turn transcripts (<TAMMA_HOME>/turns/<project>/<turnId>.jsonl).
import fs from 'node:fs';
import path from 'node:path';

const toMs = (t) => (typeof t === 'number' ? t : Date.parse(t));
const secs = (m) => Number((m / 1000).toFixed(1));

/**
 * The app's turn transcripts, read on demand: get(turnId) gives the turn's rows ({ at_ms, event }),
 * or null when it has none; ids() lists every turn that has one.
 */
export function turnTranscripts(dir) {
  const cache = new Map();
  const ok = Boolean(dir) && fs.existsSync(dir);
  return {
    ids() {
      return ok ? fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((n) => n.slice(0, -'.jsonl'.length)).sort() : [];
    },
    get(turnId) {
      if (!ok || !turnId || /[/\\]/.test(String(turnId))) return null;
      if (cache.has(turnId)) return cache.get(turnId);
      const f = path.join(dir, `${turnId}.jsonl`);
      let rows = null;
      if (fs.existsSync(f)) {
        rows = fs
          .readFileSync(f, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter((r) => r && r.event && Number.isFinite(r.at_ms));
      }
      cache.set(turnId, rows);
      return rows;
    },
  };
}

/**
 * The transcripts, with the turns that have none filled in from the app's events. The app writes a
 * transcript only when its turn ends, so the turn a time limit cut, often the longest, has none. Such
 * a turn lasts until its end event, or else until `until`, when the kit stopped waiting (the app is
 * reopened later and writes more events), or the last event if that came first.
 */
export function turnsWithEvents(turns, events, until = null) {
  const known = new Set(turns?.ids?.() ?? []);
  const extra = new Map();
  const add = (id, e, event) => { if (!extra.has(id)) extra.set(id, []); extra.get(id).push({ at_ms: toMs(e.recorded_at), event }); };
  let last = null;
  for (const e of events ?? []) {
    const p = e.payload || {};
    const at = toMs(e.recorded_at);
    if (Number.isFinite(at) && (last == null || at > last)) last = at;
    const id = p.turnId;
    if (!id || known.has(id) || !Number.isFinite(at)) continue;
    if (e.type === 'PROVIDER_RUN.TURN.STREAMED' && /^turn_(started|failed|finished)$/.test(p.event?.type)) add(id, e, p.event);
    else if (!extra.has(id)) continue; // only turns whose start is known
    else if (e.type === 'ACT.TOOL.STARTED') add(id, e, { type: 'tool_call_started', call_id: p.toolCallId, name: p.kind, input: { command: p.command } });
    else if (e.type === 'ACT.TOOL.COMPLETED') add(id, e, { type: 'tool_call_completed', call_id: p.toolCallId, is_error: p.status !== 'ok' });
  }
  for (const rows of extra.values()) {
    if (!rows.some((r) => r.event.type === 'turn_finished' || r.event.type === 'turn_failed')) rows.push({ at_ms: Math.max(rows.at(-1).at_ms, Math.min(last, until ? toMs(until) : last)), event: { type: 'still_running' } });
  }
  return { ids: () => [...known, ...extra.keys()], get: (id) => extra.get(id) ?? turns?.get?.(id) ?? null };
}

/** The transcript's question and answer for a user_question_requested request: { questions, asked_ms, answered_ms, answered }. */
export function questionFromTranscript(rows, requestId) {
  if (!Array.isArray(rows) || !requestId) return null;
  const asked = rows.find((r) => r.event.type === 'user_question_requested' && String(r.event.request_id) === String(requestId));
  if (!asked) return null;
  const approval = rows.find((r) => r.event.type === 'approval_requested' && String(r.event.request_id) === String(requestId));
  const callId = approval?.event.tool_use_id ?? null;
  const done = callId ? rows.find((r) => r.event.type === 'tool_call_completed' && r.event.call_id === callId) : null;
  const questions = Array.isArray(asked.event.questions) ? asked.event.questions.map((q) => String(q?.question ?? q?.prompt ?? q ?? '').trim()).filter(Boolean) : [];
  // The tool's own result says when the person never answered in it (the question closed).
  const unanswered = done ? done.event.is_error === true || /did not answer/i.test(String(done.event.output ?? '')) : null;
  return { questions, asked_ms: asked.at_ms, answered_ms: done && !unanswered ? done.at_ms : null, closed_ms: done ? done.at_ms : null, answered: done ? !unanswered : null };
}

/**
 * The person's waits inside the app's requirements and dev runs. A wait opens with
 * REQUIREMENTS|DEVRUN.RUN.WAITING and closes with RUN.ANSWERED for the same run and wait id. A
 * WAITING with `heldFor` is first the Orchestrator's to answer: the person waits only from the next
 * WAITING of that wait without `heldFor`. A wait the Orchestrator (or anyone but the person) answered
 * is not the person's and is left out.
 */
export function runWaits(events, { projectId = null } = {}) {
  const open = new Map();
  const out = [];
  for (const e of events) {
    const m = /^(REQUIREMENTS|DEVRUN)\.RUN\.(WAITING|ANSWERED|COMPLETED|FAILED|CANCELLED)$/.exec(e.type || '');
    if (!m) continue;
    const p = e.payload || {};
    if (projectId && p.projectId && p.projectId !== projectId) continue;
    const family = m[1] === 'REQUIREMENTS' ? 'requirements' : 'devrun';
    const runKey = `${family}:${p.runId ?? ''}:`;
    const key = `${runKey}${p.waitId ?? ''}`;
    if (m[2] === 'WAITING') {
      if (p.automated === true) continue;
      const w = open.get(key) ?? { family, run_id: p.runId ?? null, wait_id: p.waitId ?? null, opened_at: e.recorded_at, person_from: null };
      Object.assign(w, {
        stage: p.stage ?? w.stage ?? null,
        kind: p.kind ?? w.kind ?? null,
        action_key: p.actionKey ?? w.action_key ?? null,
        questions: Number.isFinite(Number(p.questions)) && Number(p.questions) > 0 ? Number(p.questions) : (w.questions ?? null),
        round: p.round ?? w.round ?? null,
        reason: p.reasonCode ?? w.reason ?? null,
      });
      if (!p.heldFor && !w.person_from) w.person_from = e.recorded_at;
      open.set(key, w);
    } else if (m[2] === 'ANSWERED') {
      const w = open.get(key);
      open.delete(key);
      if (!w || p.answeredBy !== 'person') continue;
      out.push({ ...w, person_from: w.person_from ?? w.opened_at, answered_at: e.recorded_at, choice: p.choice ?? null, answers: Number.isFinite(Number(p.answers)) ? Number(p.answers) : null });
    } else {
      for (const k of [...open.keys()]) if (k.startsWith(runKey)) open.delete(k);
    }
  }
  return out;
}

/**
 * The cards on which a coding or debugging run asks the person how to go on or whether to stop
 * (repeating, missing_tool, needs_debug, round_cap_reached, a flow's own question, ...), and the
 * cards of runs that stopped (`escalations`, from neededPersonFromEvents). One the Orchestrator still
 * holds was never shown and is not counted, nor is a hand-off to debugging: the app waits on its own
 * debug run there, and the card offers no choice. A card nobody answered waits until its run ended, or the
 * log did. `waited_s` counts each moment once; compare it with time_breakdown.wall_clock.
 */
export function runCards(events, { projectId = null, escalations = [] } = {}) {
  const open = new Map();
  const list = [];
  const close = (key, at, how) => {
    const c = open.get(key);
    open.delete(key);
    if (c) list.push({ ...c, ...how, wait_ended_at: at });
  };
  for (const e of events) {
    const m = /^DEVRUN\.RUN\.(WAITING|ANSWERED|COMPLETED|CANCELLED|ESCALATED|HALTED)$/.exec(e.type || '');
    const p = e.payload || {};
    if (projectId && p.projectId && p.projectId !== projectId) continue;
    const key = `${p.runId ?? ''}:${p.waitId ?? ''}`;
    if (e.type === 'DEVRUN.HANDOFF.STARTED' || (m && p.answeredBy === 'debug_handoff')) open.delete(key);
    if (!m) continue;
    if (m[1] === 'WAITING') {
      if (p.heldFor || p.automated === true || open.has(key)) continue;
      open.set(key, { reason: p.reasonCode ?? 'question', run_kind: p.kind ?? null, stage: p.stage ?? null, run_id: p.runId ?? null, wait_id: p.waitId ?? null, wait_started_at: e.recorded_at });
    } else if (m[1] === 'ANSWERED') close(key, e.recorded_at, { answered_by: p.answeredBy ?? null, choice: p.choice ?? null });
    else for (const k of [...open.keys()]) if (k.startsWith(`${p.runId ?? ''}:`)) close(k, e.recorded_at, { answered_by: null, choice: null });
  }
  for (const k of [...open.keys()]) close(k, events.at(-1)?.recorded_at ?? null, { answered_by: null, choice: null });
  for (const x of escalations) list.push({ reason: 'stopped_run', run_kind: null, stage: x.stage ?? null, title: x.title ?? null, wait_started_at: x.wait_started_at, wait_ended_at: x.wait_ended_at ?? events.at(-1)?.recorded_at ?? null, answered_by: x.answered_by ?? null, choice: x.answer ?? null });
  list.sort((a, b) => toMs(a.wait_started_at) - toMs(b.wait_started_at));
  const by_reason = {};
  for (const c of list) {
    const span = waitSpan(c);
    c.waited_s = span ? secs(span[1] - span[0]) : null;
    const r = (by_reason[c.reason] ??= { shown: 0, answered: 0, waited_s: 0, choices: {} });
    r.shown += 1;
    if (c.answered_by === 'person') {
      r.answered += 1;
      r.choices[c.choice ?? 'unknown'] = (r.choices[c.choice ?? 'unknown'] ?? 0) + 1;
    }
    r.waited_s = secs((r.waited_s + (c.waited_s ?? 0)) * 1000);
  }
  return { shown: list.length, waited_s: secs(spanLength(mergeSpans(list.map(waitSpan).filter(Boolean)))), by_reason, list };
}

/** Merge intervals [[from, to], ...] (ms) into sorted, non-overlapping ones. */
export function mergeSpans(spans) {
  const s = spans.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of s) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
const spanLength = (merged) => merged.reduce((t, [a, b]) => t + (b - a), 0);
const clip = (merged, [from, to]) => merged.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a);

/** An entry's wait as [from, to] in ms, or null. */
export const waitSpan = (e) => (e?.wait_started_at && e?.wait_ended_at ? [toMs(e.wait_started_at), toMs(e.wait_ended_at)] : null);

const QUESTION_KINDS = new Set(['requirements_question', 'clarification', 'question']);

/**
 * How long the run waited on the person. `total_s` counts each moment once (a tool approval inside
 * a question's wait is not added twice); `by_kind_s` gives each kind's own waits. The first
 * question (requirements or clarification, not a stall question) is timed from the person's request.
 */
export function personWaitSummary(list, { requestAt = null } = {}) {
  const timed = list.filter((e) => waitSpan(e));
  const by_kind_s = {};
  for (const e of timed) {
    const [a, b] = waitSpan(e);
    by_kind_s[e.kind] = secs((by_kind_s[e.kind] ?? 0) * 1000 + (b - a));
  }
  const firstQ = list.filter((e) => QUESTION_KINDS.has(e.kind)).sort((x, y) => toMs(x.wait_started_at ?? x.at) - toMs(y.wait_started_at ?? y.at))[0] ?? null;
  const qAt = firstQ ? firstQ.wait_started_at ?? firstQ.at : null;
  return {
    total_s: secs(spanLength(mergeSpans(timed.map(waitSpan)))),
    waits: timed.length,
    by_kind_s,
    untimed: list.filter((e) => !waitSpan(e) && !['nudge', 'answer', 'merge_by_hand'].includes(e.kind)).length,
    first_question: firstQ
      ? { n: firstQ.n ?? null, kind: firstQ.kind, at: qAt, after_request_s: requestAt ? secs(toMs(qAt) - toMs(requestAt)) : null, before_building: firstQ.before_building ?? null, asked_by: firstQ.asked_by ?? null }
      : null,
  };
}

/** A turn's stage: the app's record of it (WORKFLOW.INPUTS.RECORDED), else its workflow id. */
function turnStages(events) {
  const byTurn = new Map();
  for (const e of events) {
    if (e.type !== 'WORKFLOW.INPUTS.RECORDED') continue;
    const p = e.payload || {};
    for (const t of [p.turn_id, p.live_turn_id]) if (t && p.stage_id && !byTurn.has(t)) byTurn.set(String(t), String(p.stage_id));
  }
  return (turnId, workflowId) => {
    if (byTurn.has(turnId)) return byTurn.get(turnId);
    const wf = String(workflowId ?? '');
    if (/^orc-/.test(wf)) return 'orchestrator';
    const parts = wf.split(':');
    return parts.length > 1 && parts[1] ? parts[1] : 'other';
  };
}

/**
 * Where a run's time went, per stage: model time, tool or command time, and waiting on the person.
 * Each turn of the transcripts is split: time in a person wait is the person's, time in a tool call
 * (and not in a person wait) is tool time, the rest is model time. A turn's stage is the one the
 * app recorded for it; the Orchestrator's turns are "orchestrator". The person's waits are counted
 * by their own stage. Turns can run side by side, so the per-stage and summed figures are agent
 * time; `wall_clock` splits the run's own window (`from`..`to`) once, without double counting.
 */
export function timeBreakdown({ events = [], turns, waits = [], from = null, to = null }) {
  const stageOf = turnStages(events);
  const waitSpans = mergeSpans(waits.map(waitSpan).filter(Boolean));
  const stages = new Map();
  const at = (s) => {
    if (!stages.has(s)) stages.set(s, { stage: s, turns: 0, model_s: 0, tool_s: 0, person_wait_s: 0 });
    return stages.get(s);
  };
  const turnSpans = [];
  let model = 0;
  let tool = 0;
  for (const id of turns?.ids?.() ?? []) {
    const rows = turns.get(id);
    if (!rows?.length) continue;
    const start = rows.find((r) => r.event.type === 'turn_started') ?? rows[0];
    const end = rows.findLast((r) => r.event.type === 'turn_finished' || r.event.type === 'turn_failed') ?? rows.at(-1);
    const T = [start.at_ms, end.at_ms];
    if (!(T[1] > T[0])) continue;
    turnSpans.push(T);
    const startedAt = new Map();
    const calls = [];
    for (const r of rows) {
      if (r.event.type === 'tool_call_started') startedAt.set(r.event.call_id, r.at_ms);
      else if (r.event.type === 'tool_call_completed' && startedAt.has(r.event.call_id)) {
        calls.push([startedAt.get(r.event.call_id), r.at_ms]);
        startedAt.delete(r.event.call_id);
      }
    }
    for (const a of startedAt.values()) calls.push([a, T[1]]); // never completed: to the turn's end
    const W = clip(waitSpans, T);
    const toolOrWait = clip(mergeSpans([...calls, ...W]), T);
    const toolMs = spanLength(toolOrWait) - spanLength(W);
    const modelMs = T[1] - T[0] - spanLength(toolOrWait);
    const s = at(stageOf(id, start.event.workflow_id));
    s.turns += 1;
    s.model_s += modelMs / 1000;
    s.tool_s += toolMs / 1000;
    model += modelMs;
    tool += toolMs;
  }
  for (const e of waits) {
    const w = waitSpan(e);
    if (w) at(e.stage ?? 'other').person_wait_s += (w[1] - w[0]) / 1000;
  }
  const by_stage = [...stages.values()]
    .map((s) => ({ ...s, model_s: secs(s.model_s * 1000), tool_s: secs(s.tool_s * 1000), person_wait_s: secs(s.person_wait_s * 1000) }))
    .sort((a, b) => b.model_s + b.tool_s + b.person_wait_s - (a.model_s + a.tool_s + a.person_wait_s));
  const win = from && to ? [toMs(from), toMs(to)] : null;
  const wall = win
    ? (() => {
        const waiting = clip(waitSpans, win);
        const busy = clip(mergeSpans(turnSpans), win);
        const either = clip(mergeSpans([...busy, ...waiting]), win);
        return {
          wall_s: secs(win[1] - win[0]),
          person_wait_s: secs(spanLength(waiting)),
          agents_working_s: secs(spanLength(either) - spanLength(waiting)),
          neither_s: secs(win[1] - win[0] - spanLength(either)),
        };
      })()
    : null;
  return {
    basis: "turn transcripts (turn and tool-call times) and the person's waits; agent time adds turns that ran side by side",
    agent_time: { model_s: secs(model), tool_s: secs(tool), turns: turnSpans.length },
    person_wait_s: secs(spanLength(waitSpans)),
    wall_clock: wall,
    by_stage,
  };
}
