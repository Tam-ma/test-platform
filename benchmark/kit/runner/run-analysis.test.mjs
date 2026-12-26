// Where a run's time went: steps, turns, retries and gaps, also for runs that left little behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseRun, analysisMarkdown, likeWithLike, previousRun, visualCheck, whoDidWhat } from './lib/run-analysis.mjs';
import { turnTranscripts } from './lib/ui/person-waits.mjs';

const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const ms = (s) => T0 + s * 1000;
const at = (s) => new Date(ms(s)).toISOString();
const ev = (s, type, payload = {}) => ({ type, recorded_at: at(s), payload });
const step = (s, stage, more = {}) => ev(s, 'DEVRUN.RUN.STEPPED', { kind: 'coding', runId: 'cod-1', stage, ...more });

const EVENTS = [
  ev(10, 'REQUIREMENTS.RUN.STEPPED', { stage: 'ask' }),
  ev(39, 'DEVRUN.RUN.STARTED', { kind: 'coding' }),
  step(40, 'tdd'),
  step(100, 'tdd', { attempt: 1, rerunReason: 'red_tests_edited' }),
  ev(110, 'DEVRUN.RUN.WAITING', { stage: 'tdd', reasonCode: 'missing_tool', heldFor: 'orchestrator' }),
  ev(130, 'WORKFLOW.STAGE.STARTED', { stage: 'background' }),
  ev(500, 'DEVRUN.RUN.COMPLETED', { kind: 'coding' }), // after the kit stopped waiting
  { type: 'WORKFLOW.INPUTS.RECORDED', recorded_at: at(40), payload: { live_turn_id: 't1', stage_id: 'tdd' } },
  { type: 'WORKFLOW.INPUTS.RECORDED', recorded_at: at(105), payload: { live_turn_id: 't2', stage_id: 'tdd' } },
];
const row = (s, type, more = {}) => ({ at_ms: ms(s), event: { type, workflow_id: 'wf-1', ...more } });
const TURNS = {
  t1: [row(40, 'turn_started'), row(50, 'tool_call_started', { call_id: 'a', name: 'Bash', input: { command: 'npm test | tail' } }), row(60, 'tool_call_completed', { call_id: 'a' }),
    row(90, 'turn_finished', { result: { executed_role: 'developer', native_thread_id: 'n1', usage: { output_tokens: 1000 } } })],
  // Cut by the limit: never finished, one call still open. The last line was written at 160.
  t2: [row(105, 'turn_started'), row(110, 'tool_call_started', { call_id: 'b', name: 'Read', input: { file_path: 'src/a.js' } }), row(160, 'text_delta')],
  t3: [row(20, 'turn_started', { workflow_id: 'orc-judge-1' }), row(20, 'turn_failed', { kind: 'unsupported', message: 'no sandbox' }), row(20, 'turn_finished', { result: { status: 'failed' } })],
};
const turns = { ids: () => Object.keys(TURNS), get: (id) => TURNS[id] };
const result = (over = {}) => ({
  run_id: 'r', driver: 'ui', setup: 1, task: { id: 'roombook-move' }, task_version: 'v', orchestrator: { model: 'opus' }, all_roles_model: true,
  app: { version: '1.0.0' }, outcome: 'timeout', end_reason: 'time limit', wall_time_s: 160, started_at: at(-60), ended_at: at(200),
  timeline: { request_at: at(0), ended_at: at(160) }, stage_models: { developer: { 'claude-2/opus': 2 }, reviewer: { 'claude/sonnet': 1 } },
  ai: { turns: [{ role: 'developer', stage: 'coding', seconds: 50, started_at: at(40), output_tokens: 400 }] },
  needed_person: { list: [{ kind: 'requirements_question', stage: 'ask', wait_started_at: at(12), wait_ended_at: at(32) }] },
  machine_load: { cores: 28, mean: 70, max: 80 }, failures: [{ stage: 'timeout', reason: 'not finished after 15 minutes' }], ...over,
});

