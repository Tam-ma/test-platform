// Turns what happened in a UI run into the results file's extra fields: the times the app
// needed the person (from the app's own events plus the person's terminal use), the person's
// actions, the UI defects, and the timeline file (every tool call, plus the app's events).
import fs from 'node:fs';
import {
  createWorkflowWaitTracker,
  firstCodeChangeAt,
  isTimestampBefore,
  matchJudgmentsGlobally,
  questionSentences,
  questionTextHash,
  readQuestionJudgments,
  taskHasAmbiguity,
} from '../ambiguity.mjs';
import { mask } from '../util.mjs';

const ACTION_TOOLS = new Set(['launch_app', 'move', 'hover', 'click', 'double_click', 'right_click', 'type', 'key', 'scroll', 'drag', 'terminal']);

export function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** Extract direct question text from a provider `user_question_requested` event, ignoring `{ bytes }` placeholders. */
function extractDirectQuestionText(ev) {
  if (!ev || typeof ev !== 'object') return '';
  for (const k of ['question', 'title', 'prompt', 'text']) {
    if (typeof ev[k] === 'string' && ev[k].trim()) return ev[k].trim();
  }
  if (typeof ev.questions === 'string' && ev.questions.trim()) return ev.questions.trim();
  if (Array.isArray(ev.questions)) {
    const parts = ev.questions
      .map((q) => (typeof q === 'string' ? q : String(q?.question ?? q?.prompt ?? q?.text ?? q?.title ?? '')))
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length) return parts.join(' ');
  }
  return '';
}

/**
 * Recover question text from a timeline `answer_question` entry ONLY by exact stable id
 * (`request_id` or `message_id`). NEVER scans nearby/future timeline entries by timestamp proximity.
 */
function recoverQuestionFromTimelineById(timeline, { requestId = null, messageId = null } = {}) {
  if (!Array.isArray(timeline) || (!requestId && !messageId)) return '';
  for (const t of timeline) {
    if (t?.tool !== 'answer_question') continue;
    const idMatch =
      (requestId && t.request_id && String(t.request_id) === String(requestId)) ||
      (messageId && t.message_id && String(t.message_id) === String(messageId));
    if (idMatch && typeof t.question === 'string' && t.question.trim()) {
      return t.question.trim();
    }
  }
  return '';
}

/**
 * Every time the app needed the person, in the same shape as the daemon runner's
 * `needed_person.list`. In a UI run the answers were given by clicking, so they are read back
 * from the app's events; merges by hand come from the person's terminal use.
 */
