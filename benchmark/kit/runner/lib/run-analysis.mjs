// Where a run's time went, step by step: the automatic part of the written analysis every run gets.
// It reads what the run left behind (result file, app events, turn transcripts). A run that was cut,
// failed or never started may have left only some of it: what is missing is named, never guessed.
import { mergeSpans, timeBreakdown, turnsWithEvents, waitSpan } from './ui/person-waits.mjs';
import { fmtTok, resolveRunModel, tokensByModelFromRun } from './metrics.mjs';

const ms = (t) => (t == null ? NaN : typeof t === 'number' ? t : Date.parse(t));
const sec = (m) => Number((m / 1000).toFixed(1));
const length = (spans) => mergeSpans(spans).reduce((t, [a, b]) => t + b - a, 0);
const clip = (spans, [from, to]) => spans.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a);
const payloadOf = (e) => e?.payload ?? {};
const oneLine = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** Text from a run, safe inside a Markdown table cell. */
const cell = (s) => String(s ?? '').replace(/[\\|]/g, '\\$&').replace(/\s+/g, ' ');
const NOT_COMPARABLE = new Set(['setup_problem', 'not_started']);

/** What a tool call was doing, short: its command, file or pattern. */
function callLabel(name, input = {}) {
  const what = input?.command ?? input?.cmd ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.description ?? '';
  const text = Array.isArray(what) ? what.join(' ') : what;
  return oneLine(`${name ?? 'tool'}${text ? ` ${text}` : ''}`, 110);
}

/** One entry per transcript: when it ran, who ran it, how it ended and its slowest tool calls. */
export function readTurns(turns, events = []) {
  const stage = new Map();
  for (const e of events) {
    if (e.type !== 'WORKFLOW.INPUTS.RECORDED') continue;
    const p = payloadOf(e);
    for (const id of [p.turn_id, p.live_turn_id]) if (id && p.stage_id && !stage.has(String(id))) stage.set(String(id), String(p.stage_id));
  }
  const sessions = new Map(events.filter((e) => e.type === 'ACT.SESSION.STARTED').map((e) => [payloadOf(e).turnId, payloadOf(e)]));
  const out = [];
  for (const id of turns?.ids?.() ?? []) {
    const rows = turns.get(id);
    if (!rows?.length) continue;
    const first = rows.find((r) => r.event.type === 'turn_started') ?? rows[0];
    const last = rows.findLast((r) => r.event.type === 'turn_finished' || r.event.type === 'turn_failed');
    const end = last ?? rows.at(-1);
    const open = new Map();
    const calls = [];
    for (const { at_ms, event: ev } of rows) {
      if (ev.type === 'tool_call_started') open.set(ev.call_id, { at: at_ms, label: callLabel(ev.name, ev.input) });
      else if (ev.type === 'tool_call_completed' && open.has(ev.call_id)) {
        const c = open.get(ev.call_id);
        open.delete(ev.call_id);
        calls.push({ span: [c.at, at_ms], label: c.label, error: Boolean(ev.is_error) });
      }
    }
    for (const c of open.values()) calls.push({ span: [c.at, end.at_ms], label: c.label, unfinished: true });
    const res = last?.event.type === 'turn_finished' ? last.event.result ?? {} : {};
    // A turn that failed writes turn_failed and then turn_finished, whose result says so too.
    const failure = rows.find((r) => r.event.type === 'turn_failed')?.event ?? null;
    const wf = String(first.event.workflow_id ?? '');
    out.push({
      id,
      stage: stage.get(id) ?? sessions.get(id)?.stage ?? (/^orc-judge-/.test(wf) ? 'orchestrator judge' : /^orc-/.test(wf) ? 'orchestrator' : wf.split(':')[1] || (/^investigation-/.test(wf) ? 'investigation' : 'other')),
      role: res.executed_role ?? sessions.get(id)?.role ?? null,
      account: res.selected?.instance_id ?? res.attempts?.at(-1)?.instance_id ?? null,
      model: res.model_reported ?? res.model_launched ?? null,
      span: [first.at_ms, end.at_ms],
      status: failure ? 'failed' : last ? 'finished' : 'cut',
      error: failure ? oneLine(failure.message ?? failure.kind, 300) : null,
      output_tokens: null,
      calls,
    });
  }
  return out.sort((a, b) => a.span[0] - b.span[0]);
}