test('a cut run: steps in order that add up to the wall time, the retry, and what ran at the end', () => {
  const a = analyseRun({ result: result(), events: EVENTS, turns, beatMinutes: 7.7 });
  assert.deepEqual(a.steps.map((s) => [s.start_s, s.step, s.seconds]), [
    [0, 'before the first step', 10], [10, 'requirements: ask', 29], [39, 'coding: starting', 1], [40, 'coding: tdd', 60], [100, 'coding: tdd', 60]]);
  assert.equal(a.steps.reduce((n, s) => n + s.seconds, 0), a.time.wall_s);
  const [, ask, , tdd, again] = a.steps;
  assert.deepEqual([ask.person_wait_s, ask.nobody_s], [20, 9]);
  assert.deepEqual([tdd.model_s, tdd.tool_s, tdd.nobody_s], [40, 10, 10]);
  assert.deepEqual([again.retry, again.tool_s], ['red_tests_edited', 50]);
  assert.deepEqual(a.retries, [{ key: 'coding: tdd: red_tests_edited', count: 1, seconds: 60 }]);
  assert.deepEqual(a.turns.total, 3);
  assert.deepEqual([a.turns.failed, a.turns.cut], [1, 1]);
  assert.equal(a.failed_turns[0].key, 'no sandbox');
  assert.deepEqual(a.orchestrator_judge, { turns: 1, failed: 1 });
  assert.equal(a.at_the_end.step, 'coding: tdd');
  assert.deepEqual(a.at_the_end.turns[0].slowest_calls, [{ what: 'Read src/a.js', seconds: 50, unfinished: true }]);
  assert.deepEqual(a.nobody_working.map((g) => g.start_s).sort((x, y) => x - y), [0, 32, 90]);
  assert.deepEqual([a.time.setup_s, a.time.after_s, a.time.opus_alone_s, a.time.beat_opus], [60, 40, 462, false]);
  assert.equal(a.held[0].reason, 'missing_tool');
});

test("a turn's tokens come from the result file, not a resumed session's running total", () => {
  const a = analyseRun({ result: result(), events: EVENTS, turns, beatMinutes: 7.7 });
  assert.equal(a.longest_turns.find((t) => t.start_s === 40).output_tokens, 400);
  assert.deepEqual([a.turns.output_tokens, a.turns.tokens_per_model_s], [400, 10]);
});

test('the turn the limit cut has no transcript: it is read from the events, up to the end of the timed window', () => {
  const on = (s, type, more) => ev(s, type, { turnId: 't9', ...more });
  const events = [...EVENTS.filter((e) => ms(0) + 400e3 > Date.parse(e.recorded_at)), on(105, 'PROVIDER_RUN.TURN.STREAMED', { event: { type: 'turn_started', workflow_id: 'wf-1' } }),
    on(105, 'ACT.SESSION.STARTED', { role: 'developer', stage: 'tdd' }), on(110, 'ACT.TOOL.STARTED', { toolCallId: 'x', kind: 'shell', command: 'npm test' }),
    on(120, 'ACT.TOOL.COMPLETED', { toolCallId: 'x', status: 'ok' }), ev(170, 'DAEMON.STOPPED')];
  const only = { ids: () => ['t1'], get: (id) => (id === 't1' ? TURNS.t1 : null) };
  const a = analyseRun({ result: result(), events, turns: only, beatMinutes: 7.7 });
  const cut = a.longest_turns[0];
  assert.deepEqual([cut.stage, cut.role, cut.status, cut.start_s, cut.seconds, cut.tool_s], ['tdd', 'developer', 'cut', 105, 55, 10]);
  assert.equal(cut.slowest_calls[0].what, 'shell npm test');
  assert.deepEqual([a.steps.at(-1).model_s, a.steps.at(-1).nobody_s], [45, 5]);
  assert.equal(a.at_the_end.turns.length, 1);
  assert.deepEqual(a.turns, { ...a.turns, total: 2, cut: 1 });
});

test('a fast run on a busy Mac does not prove a win; the same time on a quiet Mac does', () => {
  const time = (machine_load, over) => analyseRun({ result: result({ outcome: 'done', machine_load, ...over }), events: EVENTS, turns, beatMinutes: 7.7 }).time.beat_opus;
  assert.equal(time({ cores: 28, mean: 70 }), 'not proven: busy Mac');
  assert.equal(time({ cores: 28, mean: 10 }), true);
  assert.equal(time({ cores: 28, mean: 10 }, { wall_time_s: null }), null);
  assert.equal(time(undefined), 'not proven: load not recorded');
  assert.equal(time({ cores: 28, mean: 10 }, { wall_time_s: 500 }), false);
});