export function neededPersonFromEvents(
  events,
  { workflowId, projectId, task = null, runId = null, judgments = [], projectDir = null, worktreesDir = null },
  timeline = [],
) {
  const list = [];
  const add = (e) => list.push({ n: list.length + 1, ...e });
  const inWf = (e) => e.payload?.workflow_id === workflowId || e.payload?.workflowId === workflowId;
  const ours = (wf) => wf === workflowId || (typeof wf === 'string' && wf.startsWith('orc-'));
  const opened = new Map();
  const userMessages = events.filter((e) => e.type === 'ORC.MESSAGE.SUBMITTED' && e.payload?.author === 'user' && (!projectId || e.payload?.projectId === projectId));
  const timed = [];
  const firstCodeMs = firstCodeChangeAt(events, { projectDir, worktreesDir });
  const recordedJudgments = readQuestionJudgments(judgments);
  const taskNoAmbiguity = task !== null && !taskHasAmbiguity(task);
  const waitTracker = createWorkflowWaitTracker({ projectId, workflowId });

  const resolved = new Map();
  for (const e of events) {
    const ev = e.payload?.event;
    if (e.type === 'PROVIDER_RUN.TURN.STREAMED' && ev?.type === 'approval_resolved') resolved.set(ev.request_id, ev);
  }
  const pairedOrcMessageIds = new Set();
  let activeWorkflowId = null;

  events.forEach((e, i) => {
    const p = e.payload || {};

    // Track the active workflow chronologically so events from an earlier workflow keep their own scope.
    if (e.type === 'ORC.TOOL.COMPLETED' && p.tool === 'workflow.start' && p.workflowId) {
      activeWorkflowId = String(p.workflowId);
    } else if (e.type === 'WORKFLOW.RUN.STARTED' && p.workflow_id) {
      const housekeeping = p.origin
        ? p.origin !== 'orchestrator' && p.origin !== 'direct'
        : ['repo-hygiene', 'git-commit-push'].includes(p.definition_id ?? p.definitionId);
      if (!housekeeping) activeWorkflowId = String(p.workflow_id);
    }

    // Update shared scoped workflow-question wait state before classifying events at this timestamp.
    waitTracker.observe(e, i);

    if (e.type === 'ORC.TOOL.APPROVAL_REQUIRED' && (!projectId || p.projectId === projectId)) {
      const started = events.slice(i + 1).find((x) => x.type === 'ORC.TOOL.COMPLETED' && x.payload?.proposalId && x.payload?.projectId === p.projectId);
      timed.push({ at: e.recorded_at, entry: { kind: 'start', action_key: p.actionKey ?? null, title: `Start "${p.flowTitle ?? 'the work'}"?`, answer: started ? 'approve' : 'not approved (no start followed)', source: 'app events' } });
    } else if ((e.type === 'REQUIREMENTS.RUN.ESCALATED' && (!projectId || p.projectId === projectId)) || (e.type === 'DEVRUN.RUN.ESCALATED' && (p.workId === workflowId || p.workflowId === workflowId))) {
      const next = events.slice(i + 1).find((x) => x.type === 'ORC.MESSAGE.SUBMITTED' && x.payload?.author === 'user' && (!projectId || x.payload?.projectId === projectId));
      const what = e.type.startsWith('REQUIREMENTS') ? 'requirements' : `${p.kind ?? 'coding'}${p.stage ? ` (${p.stage} stage)` : ''}`;
      timed.push({ at: e.recorded_at, entry: { kind: 'escalation', action_key: e.type, title: `Escalated: ${what} (${p.code ?? 'no code'})`, answer: next ? `said: "${mask(String(next.payload.text ?? '')).slice(0, 200)}"` : 'no reply before the run ended', asked_by: 'workflow', prompted: true, before_building: isTimestampBefore(e.recorded_at, firstCodeMs), source: 'app events' } });
    } else if (e.type === 'TEST_COMMAND.CARD.ASKED' && (!projectId || p.project_id === projectId)) {
      const done = events.slice(i + 1).find((x) => x.type === 'TEST_COMMAND.CARD.ANSWERED' && x.payload?.task_id === p.task_id);
      timed.push({ at: e.recorded_at, entry: { kind: 'test_command', action_key: 'test_command.card', title: 'Which command checks work in this project?', answer: done ? String(done.payload.answer ?? 'answered') : 'not answered', waited_s: done ? Number(((Date.parse(done.recorded_at) - Date.parse(e.recorded_at)) / 1000).toFixed(1)) : null, source: 'app events' } });
    } else if (e.type === 'TASK.GATE.OPENED' && inWf(e) && !(p.subject && p.subject.kind === 'test_command')) {
      opened.set(p.task_id, { ...p, at: e.recorded_at });
    } else if (e.type === 'TASK.GATE.RESOLVED' && opened.has(p.task_id)) {
      const o = opened.get(p.task_id);
      const isChangeReview = o.action_key === 'document-type:review' && /of the change/i.test(o.title || '');
      const kind = o.kind === 'acceptance' || o.kind === 'action' ? (isChangeReview ? 'review' : o.action_key === 'document-type:plan' ? 'plan' : o.action_key?.startsWith('effect:forge.pr.merge') ? 'merge' : o.kind) : o.kind;
      const gateText = [o.title, o.summary, o.prompt, ...(Array.isArray(o.questions) ? o.questions.map((q) => (typeof q === 'string' ? q : q?.prompt ?? q?.question ?? q?.text ?? '')) : [])]
        .filter(Boolean)
        .join(' ')
        .trim();
      const firstQId = Array.isArray(o.questions) && o.questions.length === 1 && (o.questions[0]?.id ?? o.questions[0]?.questionId)
        ? String(o.questions[0].id ?? o.questions[0].questionId)
        : null;
      const gateTextHash = questionTextHash(gateText);
      const gateWfId = o.workflow_id ?? o.workflowId ?? activeWorkflowId ?? workflowId ?? null;
      const clarMeta = kind === 'clarification'
        ? {
            task_id: String(p.task_id),
            ...(firstQId ? { question_id: firstQId } : {}),
            ...(gateWfId ? { workflow_id: String(gateWfId) } : {}),
            ...(gateTextHash ? { question_sha256: gateTextHash } : {}),
            asked_by: 'workflow',
            prompted: true,
            before_building: isTimestampBefore(o.at, firstCodeMs),
            _matchMeta: { questionId: firstQId, taskId: String(p.task_id), workflowId: gateWfId ? String(gateWfId) : null, rawText: gateText, textHash: gateTextHash, keepKind: true },
          }
        : {};
      timed.push({ at: e.recorded_at, entry: { kind, action_key: o.action_key ?? null, title: o.title ?? null, answer: p.status ?? null, waited_s: Number(((Date.parse(e.recorded_at) - Date.parse(o.at)) / 1000).toFixed(1)), ...clarMeta, source: 'app events' } });
    } else if (e.type === 'PROVIDER_RUN.TURN.STREAMED' && ours(p.workflowId)) {
      const ev = p.event || {};
      if (ev.type === 'approval_requested') {
        const r = resolved.get(ev.request_id);
        const answer = r ? `${r.decision?.decision ?? 'answered'}${r.cause && r.cause !== 'operator' ? ` (${r.cause})` : ''}` : 'not answered';
        timed.push({ at: e.recorded_at, entry: { kind: 'tool_approval', title: `${ev.tool_name ?? 'tool'} (request ${String(ev.request_id ?? '').slice(0, 8)})`, answer, stage: String(p.workflowId ?? ''), source: 'app events' } });
      } else if (ev.type === 'user_question_requested') {
        const wf = String(p.workflowId ?? '');
        const isOrc = wf.startsWith('orc-');
        const reqId = ev.request_id ?? ev.id ?? null;
        const msgId = ev.message_id ?? ev.messageId ?? null;
        let qText = extractDirectQuestionText(ev);
        if (!qText && msgId) {
          // Only recover from ORC.MESSAGE.APPENDED on EXACT messageId match — never proximity across independent events.
          const exactOrc = events.find(
            (x) =>
              x.type === 'ORC.MESSAGE.APPENDED' &&
              x.payload?.author === 'orc' &&
              (!projectId || x.payload?.projectId === projectId) &&
              x.payload?.messageId === msgId &&
              String(x.payload?.text ?? '').trim().length > 0,
          );
          if (exactOrc) {
            qText = String(exactOrc.payload.text).trim();
            pairedOrcMessageIds.add(msgId);
          }
        }
        if (!qText) {
          qText = recoverQuestionFromTimelineById(timeline, {
            requestId: reqId ? String(reqId) : null,
            messageId: msgId ? String(msgId) : null,
          });
        }
        const fromWorkflow =
          waitTracker.hasOpenWait() ||
          /^req-/i.test(wf) ||
          /^(?:requirements|clarification)$/i.test(String(p.stage ?? p.stage_id ?? ''));
        const qTextHash = questionTextHash(qText);
        const turnWfId = (!isOrc && wf) ? wf : (activeWorkflowId ?? workflowId ?? null);
        timed.push({
          at: e.recorded_at,
          entry: {
            kind: 'question',
            ...(reqId ? { request_id: String(reqId) } : {}),
            ...(msgId ? { message_id: String(msgId) } : {}),
            ...(turnWfId ? { workflow_id: String(turnWfId) } : {}),
            ...(qTextHash ? { question_sha256: qTextHash } : {}),
            title: qText ? mask(qText).slice(0, 200) : null,
            answer: '(answered in the app; see the timeline)',
            stage: wf,
            asked_by: fromWorkflow ? 'workflow' : isOrc ? 'orchestrator' : 'agent',
            prompted: Boolean(fromWorkflow),
            before_building: isTimestampBefore(e.recorded_at, firstCodeMs),
            _matchMeta: {
              requestId: reqId ? String(reqId) : null,
              messageId: msgId ? String(msgId) : null,
              workflowId: turnWfId ? String(turnWfId) : null,
              rawText: qText,
              textHash: qTextHash,
              keepKind: false,
            },
            source: 'app events',
          },
        });
      }
    } else if (e.type === 'ORC.MESSAGE.APPENDED' && p.author === 'orc' && (!projectId || p.projectId === projectId)) {
      if (p.messageId && pairedOrcMessageIds.has(p.messageId)) return;
      const msgText = String(p.text ?? '').trim();
      const qs = questionSentences(msgText);
      const isChatAsk = p.asks === true && msgText.length > 0;
      if (isChatAsk || qs.length > 0) {
        const qText = isChatAsk ? msgText : qs.join(' ');
        const relayed = waitTracker.hasOpenWait();
        const nextUser = events.slice(i + 1).find((x) => x.type === 'ORC.MESSAGE.SUBMITTED' && x.payload?.author === 'user' && (!projectId || x.payload?.projectId === projectId));
        const qTextHash = questionTextHash(qText);
        const msgWfId = p.workflow_id ?? p.workflowId ?? activeWorkflowId ?? workflowId ?? null;
        timed.push({
          at: e.recorded_at,
          entry: {
            kind: 'question',
            ...(p.messageId ? { message_id: String(p.messageId) } : {}),
            ...(msgWfId ? { workflow_id: String(msgWfId) } : {}),
            ...(qTextHash ? { question_sha256: qTextHash } : {}),
            title: mask(qText).slice(0, 200),
            answer: nextUser ? `said: "${mask(String(nextUser.payload.text ?? '')).slice(0, 200)}"` : 'no reply before the run ended',
            asked_by: relayed ? 'workflow' : 'orchestrator',
            prompted: Boolean(relayed),
            before_building: isTimestampBefore(e.recorded_at, firstCodeMs),
            _matchMeta: {
              messageId: p.messageId ? String(p.messageId) : null,
              workflowId: msgWfId ? String(msgWfId) : null,
              rawText: qText,
              textHash: qTextHash,
              keepKind: false,
            },
            source: 'app events',
          },
        });
      }
    }
  });

  // Global two-pass judgment assignment across the whole sequence via the ONE shared matcher.
  const entryObjects = timed.map((t) => t.entry);
  const matchIndices = [];
  const matchInputs = [];
  const taskSlug = task?.id ?? task?.slug ?? null;
  for (let i = 0; i < entryObjects.length; i++) {
    const meta = entryObjects[i]._matchMeta;
    if (!meta) continue;
    matchIndices.push(i);
    matchInputs.push({
      question_id: meta.questionId,
      message_id: meta.messageId,
      request_id: meta.requestId,
      task_id: meta.taskId,
      workflow_id: meta.workflowId ?? workflowId,
      task_slug: taskSlug,
      run_id: runId,
      question_sha256: meta.textHash,
      text: meta.rawText,
    });
  }
  const { matched: assigned, conflicted } = matchJudgmentsGlobally(matchInputs, recordedJudgments, { taskSlug, runId, workflowId });
  for (let qIdx = 0; qIdx < matchIndices.length; qIdx++) {
    const entry = entryObjects[matchIndices[qIdx]];
    const meta = entry._matchMeta;
    const j = conflicted.has(qIdx) ? null : (assigned.get(qIdx) ?? null);
    const about = conflicted.has(qIdx)
      ? null
      : j
        ? (typeof j.about_ambiguity === 'boolean' ? j.about_ambiguity : (taskNoAmbiguity ? false : null))
        : (taskNoAmbiguity ? false : null);
    entry.about_ambiguity = about;
    if (j?.reason) entry.judgment_reason = j.reason;
    if (!entry.title && j?.question) entry.title = mask(j.question).slice(0, 200);
    if (!entry.question_sha256 && j?.question_sha256) entry.question_sha256 = j.question_sha256;
    if (!meta.keepKind) entry.kind = about === true ? 'clarification' : 'question';
    delete entry._matchMeta;
  }
  // Every message the person sent after the request is a nudge or an answer in the chat.
  for (const m of userMessages.slice(1)) timed.push({ at: m.recorded_at, entry: { kind: 'nudge', title: 'The person wrote to the Orchestrator again', answer: `said: "${mask(String(m.payload.text ?? '')).slice(0, 200)}"`, source: 'app events' } });
  for (const t of timeline.filter((x) => x.tool === 'terminal' && /^git merge /.test(x.command || ''))) {
    timed.push({ at: t.at, entry: { kind: 'merge_by_hand', action_key: 'completion:ready_to_merge', title: 'Ready to merge — your work is on its branch', answer: t.ok ? `ran "${t.command}" in Terminal` : `"${t.command}" failed`, source: 'timeline' } });
  }
  timed.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const t of timed) add({ at: t.at, ...t.entry });
  const by_kind = {};
  for (const e of list) by_kind[e.kind] = (by_kind[e.kind] || 0) + 1;
  return { total: list.length, by_kind, list };
}

