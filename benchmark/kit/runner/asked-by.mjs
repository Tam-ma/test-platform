#!/usr/bin/env node
// "Asked by": where each clarifying question and each engineering step (plan, review, tests) came
// from in a finished run. Read-only: it reads the run's results file, its saved app events and,
// for Tamma runs, the run folder's workflows.sqlite (opened immutable, after the run ended).
//
//   node runner/asked-by.mjs <results file or folder> [...more] [--out <file.json>]
//
// The Claude Code, Codex and Antigravity baselines (setup 0) have no workflow: every question there is the
// model's own.
//
// Sources:
//   workflow      a workflow stage asked or did it: the requirements stage (v0.1.24+: assess -> ask
//                 -> incorporate -> write -> approve, REQUIREMENTS.* events, requirements_runs /
//                 requirements_data in workflows.sqlite), the ambiguity check (ambiguity-assessment),
//                 the clarification gate (open_clarification), a plan / review / test-spec stage.
//   orchestrator  the Orchestrator asked in its chat, or through its own ask tool, with no workflow
//                 check behind the question. "orchestrator (relaying the workflow)" when a workflow
//                 check had raised that topic first.
//   agent_own     a model asked on its own in the middle of a step: a stage agent's ask tool in a
//                 Tamma run, or Claude Code in the baseline (setup 0 has no workflow at all).
//
// Which questions "mattered": a question counts as hitting one of the task's open questions when
// it matches that topic's keywords below. This is a keyword check, not a judgement; the question
// texts are kept so a person can check it.
//
// pass_by_llm_initiative: the kit checks passed, and every question that hit an open question
// came from agent_own.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, writeJson } from './lib/util.mjs';
import {
  hasQuestionObservationEvidence,
  linkJudgmentsToRunLists,
  matchJudgmentsGlobally,
  questionSentences,
  readQuestionJudgments,
  summarizeRunAmbiguity,
} from './lib/ambiguity.mjs';
import { queryStore } from './lib/store-read.mjs';
import { passed } from './lib/limits.mjs';

const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const clip = (s, k = 300) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, k);

function sqliteJson(db, sql) {
  // A copy with its WAL: immutable=1 missed the newest writes (lib/store-read.mjs).
  return queryStore(db, sql);
}

/** Every string under a key that names a question or a prompt, anywhere in a JSON value. */
function questionStrings(v, out = []) {
  if (Array.isArray(v)) for (const x of v) questionStrings(x, out);
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'string' && /^(question|prompt|text|title)$/i.test(k)) out.push(x);
      else questionStrings(x, out);
    }
  }
  return out;
}

/** Claude Code baseline (setup 0) or daemon/UI record without events: build detailed attribution directly from combined assignments. */
function analyzeBaseline(r, { linkedExchanges = null, linkedNeeded = [] } = {}) {
  const exchanges = (linkedExchanges || []).filter(
    (x) => x && x.action !== 'end' && (x.kind === 'clarification' || x.kind === 'question'),
  );
  const items = [];
  for (const x of exchanges) {
    const said = x.claude_said ?? x.agent_said ?? '';
    const who = { codex: 'Codex', antigravity: 'Antigravity' }[r.setup?.agent] ?? 'Claude Code';
    const qs = questionSentences(said);
    items.push({
      source: 'agent_own',
      who,
      at: x.at,
      after_call: x.after_call ?? null,
      before_building: typeof x.before_building === 'boolean' ? x.before_building : null,
      prompted: x.prompted === true,
      about_ambiguity: typeof x.about_ambiguity === 'boolean' ? x.about_ambiguity : null,
      judgment_reason: clip(x.reason ?? '', 200),
      text: clip(qs.join(' ') || said, 400),
      answered: Boolean(x.person_said),
    });
  }
  // If there are needed_person questions (e.g., daemon/UI record without saved events file),
  // include them directly from the combined assignments as well.
  for (const np of linkedNeeded || []) {
    if (!np || np.action === 'end' || (np.kind !== 'clarification' && np.kind !== 'question')) continue;
    const isWf = np.prompted === true || np.asked_by === 'workflow';
    const src = isWf ? 'workflow' : np.asked_by === 'orchestrator' ? 'orchestrator' : 'agent_own';
    items.push({
      source: src,
      who: isWf ? 'workflow' : np.asked_by === 'orchestrator' ? 'Orchestrator' : 'stage agent',
      at: np.at ?? null,
      before_building: typeof np.before_building === 'boolean' ? np.before_building : null,
      prompted: Boolean(isWf),
      about_ambiguity: typeof np.about_ambiguity === 'boolean' ? np.about_ambiguity : null,
      judgment_reason: clip(np.judgment_reason ?? '', 200),
      text: clip(np.title ?? '', 400),
      answered: Boolean(np.answer),
    });
  }
  return {
    questions: items,
    steps: { plan: 'agent_own (no workflow)', review: 'agent_own (no workflow)', tests: 'agent_own (no workflow)' },
  };
}