/**
 * Each turn's own output tokens, from the result file: a transcript of a resumed session gives the
 * session's running total instead. The two are matched by when the turn started and how long it took.
 */
function addTokens(list, recorded) {
  const free = recorded.filter((r) => r.output_tokens > 0);
  for (const turn of list) {
    const off = (r) => Math.abs(r.span[0] - turn.span[0]) + Math.abs(r.span[1] - turn.span[1]);
    const best = free.reduce((b, r) => (off(r) < 2000 && (!b || off(r) < off(b)) ? r : b), null);
    if (!best) continue;
    turn.output_tokens = best.output_tokens;
    free.splice(free.indexOf(best), 1);
  }
  return list;
}

/** Without transcripts: the turns the result file lists. They have no tool calls. */
function turnsFromResult(result) {
  return (result.ai?.turns ?? []).filter((t) => t.started_at && Number.isFinite(t.seconds)).map((t, i) => ({
    id: `result-${i + 1}`, stage: t.stage ?? 'other', role: t.role ?? null, account: t.account ?? null, model: t.model ?? null,
    span: [ms(t.started_at), ms(t.started_at) + t.seconds * 1000], status: t.ok === false ? 'failed' : 'finished', error: null,
    output_tokens: t.output_tokens ?? null, calls: [],
  })).sort((a, b) => a.span[0] - b.span[0]);
}

/**
 * Whether the app's own visual check really ran: "ran", "partly" (the page was checked, but the
 * click-through was not), "not done", or null when the app recorded none. The last check counts.
 */
export function visualCheck(events) {
  const all = (events ?? []).filter((e) => e.type === 'WORKFLOW.VISUAL_VERIFY.COMPLETED').map(payloadOf);
  if (!all.length) return null;
  const p = all.at(-1);
  const clicked = p.checks?.interactions?.executed_count ?? 0;
  const why = p.flow_skipped_reason ?? null;
  const ran = p.skipped || !p.screenshot_count ? 'not done' : clicked > 0 || p.flow_no_flow ? 'ran' : 'partly';
  return { ran, times: all.length, status: p.status ?? null, passed: p.passed ?? null, clicked, reason: ran === 'ran' ? null : oneLine(why ?? p.summary, 300), blocks: p.blocks_completion ?? null };
}

const STEP = /^(DEVRUN|REQUIREMENTS)\.RUN\.(STARTED|STEPPED|COMPLETED|ESCALATED|HALTED)$/;

/** The run cut into steps, in order: each lasts until the next one begins, so they add up to the wall time. */
export function runSteps(events, [from, to], turns = [], waits = []) {
  const marks = [{ at: from, step: 'before the first step' }];
  for (const e of [...events].sort((a, b) => ms(a.recorded_at) - ms(b.recorded_at))) {
    const m = STEP.exec(e.type);
    const at = ms(e.recorded_at);
    if (!m || !(at >= from && at < to)) continue;
    const p = payloadOf(e);
    const kind = p.kind ?? (m[1] === 'REQUIREMENTS' ? 'requirements' : 'work');
    if (m[2] === 'STARTED') { marks.push({ at, step: `${kind}: starting` }); continue; }
    if (m[2] !== 'STEPPED') { marks.push({ at, step: `after ${kind} ${m[2].toLowerCase()}` }); continue; }
    marks.push({
      at, step: `${kind}: ${p.stage ?? '?'}`, stage: p.stage ?? null, run: p.runId ?? null, attempt: p.attempt ?? 0,
      retry: p.rerunReason ?? p.sendbackReason ?? null, detail: p.redRefused ?? null,
    });
  }
  return marks.map((m, i) => {
    const win = [m.at, marks[i + 1]?.at ?? to];
    const waiting = clip(waits, win);
    const inTurn = clip(turns.map((t) => t.span), win);
    const inCall = clip(turns.flatMap((t) => t.calls.map((c) => c.span)), win);
    const wait = length(waiting);
    const busy = length([...waiting, ...inTurn]) - wait;
    const tool = length([...waiting, ...inCall]) - wait;
    const { at, ...rest } = m;
    return { ...rest, start_s: sec(win[0] - from), seconds: sec(win[1] - win[0]), model_s: sec(busy - tool), tool_s: sec(tool),
      person_wait_s: sec(wait), nobody_s: sec(win[1] - win[0] - wait - busy) };
  }).filter((s) => s.seconds > 0);
}