/** Merge the automatic and reported defects into one list, most useful first. */
export function summarizeDefects(defects) {
  const out = [];
  const unnamed = defects.filter((d) => d.kind === 'missing_accessible_name');
  const byRole = new Map();
  for (const d of unnamed) {
    if (!byRole.has(d.role)) byRole.set(d.role, []);
    byRole.get(d.role).push(d);
  }
  for (const [role, items] of byRole) {
    out.push({ kind: 'missing_accessible_name', role, count: items.length, examples: items.slice(0, 8).map((d) => ({ frame: d.frame, value: d.value, tree_file: d.tree_file, n: d.n })) });
  }
  const fallbacks = defects.filter((d) => d.kind === 'coordinate_fallback');
  if (fallbacks.length) out.push({ kind: 'coordinate_fallback', count: fallbacks.length, items: fallbacks.map((d) => ({ n: d.n, tool: d.tool, reason: d.reason, element: d.element, at_point: d.at_point, screenshot: d.screenshot })) });
  // Action fallbacks, kept apart by where they happened: Tamma's own UI (its defect) or a native
  // macOS panel such as the folder dialog (macOS's, listed for the record).
  const af = defects.filter((d) => d.kind === 'action_fallback');
  for (const where of [...new Set(af.map((d) => d.where ?? 'unknown'))]) {
    const items = af.filter((d) => (d.where ?? 'unknown') === where);
    out.push({ kind: 'action_fallback', where, count: items.length, items: items.map((d) => ({ n: d.n, tool: d.tool, used: d.used, reason: d.reason, element: d.element, screenshot: d.screenshot })) });
  }
  const failed = defects.filter((d) => d.kind === 'action_failed');
  if (failed.length) out.push({ kind: 'action_failed', count: failed.length, items: failed.map((d) => ({ n: d.n, tool: d.tool, target: d.target, error: d.error })) });
  for (const d of defects.filter((x) => x.kind.startsWith('reported:'))) out.push({ kind: d.kind.replace('reported:', 'reported_'), n: d.n, description: d.description, target: d.target ?? null, at: d.at });
  return out;
}

