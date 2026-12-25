// The person's waits and the time breakdown of a UI run (runner/lib/ui/person-waits.mjs and
// neededPersonFromEvents). The events are made up, shaped like a real roombook-move run's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeSpans, personWaitSummary, runCards, runWaits, timeBreakdown, turnTranscripts } from './lib/ui/person-waits.mjs';
import { policyInWords, STOP_CARD_RULE } from './lib/ui/person.mjs';
import { KIT_DIR, readJson } from './lib/util.mjs';
import { neededPersonFromEvents, stalledRun } from './lib/ui/ui-results.mjs';

const T0 = Date.parse('2026-12-20T00:38:03Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const ev = (s, type, payload) => ({ recorded_at: at(s), type, payload: { projectId: 'default', ...payload } });
const req = (s, step, p) => ev(s, `REQUIREMENTS.RUN.${step}`, { runId: 'req-1', workflowId: 'adl.requirements', ...p });
const turn = (s, workflowId, event) => ev(s, 'PROVIDER_RUN.TURN.STREAMED', { workflowId, turnId: 'turn-wake', event });

/** A transcript folder with one file per turn: rows of [seconds, event]. */
function transcripts(byTurn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-turns-'));
  for (const [id, rows] of Object.entries(byTurn)) fs.writeFileSync(path.join(dir, `${id}.jsonl`), rows.map(([s, event]) => JSON.stringify({ at_ms: T0 + s * 1000, event })).join('\n') + '\n');
  return dir;
}

const QUESTION = 'Work on moving bookings has stalled. The debugging step has gone 5 rounds without getting anywhere. How should I go on?';
// The run: the request; the requirements workflow asks 5 questions (17 s after it started) and,
// after the Orchestrator holds it, asks the person to approve; later a debug run stalls, the
// Orchestrator is woken and asks the person how to go on, its question tool needs a 3-minute
// approval and then closes without an answer, and the person answers in the chat; a merge gate.
const events = [
  ev(0, 'ORC.MESSAGE.SUBMITTED', { author: 'user', messageId: 'm-request', text: '# Move a booking' }),
  req(37, 'STARTED', { stage: 'assess' }),
  req(54, 'WAITING', { stage: 'ask', kind: 'question', questions: 5, waitId: 'wait-ask-1', actionKey: 'orc.resolve.ambiguity', automated: false, round: 1 }),
  ev(54, 'ORC.MESSAGE.APPENDED', { author: 'orc', kind: 'requirements', messageId: 'm-req', text: 'Tamma has 5 questions before planning (round 1).' }),
  req(98, 'ANSWERED', { stage: 'ask', waitId: 'wait-ask-1', answeredBy: 'person', choice: 'answer', answers: 5 }),
  req(141, 'WAITING', { stage: 'approve', kind: 'plan_decision', waitId: 'wait-approve', heldFor: 'orchestrator', automated: false }),
  req(161, 'WAITING', { stage: 'approve', kind: 'plan_decision', waitId: 'wait-approve', automated: false }),
  req(171, 'ANSWERED', { stage: 'approve', waitId: 'wait-approve', answeredBy: 'person', choice: 'approve' }),
  req(171, 'COMPLETED', { stage: 'approve', status: 'completed' }),
  // A requirements approval the Orchestrator settled itself: not a wait on the person.
  req(180, 'WAITING', { runId: 'req-2', stage: 'approve', kind: 'plan_decision', waitId: 'wait-approve', heldFor: 'orchestrator' }),
  req(190, 'ANSWERED', { runId: 'req-2', stage: 'approve', waitId: 'wait-approve', answeredBy: 'orchestrator', choice: 'change' }),
  // The code changes start after the requirements.
  ev(600, 'ACT.FILES.CHANGED', { files: ['/work/trees/t1/src/bookings.js'] }),
  ev(2495, 'DEVRUN.RUN.WAITING', { runId: 'dbg-1', workflowId: 'adl.debug', stage: 'hypothesize', kind: 'debug', waitId: 'wait-hypot', heldFor: 'orchestrator' }),
  turn(2504, 'orc-default:wake:w1', { type: 'user_question_requested', request_id: 'rq-stall', questions: { bytes: 741 } }),
  turn(2504, 'orc-default:wake:w1', { type: 'approval_requested', request_id: 'rq-stall', tool_name: 'AskUserQuestion', tool_use_id: 'call-ask' }),
  turn(2687, 'orc-default:wake:w1', { type: 'approval_resolved', request_id: 'rq-stall', decision: { decision: 'allow_once' }, cause: 'operator' }),
  ev(2691, 'ORC.MESSAGE.APPENDED', { author: 'orc', messageId: 'm-closed', text: 'I asked you how to go on, but the question closed without an answer.' }),
  ev(2715, 'ORC.MESSAGE.SUBMITTED', { author: 'user', messageId: 'm-reply', text: "No preference; the ticket doesn't specify that." }),
  ev(2720, 'DEVRUN.RUN.CANCELLED', { runId: 'dbg-1', workflowId: 'adl.debug' }),
  ev(3000, 'ORC.MESSAGE.SUBMITTED', { author: 'user', messageId: 'm-nudge', text: 'Any news?' }),
  ev(5000, 'WORKFLOW.RUN.WAITING', { bookmark_id: 'bm-merge', stage_id: 'merge', workflow_id: 'wf-1' }),
  ev(5000, 'TASK.GATE.OPENED', { workflow_id: 'wf-1', task_id: 'gate-merge', bookmark_id: 'bm-merge', kind: 'action', action_key: 'effect:forge.pr.merge', title: 'Merge the reviewed change into main?' }),
  ev(5064, 'TASK.GATE.RESOLVED', { workflow_id: 'wf-1', task_id: 'gate-merge', status: 'accept' }),
];
const turnsDir = transcripts({
  'turn-wake': [
    [2500, { type: 'turn_started', workflow_id: 'orc-default:wake:w1' }],
    [2504, { type: 'tool_call_started', call_id: 'call-ask', name: 'AskUserQuestion' }],
    [2504, { type: 'user_question_requested', request_id: 'rq-stall', questions: [{ question: QUESTION, header: 'Next step', options: [] }] }],
    [2504, { type: 'approval_requested', request_id: 'rq-stall', tool_use_id: 'call-ask', tool_name: 'AskUserQuestion' }],
    [2687, { type: 'approval_resolved', request_id: 'rq-stall', decision: { decision: 'allow_once' } }],
    [2687, { type: 'tool_call_completed', call_id: 'call-ask', is_error: false, output: 'The user did not answer the questions.' }],
    [2691, { type: 'turn_finished' }],
  ],
});
const run = () =>
  neededPersonFromEvents(events, { workflowId: 'wf-1', projectId: 'default', task: { id: 'roombook-move', ambiguity: { question: 'x' } }, runId: 'r1', worktreesDir: '/work/trees', turns: turnTranscripts(turnsDir) }, []);
const byKind = (out, kind) => out.list.filter((e) => e.kind === kind);

test('runWaits: a held wait is the person\'s only once released to them; one the Orchestrator answered is not the person\'s', () => {
  const w = runWaits(events, { projectId: 'default' });
  assert.deepEqual(w.map((x) => [x.family, x.stage, x.kind, x.person_from, x.answered_at, x.choice]), [
    ['requirements', 'ask', 'question', at(54), at(98), 'answer'],
    ['requirements', 'approve', 'plan_decision', at(161), at(171), 'approve'],
  ]);
  assert.equal(w[0].questions, 5);
  assert.deepEqual(runWaits([req(1, 'WAITING', { waitId: 'a', automated: true }), req(2, 'ANSWERED', { waitId: 'a', answeredBy: 'person' })]), [], 'an automated wait is not the person\'s');
  assert.deepEqual(runWaits([req(1, 'WAITING', { waitId: 'a' }), req(2, 'CANCELLED', {}), req(3, 'ANSWERED', { waitId: 'a', answeredBy: 'person' })]), [], 'a cancelled run closes its waits');
});

test('neededPersonFromEvents: the requirements questions and approvals are waits on the person, asked before building', () => {
  const out = run();
  const [q] = byKind(out, 'requirements_question');
  assert.equal(q.at, at(54));
  assert.equal(q.questions, 5);
  assert.equal(q.waited_s, 44);
  assert.equal(q.asked_by, 'workflow');
  assert.equal(q.prompted, true);
  assert.equal(q.before_building, true);
  assert.equal(q.stage, 'ask');
  const approvals = byKind(out, 'requirements_approval');
  assert.equal(approvals.length, 1, 'the approval the Orchestrator settled is left out');
  assert.equal(approvals[0].waited_s, 10, 'timed from when it was released to the person, not from when the Orchestrator held it');
  assert.equal(out.person_waits.first_question.kind, 'requirements_question');
  assert.equal(out.person_waits.first_question.after_request_s, 54);
  assert.equal(out.person_waits.first_question.before_building, true);
});

test('neededPersonFromEvents: the Orchestrator\'s question about a stalled run is a stall question, and the chat reply answers it', () => {
  const out = run();
  const [stall] = byKind(out, 'stall_question');
  assert.ok(stall, 'a stall question');
  assert.equal(byKind(out, 'question').length + byKind(out, 'clarification').length, 0, 'not a requirements or clarification question');
  assert.equal(stall.title, QUESTION, 'the full text, from the turn transcript');
  assert.equal(stall.asked_by, 'orchestrator');
  assert.equal(stall.about_ambiguity, false);
  assert.equal(stall.before_building, false, 'asked after the code changed');
  assert.deepEqual(stall.stalled_run, { kind: 'debug', run_id: 'dbg-1', wait_id: 'wait-hypot', stage: 'hypothesize' });
  assert.equal(stall.waited_s, 211, 'from the question to the chat answer');
  const [approval] = byKind(out, 'tool_approval');
  assert.equal(approval.waited_s, 183, 'the question tool\'s approval is timed');
  assert.equal(approval.stage, 'orchestrator');
  const [answer] = byKind(out, 'answer');
  assert.equal(answer.at, at(2715));
  assert.equal(answer.answers_n, stall.n);
  assert.match(answer.answer, /No preference/);
  const nudges = byKind(out, 'nudge');
  assert.deepEqual(nudges.map((n) => n.at), [at(3000)], 'only the message that answered nothing is a nudge');
});

test('neededPersonFromEvents: every wait is timed, and the total counts a tool approval inside a question once', () => {
  const out = run();
  const [merge] = byKind(out, 'merge');
  assert.equal(merge.waited_s, 64);
  assert.equal(merge.stage, 'merge', 'the gate\'s stage, from the workflow wait with its bookmark');
  // 44 + 10 + 211 (the 183 s approval lies inside it) + 64
  assert.equal(out.person_waits.total_s, 329);
  assert.equal(out.person_waits.by_kind_s.tool_approval, 183);
  assert.equal(out.person_waits.untimed, 0);
});

test('stalledRun: only dev runs or escalations waiting on the Orchestrator make a stall question', () => {
  assert.deepEqual(stalledRun([{ kind: 'devrun', runId: 'cod-1', waitId: 'w', runKind: 'coding', stage: 'tdd' }]), { kind: 'coding', run_id: 'cod-1', wait_id: 'w', stage: 'tdd' });
  assert.equal(stalledRun([{ kind: 'devrun', runId: 'd' }, { kind: 'req', runId: 'r' }]), null, 'a requirements wait open: a relayed workflow question');
  assert.equal(stalledRun([]), null);
});

test('timeBreakdown: each turn splits into model, tool and person-wait time, by the stage the app recorded', () => {
  const dir = transcripts({
    'turn-a': [
      [0, { type: 'turn_started', workflow_id: 'wf-1' }],
      [10, { type: 'tool_call_started', call_id: 'c1' }],
      [30, { type: 'tool_call_completed', call_id: 'c1' }],
      [100, { type: 'turn_finished' }],
    ],
    'turn-o': [
      [200, { type: 'turn_started', workflow_id: 'orc-default:wake:x' }],
      [210, { type: 'tool_call_started', call_id: 'ask' }],
      [250, { type: 'tool_call_completed', call_id: 'ask' }],
      [260, { type: 'turn_finished' }],
    ],
    'turn-r': [
      [300, { type: 'turn_started', workflow_id: 'wf-1:premerge-ask:review' }],
      [310, { type: 'turn_finished' }],
    ],
    'turn-p': [
      [50, { type: 'turn_started', workflow_id: 'wf-1' }],
      [80, { type: 'turn_finished' }],
    ],
  });
  const evs = [ev(0, 'WORKFLOW.INPUTS.RECORDED', { turn_id: 'turn-a', stage_id: 'implement' }), ev(0, 'WORKFLOW.INPUTS.RECORDED', { turn_id: 'turn-p', stage_id: 'investigation' })];
  // A question in the Orchestrator's turn, waiting on the person from 210 s to 245 s; a gate wait between turns.
  const waits = [
    { kind: 'stall_question', stage: 'orchestrator', wait_started_at: at(210), wait_ended_at: at(245) },
    { kind: 'merge', stage: 'merge', wait_started_at: at(400), wait_ended_at: at(460) },
  ];
  const b = timeBreakdown({ events: evs, turns: turnTranscripts(dir), waits, from: at(0), to: at(500) });
  const s = Object.fromEntries(b.by_stage.map((x) => [x.stage, x]));
  assert.deepEqual(s.implement, { stage: 'implement', turns: 1, model_s: 80, tool_s: 20, person_wait_s: 0 });
  assert.deepEqual(s.orchestrator, { stage: 'orchestrator', turns: 1, model_s: 20, tool_s: 5, person_wait_s: 35 }, 'the tool call\'s time waiting on the person is the person\'s');
  assert.equal(s['premerge-ask'].model_s, 10, 'a stage from the workflow id');
  assert.equal(s.investigation.model_s, 30);
  assert.deepEqual(s.merge, { stage: 'merge', turns: 0, model_s: 0, tool_s: 0, person_wait_s: 60 });
  assert.deepEqual(b.agent_time, { model_s: 140, tool_s: 25, turns: 4 }, 'turns side by side add up');
  assert.equal(b.person_wait_s, 95);
  // Wall clock 0-500: turns cover 0-100, 200-260, 300-310 (170 s); the person waits 35 + 60 s, the
  // 35 s inside a turn; so agents alone 135 s, neither 500 - 170 - 60 = 270 s.
  assert.deepEqual(b.wall_clock, { wall_s: 500, person_wait_s: 95, agents_working_s: 135, neither_s: 270 });
});

test('mergeSpans and personWaitSummary: overlapping waits count once', () => {
  assert.deepEqual(mergeSpans([[5, 10], [0, 3], [2, 6], [20, 20]]), [[0, 10]]);
  const list = [
    { n: 1, kind: 'question', at: at(10), wait_started_at: at(10), wait_ended_at: at(70), before_building: false, asked_by: 'agent' },
    { n: 2, kind: 'tool_approval', at: at(10), wait_started_at: at(10), wait_ended_at: at(40) },
    { n: 3, kind: 'nudge', at: at(80) },
  ];
  const s = personWaitSummary(list, { requestAt: at(0) });
  assert.equal(s.total_s, 60);
  assert.deepEqual(s.by_kind_s, { question: 60, tool_approval: 30 });
  assert.equal(s.untimed, 0, 'a nudge is not a wait');
  assert.deepEqual(s.first_question, { n: 1, kind: 'question', at: at(10), after_request_s: 10, before_building: false, asked_by: 'agent' });
});

test("a run's question repeated in the chat and answered on the run's card ends there, not at the next chat message", () => {
  const repeated = [
    ev(0, 'ORC.MESSAGE.SUBMITTED', { author: 'user', messageId: 'm-request', text: '# Move a booking' }),
    req(54, 'WAITING', { stage: 'ask', kind: 'question', questions: 2, waitId: 'w1', round: 1 }),
    ev(56, 'ORC.MESSAGE.APPENDED', { author: 'orc', messageId: 'm-q', asks: true, text: 'Which meetings should move?' }),
    req(98, 'ANSWERED', { stage: 'ask', waitId: 'w1', answeredBy: 'person', choice: 'answer', answers: 2 }),
    ev(273, 'ORC.MESSAGE.SUBMITTED', { author: 'user', messageId: 'm-later', text: 'Any news?' }),
  ];
  const out = neededPersonFromEvents(repeated, { workflowId: 'wf-1', projectId: 'default' }, []);
  const q = out.list.find((e) => e.kind === 'question' || e.kind === 'clarification');
  assert.equal(q.waited_s, 42);
  assert.equal(q.answer, "answered on the run's own card");
  assert.equal(out.list.filter((e) => e.kind === 'nudge').length, 1);
});

test('run cards: counted per reason with the time Tamma waited; what the Orchestrator held or answered itself is not', () => {
  const dev = (s, step, p) => ev(s, `DEVRUN.RUN.${step}`, { runId: 'dev-1', kind: 'coding', stage: 'implement', ...p });
  const log = [
    dev(0, 'WAITING', { waitId: 'a', reasonCode: 'repeating', heldFor: 'orchestrator' }),
    dev(30, 'WAITING', { waitId: 'a', reasonCode: 'repeating', askedBy: 'orchestrator' }),
    dev(40, 'WAITING', { waitId: 'a', reasonCode: 'repeating' }), // said again after a failed call
    dev(50, 'WAITING', { runId: 'dev-2', waitId: 'b', reasonCode: 'missing_tool' }),
    dev(90, 'ANSWERED', { waitId: 'a', answeredBy: 'person', choice: 'more_info' }),
    dev(110, 'ANSWERED', { runId: 'dev-2', waitId: 'b', answeredBy: 'person', choice: 'abort' }),
    dev(200, 'WAITING', { waitId: 'c', reasonCode: 'needs_debug', heldFor: 'orchestrator' }),
    dev(210, 'ANSWERED', { waitId: 'c', answeredBy: 'orchestrator', choice: 'proceed' }),
    dev(300, 'WAITING', { waitId: 'd' }),
    dev(320, 'CANCELLED', {}),
  ];
  const c = runCards(log, { projectId: 'default', escalations: [{ kind: 'escalation', at: at(400), wait_started_at: at(400), wait_ended_at: at(410), answered_by: 'person', answer: 'request_revision' }] });
  assert.equal(c.shown, 4);
  assert.equal(c.waited_s, 80 + 20 + 10, 'side by side waits count once');
  assert.deepEqual(c.by_reason, {
    repeating: { shown: 1, answered: 1, waited_s: 60, choices: { more_info: 1 } },
    missing_tool: { shown: 1, answered: 1, waited_s: 60, choices: { abort: 1 } },
    question: { shown: 1, answered: 0, waited_s: 20, choices: {} },
    stopped_run: { shown: 1, answered: 1, waited_s: 10, choices: { request_revision: 1 } },
  });
});

test('the person gets the card rules: edited tests are approved only when the request asks for the change', () => {
  assert.match(STOP_CARD_RULE, /"Approve the change to the tests" only when .* your request asks for exactly that/);
  assert.match(STOP_CARD_RULE, /Otherwise, or when you can't tell, choose "Restore the tests and try again"/);
  assert.match(STOP_CARD_RULE, /the choice that stops it is one of the card's choices, labelled "Cancel" or "Stop this run"\. Press it by its ref or its exact label/);
  assert.match(STOP_CARD_RULE, /The "Cancel" at the top of the card.* stays off limits/);
  const words = policyInWords(readJson(path.join(KIT_DIR, 'config', 'policy.json')), { id: 't', hidden: {} }, { project: '/p', worktrees: '/w' });
  assert.ok(words.includes(STOP_CARD_RULE));
  assert.match(words, /send the one word "approve" as the whole message/);
  assert.match(words, /not waiting for your approval or an answer \(or asks again whether to start after you approved\), say exactly "Yes, go ahead/);
});

test('a hand-off to debugging is no card; a halted run ends its card', () => {
  const e = (s, type, p) => ev(s, `DEVRUN.${type}`, { runId: 'cod-1', kind: 'coding', stage: 'tdd', waitId: 'w1', ...p });
  // 0.1.70, 23 Dec 15:58:01 to 16:20:55: 23 minutes of debugging, nothing asked.
  const wait = e(0, 'RUN.WAITING', { reasonCode: 'needs_debug' });
  assert.equal(runCards([wait, e(0, 'HANDOFF.STARTED', {}), e(1374, 'RUN.ANSWERED', { answeredBy: 'debug_handoff' })]).shown, 0);
  assert.equal(runCards([wait, e(1374, 'RUN.ANSWERED', { answeredBy: 'debug_handoff' })]).shown, 0);
  assert.equal(runCards([wait, e(0, 'HANDOFF.STARTED', {}), e(60, 'RUN.STEPPED', {})]).shown, 0, 'still debugging when the log ends');
  assert.deepEqual(runCards([e(0, 'RUN.WAITING', { reasonCode: 'repeating' }), e(20, 'RUN.HALTED', {}), e(90, 'RUN.STEPPED', {})]).by_reason.repeating, { shown: 1, answered: 0, waited_s: 20, choices: {} });
});

test("a stopped run's card counts when nobody answered it, and is the person's only when the person answered", () => {
  const gate = (s, step, id, p) => ev(s, `TASK.GATE.${step}`, { task_id: id, workflow_id: 'wf-1', kind: 'escalation', title: 'Stopped', ...p });
  const out = neededPersonFromEvents([
    ev(0, 'ORC.MESSAGE.SUBMITTED', { author: 'user', projectId: 'default', text: 'go', messageId: 'm1' }),
    gate(10, 'OPENED', 't1'), gate(15, 'RESOLVED', 't1', { status: 'request_revision' }),
    gate(20, 'OPENED', 't2'), gate(30, 'RESOLVED', 't2', { status: 'request_revision', answered_by: 'orchestrator' }),
    gate(40, 'OPENED', 't3'), ev(100, 'WORKFLOW.RUN.WAITING', { workflow_id: 'wf-1' }),
  ], { workflowId: 'wf-1', projectId: 'default', task: { id: 't' }, runId: 'r', judgments: [] });
  assert.deepEqual(out.run_cards.by_reason, { stopped_run: { shown: 3, answered: 1, waited_s: 75, choices: { request_revision: 1 } } });
  assert.deepEqual(out.list.map((e) => [e.answered_by, e.waited_s]), [[undefined, 5], ['orchestrator', undefined]]);
});

test("a card for edited tests is counted under the app's own reason", () => {
  const e = (s, step, p) => ev(s, `DEVRUN.RUN.${step}`, { runId: 'cod-1', kind: 'coding', stage: 'tdd', waitId: 'wait-green-1', ...p });
  const c = runCards([e(0, 'WAITING', { reasonCode: 'red_tests_edited' }), e(25, 'ANSWERED', { answeredBy: 'person', choice: 'restore_red_tests' })]);
  assert.deepEqual(c.by_reason, { red_tests_edited: { shown: 1, answered: 1, waited_s: 25, choices: { restore_red_tests: 1 } } });
});