/** The parts of the window in which no turn ran and nobody waited for the person. */
function gaps([from, to], spans, min = 5000) {
  const out = [];
  let at = from;
  for (const [a, b] of [...mergeSpans(clip(spans, [from, to])), [to, to]]) {
    if (a - at >= min) out.push({ start_s: sec(at - from), seconds: sec(a - at) });
    at = Math.max(at, b);
  }
  return out.sort((a, b) => b.seconds - a.seconds);
}

/**
 * Which model did which role, from what ran and never from the settings: the turns' own records, or for
 * a run without them the usage its tool reported. The simulated person and the judges are listed too.
 */
export function whoDidWhat(result, turns) {
  const rows = new Map();
  const add = (role, account, model, n, seconds, failed, source, usage = null) => {
    const realModel = resolveRunModel(result, { model, role, account });
    const key = JSON.stringify([role, account, realModel]);
    const row = rows.get(key) ?? { role, account, model: realModel, turns: 0, failed: 0, seconds: 0, input_tokens: null, cache_write_tokens: null, cache_read_tokens: null, output_tokens: null, cost_usd_est: null, source };
    row.turns += n; row.failed += failed; row.seconds = Number((row.seconds + seconds).toFixed(1));
    if (usage) {
      for (const f of ['input_tokens', 'cache_write_tokens', 'cache_read_tokens', 'output_tokens']) {
        if (typeof usage[f] === 'number' && Number.isFinite(usage[f])) row[f] = (row[f] ?? 0) + usage[f];
      }
      if (typeof usage.cost_usd_est === 'number' && Number.isFinite(usage.cost_usd_est)) row.cost_usd_est = Number(((row.cost_usd_est ?? 0) + usage.cost_usd_est).toFixed(6));
    }
    rows.set(key, row);
  };
  const roleUsage = new Map();
  for (const u of result.ai?.by_role ?? []) {
    const rm = resolveRunModel(result, { model: u.model, role: u.role, account: u.account });
    roleUsage.set(JSON.stringify([u.role, u.account ?? null, rm]), u);
  }
  if (turns.length) {
    for (const x of turns) add(x.role ?? `${x.stage} (role not recorded)`, x.account, x.model, 1, sec(x.span[1] - x.span[0]), x.status === 'finished' ? 0 : 1, 'turn records');
    for (const [k, row] of rows) {
      const u = roleUsage.get(k);
      if (u) {
        row.input_tokens = u.input_tokens ?? null;
        row.cache_write_tokens = u.cache_write_tokens ?? null;
        row.cache_read_tokens = u.cache_read_tokens ?? null;
        row.output_tokens = u.output_tokens ?? null;
        row.cost_usd_est = typeof u.cost_usd_est === 'number' ? u.cost_usd_est : null;
      }
    }
  } else {
    for (const u of result.ai?.by_role ?? []) add(u.role, u.account ?? null, u.model ?? null, u.turns ?? 0, u.seconds ?? 0, u.failed_turns ?? 0, 'usage in the result file', u);
  }
  const out = [...rows.values()];
  const person = result.person_agent;
  if (person?.model) out.push({ role: 'simulated person', account: person.account ?? null, model: person.model, input_tokens: person.input_tokens ?? null, cache_write_tokens: person.cache_write_tokens ?? null, cache_read_tokens: person.cache_read_tokens ?? null, output_tokens: person.output_tokens ?? null, cost_usd_est: typeof person.cost_usd === 'number' ? person.cost_usd : null, source: 'kit settings' });
  for (const [name, j] of Object.entries(result.verdicts?.judges ?? {})) if (j?.model && j.status !== 'not_run') out.push({ role: `judge ${name}`, account: j.tool ?? null, model: j.model, input_tokens: j.usage?.input_tokens ?? null, cache_write_tokens: j.usage?.cache_creation_input_tokens ?? null, cache_read_tokens: j.usage?.cache_read_input_tokens ?? null, output_tokens: j.usage?.output_tokens ?? null, cost_usd_est: typeof j.usage?.cost_usd_reported === 'number' ? j.usage.cost_usd_reported : null, source: `verdict: ${j.status ?? 'unknown'}` });
  return out;
}