export function personActions(timeline) {
  const actions = timeline.filter((t) => ACTION_TOOLS.has(t.tool));
  const by_tool = {};
  for (const t of actions) by_tool[t.tool] = (by_tool[t.tool] || 0) + 1;
  const looks = timeline.filter((t) => ['tree', 'screenshot', 'find', 'wait_for', 'wait'].includes(t.tool)).length;
  return { count: actions.length, by_tool, tool_calls: timeline.length, looks_and_waits: looks, failed: actions.filter((t) => t.ok === false).length, coordinate_targets: actions.filter((t) => t.resolved_by === 'coordinates').length };
}

/** The timeline file: every tool call, then the app's events, both by time. */
export function buildTimeline({ runId, timeline, events, video, requestAt }) {
  const appEvents = events.map((e) => ({
    at: e.recorded_at,
    seq: e.seq,
    type: e.type,
    summary: eventSummary(e),
  }));
  return {
    schema: 'tamma-benchmark-ui-timeline/1',
    run_id: runId,
    video,
    request_at: requestAt,
    person_tool_calls: timeline,
    app_events: appEvents,
  };
}

function eventSummary(e) {
  const p = e.payload || {};
  const pick = (...keys) => keys.map((k) => (p[k] !== undefined && p[k] !== null ? `${k}=${typeof p[k] === 'object' ? JSON.stringify(p[k]).slice(0, 120) : String(p[k]).slice(0, 160)}` : null)).filter(Boolean).join(' ');
  if (e.type === 'ORC.MESSAGE.SUBMITTED' || e.type === 'ORC.MESSAGE.APPENDED') return mask(`${p.author}: ${String(p.text ?? '').slice(0, 300)}`);
  if (e.type === 'PROVIDER_RUN.TURN.STREAMED') return `${p.workflowId ?? ''} ${p.event?.type ?? ''}`.trim();
  return mask(pick('workflow_id', 'workflowId', 'stage_id', 'title', 'kind', 'status', 'verdict', 'decision', 'tool', 'flowTitle', 'agent', 'subThreadId', 'instanceId', 'model'));
}