/** Tamma run: events + workflows.sqlite + combined judgment assignments. */
function analyzeTamma(r, { linkedNeeded = [], savedJudgments = [], usedJudgmentIndices = new Set() } = {}) {
  const evPath = r.artifacts?.events;
  const events = evPath && fs.existsSync(evPath) ? (() => { const e = JSON.parse(fs.readFileSync(evPath, 'utf8')); return Array.isArray(e) ? e : e.events || []; })() : [];
  const db = r.artifacts?.data_folder ? path.join(r.artifacts.data_folder, 'workflows', 'workflows.sqlite') : null;
  const haveDb = Boolean(db && fs.existsSync(db));
  const problems = [];
  if (!events.length) problems.push(`no app events at ${evPath}`);
  if (!haveDb) problems.push(`no workflows.sqlite at ${db}`);

  const items = [];

  // 1. Workflow checks (sqlite): the ambiguity stage's findings, the clarification gate.
  const wfRows = [];
  let docs = [], runs = [], bookmarks = [], tasks = [];
  if (haveDb) {
    try {
      docs = sqliteJson(db, 'select document_id, document_type, workflow_id, state, created_at, envelope from documents order by ord');
      runs = sqliteJson(db, 'select workflow_id, stage_id, document_type, phase, round, outcome, created_at from lifecycle_runs order by created_at');
      bookmarks = sqliteJson(db, 'select bookmark_id, workflow_id, gate, request, response, opened_at, closed_at from bookmarks order by opened_at');
      tasks = sqliteJson(db, 'select task_id, kind, workflow_id, title, summary, response, resolved_by, created_at from tasks order by created_at');
      wfRows.push(...sqliteJson(db, 'select workflow_id, definition_id from workflows'));
    } catch (err) {
      problems.push(String(err.message));
    }
  }
  const ambiguity = [];
  for (const d of docs.filter((x) => x.document_type === 'ambiguity-assessment')) {
    const body = JSON.parse(d.envelope).body || {};
    const list = (body.ambiguities || []).map((a) => ({ text: clip(a.description, 300), impact: a.impact ?? null }));
    ambiguity.push({ workflow_id: d.workflow_id, state: d.state, score: n(body.score), threshold: n(body.threshold), recommendation: body.recommendation ?? null, found: list });
    for (const a of list) items.push({ source: 'workflow', who: 'ambiguity stage (analyst)', kind: 'found', asked: false, at: d.created_at, text: a.text, about_ambiguity: null, note: `recommendation ${body.recommendation ?? '?'} (score ${body.score ?? '?'}, threshold ${body.threshold ?? '?'})` });
  }
  for (const d of docs.filter((x) => x.document_type === 'clarification')) {
    const body = JSON.parse(d.envelope).body || {};
    for (const q of body.questions || []) {
      const text = q.prompt ?? q.question ?? JSON.stringify(q);
      items.push({
        source: 'workflow',
        who: 'clarification stage',
        kind: 'asked',
        asked: true,
        at: d.created_at,
        text: clip(text),
        about_ambiguity: null,
        judgment_reason: '',
        answered: Boolean(body.resolution),
        _matchMeta: { question_id: q.id ?? q.questionId, workflow_id: d.workflow_id, text },
      });
    }
  }
  for (const b of bookmarks.filter((x) => x.gate === 'clarification')) {
    let req = {};
    try { req = JSON.parse(b.request); } catch { /* kept as text */ }
    const qs = questionStrings(req);
    const text = qs.join(' | ') || clip(b.request, 400);
    if (docs.some((d) => d.document_type === 'clarification' && d.workflow_id === b.workflow_id)) continue;
    items.push({
      source: 'workflow',
      who: 'clarification gate',
      kind: 'asked',
      asked: true,
      at: b.opened_at,
      text: clip(text, 400),
      about_ambiguity: null,
      judgment_reason: '',
      answered: Boolean(b.response),
      _matchMeta: { workflow_id: b.workflow_id, text },
    });
  }
  const clarEvents = events.filter((e) => e.type === 'WORKFLOW.CLARIFICATION.REQUESTED');

  // The requirements stage (v0.1.24+): every work start goes through it first.
  const requirements = [];
  let reqTables = false;
  if (haveDb) {
    try {
      reqTables = sqliteJson(db, "select count(*) as n from sqlite_master where type='table' and name='requirements_runs'")[0]?.n > 0;
      if (reqTables) {
        const rr = sqliteJson(db, 'select r.run_id, r.workflow_id, r.work_workflow_id, r.engine, r.origin, r.status, r.stage, r.round, r.max_rounds, r.assumed, r.answered_by, r.outcome_code, r.started_at_ms, d.questions, d.answers, d.document, d.assumption_reason from requirements_runs r left join requirements_data d on d.run_id = r.run_id order by r.started_at_ms');
        for (const x of rr) {
          let qs = [];
          let ans = [];
          try { qs = JSON.parse(x.questions || '[]'); } catch { qs = []; }
          try { ans = JSON.parse(x.answers || '[]'); } catch { ans = []; }
          const at = new Date(Number(x.started_at_ms)).toISOString();
          for (const q of qs) {
            const text = typeof q === 'string' ? q : questionStrings(q).join(' | ') || JSON.stringify(q);
            items.push({
              source: 'workflow',
              who: 'requirements stage (product_owner)',
              kind: 'asked',
              asked: true,
              at,
              text: clip(text),
              about_ambiguity: null,
              judgment_reason: '',
              answered: ans.length > 0,
              _matchMeta: { question_id: typeof q === 'object' ? q?.id : null, workflow_id: x.workflow_id, text },
            });
          }
          requirements.push({ run_id: x.run_id, work_workflow_id: x.work_workflow_id, engine: x.engine, origin: x.origin, status: x.status, stage: x.stage, rounds: x.round, max_rounds: x.max_rounds, questions: qs.length, answers: ans.length, assumed: Boolean(x.assumed), assumption_reason: clip(x.assumption_reason, 300) || null, answered_by: x.answered_by, outcome: x.outcome_code, document: Boolean(x.document) });
        }
      }
    } catch (err) {
      problems.push(`requirements tables: ${err.message}`);
    }
  }
  const reqEvents = {};
  for (const e of events.filter((x) => String(x.type).startsWith('REQUIREMENTS.'))) reqEvents[e.type] = (reqEvents[e.type] || 0) + 1;

  // Match sqlite-only items ONLY against judgments not already assigned in the combined run lists.
  const remainingJudgments = savedJudgments.filter((_, idx) => !usedJudgmentIndices.has(idx));
  const taskSlug = r.task?.slug ?? r.task?.id ?? null;
  const runId = r.run_id ?? null;
  const matchIndices = [];
  const matchInputs = [];
  for (let i = 0; i < items.length; i++) {
    if (!items[i]._matchMeta) continue;
    matchIndices.push(i);
    matchInputs.push({ ...items[i]._matchMeta, task_slug: taskSlug, run_id: runId });
  }
  const { matched, conflicted } = matchJudgmentsGlobally(matchInputs, remainingJudgments, { taskSlug, runId, workflowId: r.workflow?.id ?? null });
  for (let qIdx = 0; qIdx < matchIndices.length; qIdx++) {
    const item = items[matchIndices[qIdx]];
    const j = conflicted.has(qIdx) ? null : (matched.get(qIdx) ?? null);
    item.about_ambiguity = conflicted.has(qIdx) ? null : (typeof j?.about_ambiguity === 'boolean' ? j.about_ambiguity : null);
    item.judgment_reason = conflicted.has(qIdx) ? '' : clip(j?.reason ?? '', 200);
    delete item._matchMeta;
  }

  // 2. Recorded needed_person questions directly from the combined assignments.
  for (const np of linkedNeeded || []) {
    if (!np || np.action === 'end' || (np.kind !== 'clarification' && np.kind !== 'question')) continue;
    const isWf = np.prompted === true || np.asked_by === 'workflow';
    const src = isWf ? 'workflow' : np.asked_by === 'orchestrator' ? 'orchestrator' : 'agent_own';
    items.push({
      source: src,
      who: isWf ? 'workflow' : np.asked_by === 'orchestrator' ? 'Orchestrator' : 'stage agent',
      kind: 'asked',
      asked: true,
      at: np.at ?? null,
      before_building: typeof np.before_building === 'boolean' ? np.before_building : null,
      text: clip(np.title ?? ''),
      about_ambiguity: typeof np.about_ambiguity === 'boolean' ? np.about_ambiguity : null,
      judgment_reason: clip(np.judgment_reason ?? '', 200),
      relayed: isWf,
    });
  }

  // Did the person's answer reach the work, and how?
  const clarAnswer = String(r.task?.clarification_answer ?? '').slice(0, 50);
  const answeredInChat = events.some((e) => e.type === 'ORC.MESSAGE.SUBMITTED' && e.payload?.author === 'user' && clarAnswer && String(e.payload.text ?? '').includes(clarAnswer.slice(0, 40)));
  const answeredAtGate = tasks.some((t) => t.kind === 'clarification' && t.response) || bookmarks.some((b) => b.gate === 'clarification' && b.response);
  const answeredAtRequirements = requirements.some((x) => x.answers > 0);

  // Steps: plan, review, tests. A step done by a workflow stage leaves a lifecycle run and a document.
  const byStage = (re) => runs.filter((x) => re.test(x.stage_id));
  const docRoles = (type) => [...new Set(docs.filter((d) => d.document_type === type).map((d) => { const pr = JSON.parse(d.envelope).producer || {}; return `${pr.role ?? '?'}:${pr.action ?? '?'}`; }))];
  const reviewerModels = [...new Set(events.filter((e) => e.type === 'PROVIDER_RUN.ROLE.RESOLVED' && e.payload?.role === 'reviewer').map((e) => e.payload.model))];
  const planRuns = byStage(/^plan/);
  const diffReviews = byStage(/^diff_review/);
  const testSpecs = byStage(/^test_spec/);
  const planReviews = docs.filter((d) => d.document_type === 'review' && JSON.parse(d.envelope).body?.subject?.kind === 'document');
  const testFiles = (r.diff?.files || []).filter((f) => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/i.test(f.file)).map((f) => f.file);
  const orcDirect = {};
  for (const e of events.filter((x) => x.type === 'DECISION.AUDIT.MADE' && String(x.payload?.runId ?? '').startsWith('orc-') && x.payload?.outcome === 'proceed')) orcDirect[e.payload.actionId] = (orcDirect[e.payload.actionId] || 0) + 1;
  const wfStarted = events.filter((e) => e.type === 'WORKFLOW.RUN.STARTED').map((e) => {
    const viaOrc = events.find((x) => x.type === 'ORC.TOOL.COMPLETED' && x.payload?.tool === 'workflow.start' && x.payload?.workflowId === e.payload.workflow_id);
    const by = String(e.payload.started_by ?? '').startsWith('orc:') ? 'Orchestrator' : viaOrc?.payload?.proposalId ? 'Orchestrator (proposal the person approved)' : 'the app';
    return { definition: e.payload.definition_id, by, at: e.recorded_at };
  });
  const steps = {
    workflows_started: wfStarted,
    requirements: requirements.length
      ? `workflow (requirements stage: ${requirements.map((x) => `${x.status}, ${x.rounds} round(s), ${x.questions} question(s)${x.assumed ? ', proceeded on assumptions' : ''}${x.document ? ', document written' : ''}`).join('; ')})`
      : reqTables ? 'none ran (the requirements tables exist, no run)' : 'not in this app version',
    plan: planRuns.length ? `workflow (plan stage, ${docRoles('plan').join(', ') || 'planner'}; ${planRuns.length} run(s))` : 'none by a workflow',
    review: [
      planReviews.length ? `workflow (plan review, ${planReviews.length})` : null,
      diffReviews.length ? `workflow (diff review, ${diffReviews.length} round(s), reviewer ${reviewerModels.join('/') || '?'})` : null,
    ].filter(Boolean).join('; ') || 'none by a workflow',
    tests: [
      testSpecs.length ? `workflow (test-spec stage, ${docRoles('test-spec').join(', ') || 'tester'})` : null,
      testFiles.length ? `test files changed: ${testFiles.join(', ')}` : 'no test files changed',
    ].filter(Boolean).join('; '),
    orchestrator_direct_actions: orcDirect,
  };

  return {
    problems,
    workflows: wfRows,
    ambiguity_checks: ambiguity,
    clarification_requested_events: clarEvents.length,
    questions: items,
    answer_reached_work: answeredAtRequirements ? 'requirements stage' : answeredAtGate ? 'clarification gate' : answeredInChat ? 'chat' : 'no',
    requirements: { tables: reqTables, runs: requirements, events: reqEvents },
    steps,
  };
}