/** The models of the roles that do the work. The reviewer is left out: it only runs when its account answers. */
export function modelsByRole(result) {
  const out = {};
  for (const [role, used] of Object.entries(result?.stage_models ?? {})) {
    if (role === 'reviewer') continue;
    out[role] = [...new Set(Object.keys(used).map((k) => k.slice(k.indexOf('/') + 1)))].sort();
  }
  return out;
}

/** Same task, driver and setup, and the same model in every role both runs reached (at least one). */
export function likeWithLike(a, b) {
  const same = (f) => f(a) === f(b);
  if (!same((r) => r.task?.id) || !same((r) => r.task_version) || !same((r) => r.driver) || !same((r) => r.setup?.id ?? r.setup)) return false;
  if (a.orchestrator?.model !== b.orchestrator?.model || Boolean(a.all_roles_model) !== Boolean(b.all_roles_model)) return false;
  const [x, y] = [modelsByRole(a), modelsByRole(b)];
  const shared = Object.keys(x).filter((r) => y[r]);
  return shared.length > 0 && shared.every((r) => x[r].join() === y[r].join() && !x[r].includes('undefined'));
}

/** Which rules the simulated person followed. Results from before the rules had a version have none. */
const personRules = (r) => r.person_agent?.rules ?? null;
/** Which product answers the person could give (task.json answers_version). Older results have none. */
const answers = (r) => r.task?.answers_version ?? null;

/** The latest comparable run that began before this one; one with the same person's rules and answers comes first. */
export function previousRun(result, others) {
  const same = (o) => (personRules(o) === personRules(result)) + (answers(o) === answers(result));
  return others.filter((o) => o.run_id && o.started_at && ms(o.started_at) < ms(result.started_at)
    && Number.isFinite(o.wall_time_s) && !NOT_COMPARABLE.has(o.outcome) && likeWithLike(result, o))
    .sort((a, b) => same(b) - same(a) || ms(b.started_at) - ms(a.started_at))[0] ?? null;
}

/** One wait can be listed twice, as the run's question and as the message about it: the staged entry is kept. */
function distinctWaits(list) {
  const bySpan = new Map();
  for (const w of list) {
    const key = waitSpan(w)?.join();
    if (key && (!bySpan.has(key) || (w.stage && !bySpan.get(key).stage))) bySpan.set(key, w);
  }
  return [...bySpan.values()].sort((a, b) => waitSpan(a)[0] - waitSpan(b)[0]);
}

const group = (list, key, more = () => ({})) => {
  const m = new Map();
  for (const x of list) { const k = key(x); m.set(k, [...(m.get(k) ?? []), x]); }
  return [...m].map(([k, xs]) => ({ key: k, count: xs.length, ...more(xs) })).sort((a, b) => b.count - a.count);
};

/** A run on a Mac this busy cannot prove a time: its load average was over half its cores. */
export const isBusy = (load) => (load?.cores && Number.isFinite(load.mean) ? load.mean > load.cores / 2 : null);