test('without events or transcripts it still reports, and names what is missing', () => {
  const a = analyseRun({ result: result(), beatMinutes: 7.7 });
  assert.equal(a.missing.length, 2);
  assert.deepEqual(a.steps, []);
  assert.equal(a.longest_turns[0].seconds, 50);
  assert.match(analysisMarkdown(a), /Missing:\*\* turn transcripts/);
});

test('a run whose request was never sent: no timed window, no made-up numbers', () => {
  const a = analyseRun({ result: { run_id: 'r', outcome: 'not_started', wall_time_s: null, started_at: at(0), ended_at: at(30), failures: [{ stage: 'request', reason: 'never sent' }] }, beatMinutes: 7.7 });
  assert.deepEqual([a.steps, a.time.wall_s, a.time.setup_s, a.time.after_s, a.at_the_end], [[], null, null, null, null]);
  const md = analysisMarkdown(a);
  assert.match(md, /the request: it was never sent/);
  assert.doesNotMatch(md, /NaN|undefined/);
});

test('the previous run is the latest earlier one with the same models; the reviewer and account do not count', () => {
  const now = result({ started_at: at(1000) });
  const earlier = (s, over = {}) => result({ run_id: `r${s}`, started_at: at(s), ...over });
  const other = { developer: { 'codex/astra': 2 } };
  assert.equal(previousRun(now, [earlier(1), earlier(3, { stage_models: { developer: { 'claude-3/opus': 9 }, reviewer: { 'codex/astra': 1 } } }),
    earlier(5, { stage_models: other }), earlier(6, { outcome: 'not_started' }), earlier(7, { task: { id: 'other' } }), earlier(2000)]).run_id, 'r3');
  const careful = { person_agent: { rules: 'reads-requirements/1' } };
  assert.equal(previousRun({ ...now, ...careful }, [earlier(1, careful), earlier(3)]).run_id, 'r1');
  const other_person = analyseRun({ result: { ...now, ...careful }, events: EVENTS, turns, previous: earlier(3), beatMinutes: 7.7 });
  assert.match(analysisMarkdown(other_person), /the simulated person followed other rules/);
  const v2 = { task: { ...now.task, answers_version: 'v2' } };
  assert.equal(previousRun({ ...now, ...v2 }, [earlier(1, v2), earlier(3)]).run_id, 'r1');
  const other_answers = (over, beatAnswers) => analyseRun({ result: { ...now, ...v2, outcome: 'done', machine_load: { cores: 28, mean: 3 }, ...over }, events: EVENTS, turns, previous: earlier(3), beatMinutes: 7.7, beatAnswers });
  assert.match(analysisMarkdown(other_answers()), /other product answers in the previous run[\s\S]*Not a fair comparison with Opus/);
  assert.match(other_answers({ wall_time_s: 100 }).time.beat_opus, /other product answers/);
  assert.equal(other_answers({ wall_time_s: 100 }, 'v2').time.beat_opus, true);
  assert.equal(previousRun(now, [earlier(5, { stage_models: other }), earlier(6, { outcome: 'aborted_quota', stage_models: {} })]), null);
  assert.equal(likeWithLike(result({ stage_models: { developer: { 'codex/undefined': 1 } } }), result({ stage_models: { developer: { 'codex/undefined': 1 } } })), false);
});

test('a wait listed twice is shown once, with its stage; missing fields are named, not printed as undefined', () => {
  const span = { wait_started_at: at(12), wait_ended_at: at(32) };
  const a = analyseRun({ result: result({ needed_person: { list: [{ kind: 'question', ...span }, { kind: 'requirements_question', stage: 'ask', ...span }] }, machine_load: { cores: 28, mean: 3 }, failures: [{}] }), events: EVENTS, turns });
  assert.deepEqual(a.waits, [{ kind: 'requirements_question', stage: 'ask', start_s: 12, seconds: 20 }]);
  assert.doesNotMatch(analysisMarkdown(a), /undefined|NaN/);
});