export function askedBy(r) {
  const taskId = r.task?.id;
  const taskSlug = r.task?.slug ?? taskId ?? null;
  const runId = r.run_id ?? null;
  const savedJudgments = readQuestionJudgments(r.question_judgments ?? r.artifacts?.question_judgments);
  // Match the COMBINED sequence ONCE up front, then build both the detailed attribution and the
  // summary from those exact same assignments so they can never disagree or double-credit a judgment.
  const { neededPersonList: linkedNeeded, personExchanges: linkedExchanges, usedJudgmentIndices } = linkJudgmentsToRunLists({
    neededPersonList: r.needed_person?.list ?? [],
    personExchanges: r.person_exchanges ?? null,
    judgments: savedJudgments,
    taskSlug,
    runId,
    workflowId: r.workflow?.id ?? null,
  });
  const isTamma = r.setup?.id !== 0 && Boolean(r.artifacts?.data_folder || r.artifacts?.events);
  const a = isTamma
    ? analyzeTamma(r, { linkedNeeded, savedJudgments, usedJudgmentIndices })
    : analyzeBaseline(r, { linkedExchanges, linkedNeeded });
  const asked = a.questions.filter((q) => q.asked !== false);
  const ambHits = asked.filter((q) => q.about_ambiguity === true);
  const mattered = [...new Set(ambHits.map((q) => q.source))];
  const pass = passed(r); // the kit's checks pass and the result was on time
  const ambSummary = summarizeRunAmbiguity({
    hasAmbiguity: taskId !== 'sheet-ops',
    personExchanges: linkedExchanges,
    neededPersonList: linkedNeeded,
    hasEvidence: hasQuestionObservationEvidence(r),
  });
  const askedBeforeBuilding = ambSummary.asked_before_building;
  const label = (s) => ({ workflow: 'workflow', orchestrator: 'Orchestrator', agent_own: 'agent on its own' })[s] ?? s;
  const askedByColumn = !asked.length
    ? (a.questions.length ? 'none asked (workflow found some, did not ask)' : 'none asked')
    : [...new Set(asked.map((q) => q.who))].join(' + ') + (mattered.length ? `; ambiguity hit by: ${mattered.map(label).join(' + ')}` : '; no ambiguity hit');
  return {
    file: null,
    run: r.run_id ?? null,
    task: taskId,
    setup: isTamma ? 'tamma' : 'claude_code',
    model: r.orchestrator?.model ?? null,
    kit_pass: pass,
    asked_before_building: askedBeforeBuilding,
    asked_by: askedByColumn,
    open_questions: ambHits.map((q) => ({ source: q.source, at: q.at, text: q.text, reason: q.judgment_reason ?? '' })),
    open_questions_hit: `${ambHits.length}/${asked.length}`,
    pass_by_llm_initiative: pass && askedBeforeBuilding === true,
    ...a,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const inputs = (args._ || []).map((p) => path.resolve(String(p)));
  const files = inputs.flatMap((p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((x) => /^s\d+__.*\.json$/.test(x) && !x.endsWith('.timeline.json')).sort().map((x) => path.join(p, x)) : [p]));
  const rows = [];
  for (const f of files) {
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    const row = { ...askedBy(r), file: f };
    rows.push(row);
    console.log(`${path.basename(f)}: ${row.kit_pass ? 'pass' : 'fail'} | asked by: ${row.asked_by} | open questions hit ${row.open_questions_hit}${row.pass_by_llm_initiative ? ' | pass_by_llm_initiative' : ''}${row.problems?.length ? ` | problems: ${row.problems.join('; ')}` : ''}`);
  }
  if (args.out) writeJson(path.resolve(String(args.out)), { at: new Date().toISOString(), rows });
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