export function analyseRun({ result, events = null, turns = null, previous = null, previousEvents = null, beatMinutes = null, beatAnswers = null }) {
  const missing = [];
  if (!events?.length) missing.push('app events: the steps, the steps done again and the holds are not known');
  const from = ms(result.timeline?.request_at);
  const wall = Number.isFinite(result.wall_time_s) ? result.wall_time_s : null;
  const ended = [ms(result.timeline?.ended_at), ms(result.ended_at)].find(Number.isFinite);
  const to = wall != null ? from + wall * 1000 : ended;
  const window = from && to > from ? [from, to] : null;
  const recorded = turnsFromResult(result);
  const allTurns = turnsWithEvents(turns, events, window && to);
  let list = addTokens(readTurns(allTurns, events ?? []), recorded);
  if (!list.length) {
    list = recorded;
    missing.push(list.length ? 'turn transcripts: turns come from the result file, so no tool calls are known' : 'turn transcripts: no turn is known');
  }
  if (!window) missing.push('the request: it was never sent, or its time was not recorded, so there is no timed window');
  const waitList = result.needed_person?.list ?? [];
  const waits = waitList.map(waitSpan).filter(Boolean);
  const inWindow = window ? list.filter((t) => t.span[1] > from && t.span[0] < to) : list;
  const offset = (t) => (window ? sec(t - from) : null);
  const turnRow = (t) => ({
    stage: t.stage, role: t.role, account: t.account, model: t.model, status: t.status, start_s: offset(t.span[0]), seconds: sec(t.span[1] - t.span[0]),
    tool_s: sec(length(t.calls.map((c) => c.span))), output_tokens: t.output_tokens, tokens_per_model_s: t.output_tokens > 0 ? rate([t]) : null, tool_calls: t.calls.length,
    slowest_calls: [...t.calls].sort((a, b) => (b.span[1] - b.span[0]) - (a.span[1] - a.span[0])).slice(0, 3)
      .map((c) => ({ what: c.label, seconds: sec(c.span[1] - c.span[0]), ...(c.error ? { error: true } : {}), ...(c.unfinished ? { unfinished: true } : {}) })),
  });
  // Output tokens per second of model time: low on a slow model or Mac; normal with many tokens means a wordy step.
  const written = inWindow.filter((t) => t.output_tokens > 0);
  const judged = inWindow.filter((t) => t.stage === 'orchestrator judge');
  const steps = window && events?.length ? runSteps(events, window, inWindow, waits) : [];
  const breakdown = window && allTurns.ids().length
    ? timeBreakdown({ events: events ?? [], turns: allTurns, waits: waitList, from, to })
    : result.time_breakdown ?? null;
  const limit = Number.isFinite(beatMinutes) ? Math.round(beatMinutes * 60) : null;
  const finished = result.outcome === 'done';
  const busy = isBusy(result.machine_load);
  const start = ms(result.started_at);
  return {
    schema: 'tamma-benchmark-run-analysis/1',
    run_id: result.run_id ?? null,
    task: result.task?.id ?? null,
    answers_version: answers(result),
    tests_version: result.task?.tests_version ?? null,
    app_version: result.app?.version ?? null,
    local_build: result.app?.local_build ?? null,
    outcome: result.outcome ?? 'unknown',
    end_reason: result.end_reason ?? null,
    failures: (result.failures ?? []).map((f) => ({ stage: f.stage, reason: oneLine(f.reason, 300) })),
    missing,
    time: {
      wall_s: wall,
      setup_s: from && start ? sec(from - start) : null,
      after_s: window && Number.isFinite(ms(result.ended_at)) ? sec(Math.max(0, ms(result.ended_at) - to)) : null,
      opus_alone_s: limit,
      opus_same_answers: limit == null ? null : (beatAnswers ?? null) === answers(result),
      beat_opus: limit == null || (finished && wall == null) ? null : !finished ? false : wall < limit ? ((beatAnswers ?? null) !== answers(result) ? 'not proven: Opus was timed with other product answers' : busy == null ? 'not proven: load not recorded' : busy ? 'not proven: busy Mac' : true) : false,
      split: breakdown?.wall_clock ?? null,
    },
    previous: previous && {
      run_id: previous.run_id, app_version: previous.app?.version ?? null, outcome: previous.outcome, wall_s: previous.wall_time_s,
      busy_mac: isBusy(previous.machine_load), same_person: personRules(previous) === personRules(result), same_answers: answers(previous) === answers(result), events_known: Boolean(previousEvents?.length), visual_check: visualCheck(previousEvents), by_stage: previous.time_breakdown?.by_stage ?? [],
    },
    machine: { ...(result.machine_load ?? {}), busy },
    models: result.stage_models ?? {},
    tokens_by_model: tokensByModelFromRun(result),
    who: whoDidWhat(result, list),
    visual_check: events?.length ? visualCheck(events) : null,
    orchestrator_judge: { turns: judged.length, failed: judged.filter((t) => t.status === 'failed').length },
    requirements_faults: result.requirements_faults ?? [],
    fallbacks: (result.role_fallbacks?.fallbacks ?? []).map((f) => ({ role: f.role, ran_on: f.ran_on, reason: oneLine(f.reason, 200) })),
    steps,
    by_stage: breakdown?.by_stage ?? [],
    longest_turns: [...inWindow].sort((a, b) => (b.span[1] - b.span[0]) - (a.span[1] - a.span[0])).slice(0, 8).map(turnRow),
    turns: { total: inWindow.length, failed: inWindow.filter((t) => t.status === 'failed').length, cut: inWindow.filter((t) => t.status === 'cut').length,
      output_tokens: written.reduce((s, t) => s + t.output_tokens, 0), tokens_per_model_s: rate(written) },
    failed_turns: group(inWindow.filter((t) => t.status === 'failed'), (t) => t.error ?? 'no reason recorded',
      (xs) => ({ seconds: sec(xs.reduce((s, t) => s + t.span[1] - t.span[0], 0)), stages: [...new Set(xs.map((t) => t.stage))] })),
    retries: group(steps.filter((s) => s.retry), (s) => `${s.step}: ${s.retry}${s.detail ? ` (${s.detail})` : ''}`,
      (xs) => ({ seconds: sec(xs.reduce((s, x) => s + x.seconds * 1000, 0)) })),
    waits: distinctWaits(waitList).map((w) => ({ kind: w.kind ?? null, stage: w.stage ?? null, start_s: offset(waitSpan(w)[0]), seconds: sec(waitSpan(w)[1] - waitSpan(w)[0]) })),
    held: (events ?? []).filter((e) => e.type === 'DEVRUN.RUN.WAITING').map((e) => ({ at_s: offset(ms(e.recorded_at)), stage: payloadOf(e).stage ?? null, reason: payloadOf(e).reasonCode ?? null, for: payloadOf(e).heldFor ?? null })),
    nobody_working: window && inWindow.length ? gaps(window, [...inWindow.map((t) => t.span), ...waits]) : [],
    at_the_end: window ? { step: steps.at(-1)?.step ?? null, turns: inWindow.filter((t) => t.span[1] >= to - 1000 || t.status === 'cut').map(turnRow) } : null,
  };
}