test('the visual check: ran, partly, not done or never reached, and a warning when two runs differ', () => {
  const check = (more) => ev(150, 'WORKFLOW.VISUAL_VERIFY.COMPLETED', { screenshot_count: 1, checks: { interactions: { executed_count: 0 } }, ...more });
  const partly = check({ flow_skipped_reason: 'planner error' });
  const full = check({ checks: { interactions: { executed_count: 3 } } });
  assert.equal(visualCheck([]), null);
  assert.deepEqual([visualCheck([partly]).ran, visualCheck([partly]).reason], ['partly', 'planner error']);
  assert.equal(visualCheck([partly, full]).ran, 'ran');
  assert.equal(visualCheck([check({ skipped: true })]).ran, 'not done');
  const md = (previousEvents) => analysisMarkdown(analyseRun({ result: result(), events: [...EVENTS, partly], turns, previous: result(), previousEvents, beatMinutes: 7.7 }));
  assert.match(md([full]), /visual check:\*\* partly \(planner error\)[\s\S]*Not a fair comparison/);
  assert.doesNotMatch(md([partly]), /Not a fair/);
  assert.doesNotMatch(md(null), /Not a fair/);
});

test('the command: writes beside the result, keeps the written cause, and reports a folder with no result', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-analysis-'));
  try {
    const dir = path.join(root, 'results-a');
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, 'turns/default'), { recursive: true });
    fs.mkdirSync(dir);
    for (const [id, rows] of Object.entries(TURNS)) fs.writeFileSync(path.join(home, 'turns/default', `${id}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n'));
    assert.equal(turnTranscripts(path.join(home, 'turns/default')).ids().length, 3);
    fs.writeFileSync(path.join(root, 'events.json'), JSON.stringify(EVENTS));
    const name = 's1__orch-opus__task-roombook-move__run-1';
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(result({ artifacts: { data_folder: home, events: path.join(root, 'events.json') } })));
    const cli = fileURLToPath(new URL('./analyse-run.mjs', import.meta.url));
    const run = (...a) => execFileSync(process.execPath, [cli, ...a], { encoding: 'utf8' });
    const md = () => fs.readFileSync(path.join(dir, 'analysis', `${name}.md`), 'utf8');
    run('--dir', dir);
    assert.match(md(), /Not written yet/);
    assert.match(md(), /npm test \\\| tail/);
    fs.writeFileSync(path.join(dir, 'analysis', `${name}.cause.md`), 'Tamma refused correct work.\n');
    run('--dir', dir);
    assert.match(md(), /Tamma refused correct work\./);
    assert.doesNotMatch(md(), /Not written yet/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['analysis', `${name}.json`]);
    fs.writeFileSync(path.join(root, 'go.log'), 'starting\nno account answers\n');
    run('--dir', path.join(root, 'results-none'), '--log', path.join(root, 'go.log'));
    assert.match(fs.readFileSync(path.join(root, 'results-none/analysis/no-result.md'), 'utf8'), /no account answers/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('who did what comes from the turns, not from the settings', () => {
  const turn = (role, account, model, status = 'finished') => ({ role, account, model, status, stage: 'tdd', span: [0, 2000] });
  const settings = { stage_models: { reviewer: { 'claude/opus': 1 } }, person_agent: { model: 'sonnet', account: 'claude-2' }, verdicts: { judges: { fable: { model: 'fable-model', tool: 'claude', status: 'judged' }, later: { model: 'x', status: 'not_run' } } } };
  const who = whoDidWhat(settings, [turn('developer', 'claude', 'opus'), turn('developer', 'claude', 'opus', 'cut'), turn('reviewer', 'other', 'their-model'), turn(null, null, null, 'failed')]);
  assert.deepEqual(who.map((w) => [w.role, w.account, w.model, w.turns, w.failed]), [
    ['developer', 'claude', 'opus', 2, 1], ['reviewer', 'other', 'their-model', 1, 0], ['tdd (role not recorded)', null, null, 1, 1],
    ['simulated person', 'claude-2', 'sonnet', undefined, undefined], ['judge fable', 'claude', 'fable-model', undefined, undefined]]);
  // A plain run has no turn records: the usage its tool reported says which model it was.
  assert.deepEqual(whoDidWhat({ ai: { by_role: [{ role: 'claude-code', account: 'claude', model: 'opus', turns: 35, seconds: 405 }] } }, []).map((w) => [w.model, w.source]), [['opus', 'usage in the result file']]);
});