const modelSeconds = (turn) => (turn.span[1] - turn.span[0] - length(turn.calls.map((c) => c.span))) / 1000;
function rate(turns) {
  const s = turns.reduce((n, x) => n + modelSeconds(x), 0);
  return s > 0 ? Number((turns.reduce((n, x) => n + x.output_tokens, 0) / s).toFixed(1)) : null;
}

const t = (s) => (s == null ? '–' : s < 60 ? `${Number(s.toFixed(1))}s` : `${Math.floor(Math.round(s) / 60)}m ${String(Math.round(s) % 60).padStart(2, '0')}s`);
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`), ''];

export const CAUSE_TEMPLATE = `**Not written yet.** Say, with evidence (events, turns, recording):

- why the run slowed or stopped;
- what is Tamma's fault, the model's, the kit's or the busy Mac's;
- the one fix that would save the most time, and who has it.
`;

export function analysisMarkdown(a, cause = null) {
  const out = [`# Where the time went: ${a.run_id ?? 'no run'}`, ''];
  const T = a.time;
  out.push(`- **Outcome:** ${a.outcome}${a.end_reason ? ` (${oneLine(a.end_reason, 300)})` : ''}, Tamma ${a.app_version ?? 'unknown version'}${a.local_build ? ', **built here**' : ''}`);
  if (a.local_build) out.push(`- **Built from:** ${a.local_build.base} plus ${a.local_build.branches.map((b) => `${b.name} (${b.commit.slice(0, 9)})`).join(', ') || 'nothing'}; commit ${a.local_build.commit}`);
  out.push(`- **Time:** ${t(T.wall_s)}${a.outcome === 'done' ? '' : ' until the kit stopped waiting; the task was not finished'}. Opus alone: ${t(T.opus_alone_s)}. Beat Opus: ${T.beat_opus == null ? 'not known' : T.beat_opus === true ? 'yes' : T.beat_opus || 'no'}.`);
  if (a.previous) out.push(`- **Previous run with the same models:** ${t(a.previous.wall_s)}, ${a.previous.outcome}, Tamma ${a.previous.app_version ?? '?'}${a.previous.busy_mac ? ', on a busy Mac' : ''} (${a.previous.run_id})`);
  else out.push('- **Previous run with the same models:** none found');
  if (T.split) out.push(`- **Wall time:** agents worked ${t(T.split.agents_working_s)}, waiting for the person ${t(T.split.person_wait_s)}, nobody working ${t(T.split.neither_s)}`);
  out.push(`- **Outside the timed part:** ${t(T.setup_s)} before the request, ${t(T.after_s)} after the end (closing the app and scoring)`);
  const N = a.turns;
  out.push(`- **Turns:** ${N.total}, of which ${N.failed} failed and ${N.cut} were cut off; ${N.output_tokens} output tokens${N.tokens_per_model_s ? `, ${N.tokens_per_model_s} per second of model time` : ''}`);
  out.push(`- **Product answers of the simulated person:** ${a.answers_version ?? 'the first set, with no version'}`);
  if (a.tests_version) out.push(`- **Hidden tests:** version ${a.tests_version}`);
  const M = a.machine;
  out.push(M.busy == null ? '- **Machine load:** not recorded' : `- **Machine load:** mean ${M.mean}, highest ${M.max ?? 'not recorded'}, on ${M.cores} cores${M.busy ? '. **Measured on a busy Mac: this time cannot prove a win over Opus.**' : ''}`);
  const seen = (v) => (v ? `${v.ran}${v.reason ? ` (${v.reason})` : ''}` : 'never reached');
  const known = !a.missing.some((m) => m.startsWith('app events'));
  out.push(`- **Tamma's visual check:** ${known ? seen(a.visual_check) : 'not known'}`);
  if (a.orchestrator_judge.failed) out.push(`- **Tamma's Orchestrator judge:** ${a.orchestrator_judge.failed} of its ${a.orchestrator_judge.turns} turns failed`);
  if (known && a.previous?.events_known && a.visual_check?.ran !== a.previous.visual_check?.ran) {
    out.push(`- **Not a fair comparison:** the previous run's visual check: ${seen(a.previous.visual_check)}`);
  }
  if (a.previous && !a.previous.same_person) out.push('- **Not a fair comparison:** the simulated person followed other rules in the previous run (since reads-requirements/1 it reads the whole requirements document before approving)');
  if (a.previous && !a.previous.same_answers) out.push('- **Not a fair comparison:** the simulated person had other product answers in the previous run');
  if (T.opus_same_answers === false) out.push('- **Not a fair comparison with Opus:** its time was measured with other product answers');
  for (const f of a.failures) out.push(`- **Failure, ${f.stage ?? 'unknown stage'}:** ${f.reason || 'no reason recorded'}`);
  for (const m of a.missing) out.push(`- **Missing:** ${m}`);
  const usd = (v) => (typeof v === 'number' && Number.isFinite(v) ? `$${v.toFixed(v < 1 ? 3 : 2)}` : '–');
  if (a.tokens_by_model?.length) {
    out.push('', '## Tokens per model', '', 'Cost is shown first as tokens per model (new input, written to cache, read from cache, output); dollar value is extra.', '');
    out.push(...table(['Model', 'Turns', 'New input', 'Cache write', 'Cache read', 'Output', 'Est. cost (extra)'], a.tokens_by_model.map((m) => [
      m.model, m.turns ?? '–', fmtTok(m.input_tokens), fmtTok(m.cache_write_tokens), fmtTok(m.cache_read_tokens), fmtTok(m.output_tokens), usd(m.cost_usd_est)])));
  }
  out.push('', '## Who did what', '', 'Read from what ran, not from the settings.', '', '| Role | Account or tool | Model | Turns | Failed or cut | Time | New input | Cache write | Cache read | Output | Read from | Est. cost (extra) |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const w of a.who) out.push(`| ${cell(w.role)} | ${cell(w.account ?? 'not recorded')} | ${cell(w.model ?? 'not recorded')} | ${w.turns ?? '–'} | ${w.failed ?? '–'} | ${w.seconds == null ? '–' : t(w.seconds)} | ${fmtTok(w.input_tokens)} | ${fmtTok(w.cache_write_tokens)} | ${fmtTok(w.cache_read_tokens)} | ${fmtTok(w.output_tokens)} | ${cell(w.source)} | ${usd(w.cost_usd_est)} |`);
  out.push('', '## Cause', '', (cause ?? CAUSE_TEMPLATE).trim(), '');
  if (a.steps.length) {
    out.push('## Steps in order', '', 'Each step lasts until the next one begins, so they add up to the wall time.', '');
    out.push(...table(['Start', 'Step', 'Took', 'Model', 'Tools', 'Person', 'Nobody', 'Why again'], a.steps.map((s) => [
      t(s.start_s), s.step, t(s.seconds), t(s.model_s), t(s.tool_s), t(s.person_wait_s), t(s.nobody_s), s.retry ? `${s.retry}${s.detail ? ` (${s.detail})` : ''}` : ''])));
  }
  if (a.by_stage.length) {
    const before = new Map((a.previous?.by_stage ?? []).map((s) => [s.stage, s]));
    const sum = (s) => s.model_s + s.tool_s;
    out.push('## Agent time by stage', '', 'Turns that ran side by side are added up.', '');
    out.push(...table(['Stage', 'Turns', 'Model', 'Tools', ...(a.previous ? ['Previous run'] : [])], a.by_stage.filter((s) => sum(s) >= 1).slice(0, 15).map((s) => [
      s.stage, s.turns, t(s.model_s), t(s.tool_s), ...(a.previous ? [before.has(s.stage) ? `${t(sum(before.get(s.stage)))} in ${before.get(s.stage).turns}` : '–'] : [])])));
  }
  if (a.longest_turns.length) {
    out.push('## Longest turns', '');
    out.push(...table(['Start', 'Stage', 'Took', 'In tools', 'Output tokens', 'Per second', 'Tool calls', 'Slowest calls'], a.longest_turns.map((x) => [
      t(x.start_s), `${x.stage}${x.status === 'finished' ? '' : ` (${x.status})`}`, t(x.seconds), t(x.tool_s), x.output_tokens ?? '–', x.tokens_per_model_s ?? '–', x.tool_calls,
      x.slowest_calls.filter((c) => c.seconds >= 1).map((c) => `${t(c.seconds)} ${c.what}${c.error ? ' (error)' : ''}${c.unfinished ? ' (never finished)' : ''}`).join('; ')])));
  }
  if (a.retries.length) out.push('## Steps done again', '', ...table(['Step and reason', 'Times', 'Took'], a.retries.map((r) => [r.key, r.count, t(r.seconds)])));
  if (a.failed_turns.length) out.push('## Failed turns', '', ...table(['Reason', 'Times', 'Took', 'Stages'], a.failed_turns.map((f) => [f.key, f.count, t(f.seconds), f.stages.join(', ')])));
  if (a.waits.length) out.push('## Waiting for the person', '', ...table(['Start', 'For', 'Stage', 'Took'], a.waits.map((w) => [t(w.start_s), w.kind ?? '–', w.stage ?? '–', t(w.seconds)])));
  if (a.held.length) out.push('## Times the work was held', '', ...table(['Start', 'Stage', 'Reason', 'Held for'], a.held.map((h) => [t(h.at_s), h.stage ?? '–', h.reason ?? '–', h.for ?? '–'])));
  if (a.nobody_working.length) out.push('## Longest gaps with nobody working', '', ...table(['Start', 'Took'], a.nobody_working.slice(0, 6).map((g) => [t(g.start_s), t(g.seconds)])));
  if (a.fallbacks.length) out.push('## Roles that moved to another account', '', ...table(['Role', 'Ran on', 'Why'], a.fallbacks.map((f) => [f.role, f.ran_on, f.reason])));
  if (a.at_the_end && a.outcome !== 'done') {
    out.push('## When it stopped', '', `Last step: ${a.at_the_end.step ?? 'not known'}.`, '');
    if (a.at_the_end.turns.length) out.push(...table(['Turn', 'Had run for', 'Slowest call'], a.at_the_end.turns.map((x) => [`${x.stage} (${x.status})`, t(x.seconds), x.slowest_calls[0] ? `${t(x.slowest_calls[0].seconds)} ${x.slowest_calls[0].what}` : '–'])));
  }
  return `${out.join('\n').trimEnd()}\n`;
}

/** For a run that left no result file: what its log last said. */
export function noResultMarkdown({ dir, log = '', cause = null }) {
  const lines = log.split('\n').filter((l) => l.trim()).slice(-40).map((l) => oneLine(l, 300).replace(/```/g, "'''"));
  return ['# No result file: the run never started, or was interrupted', '', `No result file was found in ${dir}.`, '', '## Cause', '', (cause ?? CAUSE_TEMPLATE).trim(), '',
    '## The end of the log', '', ...(lines.length ? ['```text', ...lines, '```'] : ['No log was given, or it is empty.']), ''].join('\n');
}
