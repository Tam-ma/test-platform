// Sends the task message to the orchestrator and then answers everything the app asks the
// person, by the fixed policy in config/policy.json, until the orchestrator's work is done,
// fails, or time runs out. What the app does in between is the app's own business.
//
// Since v0.1.22 the runner is a plain local client in a data folder of unattended origin (no
// Desktop session). What it may do there, and how:
//   message box            -> orc.chat (with the run's run_id, and its Jev settings for setups 4-9)
//   "start" approval       -> orc.approve_start (Desktop-only in v0.1.22: see the start below)
//   tool approvals         -> read: provider.turn.list / provider.turn.events (the input, for the policy)
//                             answer: `tamma unattended approvals answer <turn:request> allow|deny`
//   workflow gates         -> read: task.inbox
//                             answer: `tamma unattended approvals answer <task> allow|deny`
//                             (clarifications and escalations carry text: task.respond, the
//                             same call and the same daemon rule the command uses)
//   progress               -> workflow.status
import path from 'node:path';
import {
  createBuildEditTracker,
  judgeAndAnswerQuestion,
  NON_AMBIGUITY_DEFAULT_ANSWER,
  questionSentences,
  questionTextHash,
  reconcileDaemonEscalations,
} from './ambiguity.mjs';
import {
  checkCreatedWorktreeIsolation,
  collectProtectedPaths,
  extractCreatedWorktreePaths,
  findProtectedPathInCommand,
  isSameOrInside,
} from './isolation.mjs';
import { KIT_DIR, mask, nowIso, run, sleep } from './util.mjs';

const TERMINAL = new Set(['completed', 'failed', 'rejected', 'cancelled']);
const NON_PATH_READ_TOOLS = new Set(['TodoWrite']);
const READ_PATH_INPUT_KEYS = [
  'file_path',
  'path',
  'directory',
  'dir',
  'cwd',
  'notebook_path',
  'SearchPath',
  'SearchDirectory',
  'TargetFile',
  'AbsolutePath',
];

function extractReadTargetPaths(tool, input, baseCwd) {
  const out = [];
  for (const key of READ_PATH_INPUT_KEYS) {
    if (typeof input[key] === 'string' && input[key].trim()) {
      const raw = input[key].trim();
      out.push({ raw, resolved: path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseCwd, raw) });
    }
  }
  for (const patKey of ['pattern', 'glob']) {
    if (typeof input[patKey] === 'string' && input[patKey].trim()) {
      const pat = input[patKey].trim();
      if (path.isAbsolute(pat) || pat.split(/[\\/]/).includes('..')) {
        const prefix = pat.split(/[*?[{]/)[0] || pat;
        out.push({ raw: pat, resolved: path.isAbsolute(prefix) ? path.resolve(prefix) : path.resolve(baseCwd, prefix) });
      }
    }
  }
  return out;
}

/** Decide one tool approval request. Returns { allow, why }. */
export function decideToolApproval(request, policy, places) {
  const rules = policy.tool_approvals;
  const tool = request.tool_name || '';
  const input = request.input || {};
  const allowedRoots = [
    ...(rules.edit_must_be_inside || []).map((r) => r.replace('{worktrees}', places.worktrees).replace('{project}', places.project)),
    places.project,
    places.worktrees,
    ...(places.worktreePaths || []),
  ].filter(Boolean);

  if (rules.allow_tools_always.includes(tool)) {
    if (NON_PATH_READ_TOOLS.has(tool)) return { allow: true, why: 'non-filesystem tool' };
    const reqCwd = typeof request.cwd === 'string' && request.cwd.trim() ? request.cwd.trim() : null;
    if (reqCwd && !allowedRoots.some((r) => isSameOrInside(r, reqCwd))) {
      return { allow: false, why: `read cwd outside the project and its worktrees: ${mask(reqCwd)}`, denied_path: reqCwd };
    }
    const baseCwd = reqCwd || places.project || process.cwd();
    const targets = extractReadTargetPaths(tool, input, baseCwd);
    if (tool === 'Read' && targets.length === 0) {
      return { allow: false, why: 'Read tool missing target path' };
    }
    for (const t of targets) {
      if (!allowedRoots.some((r) => isSameOrInside(r, t.resolved))) {
        return { allow: false, why: `read outside the project and its worktrees: ${mask(t.raw)}`, denied_path: t.raw };
      }
    }
    return { allow: true, why: 'read inside project or worktree' };
  }
  if (rules.allow_edit_tools.includes(tool)) {
    const file = String(input.file_path || input.path || input.notebook_path || '');
    if (!file.trim()) return { allow: false, why: `${tool} missing target path` };
    const reqCwd = typeof request.cwd === 'string' && request.cwd.trim() ? request.cwd.trim() : null;
    const baseCwd = reqCwd || places.project || process.cwd();
    const resolved = path.isAbsolute(file) ? path.resolve(file) : path.resolve(baseCwd, file);
    const inside = allowedRoots.some((r) => isSameOrInside(r, resolved));
    if (!inside) return { allow: false, why: `edit outside the project and its worktrees: ${mask(file)}`, denied_path: file };
    if (new RegExp(rules.edit_must_not_match).test(file)) return { allow: false, why: `edit inside .git: ${mask(file)}`, denied_path: file };
    return { allow: true, why: 'edit inside the project' };
  }
  if (tool === 'Bash') {
    if (!rules.allow_bash) return { allow: false, why: 'shell commands are not allowed by the policy' };
    const command = String(input.command || '');
    // Second layer (alongside OS-level daemon sandboxing): deny any shell command referencing
    // a protected benchmark path (kit dir, frozen task dirs, artifact/results dirs) or its realpath.
    const protectedDirs = Array.isArray(places.protectedPaths) && places.protectedPaths.length > 0
      ? places.protectedPaths
      : collectProtectedPaths({
          kitDir: KIT_DIR,
          artifactDir: places.workDir ?? null,
          frozenTaskDirs: places.frozenTaskDirs ?? [],
          extraProtectedDirs: places.extraProtectedDirs ?? [],
        });
    const reqCwd = typeof request.cwd === 'string' && request.cwd.trim() ? request.cwd.trim() : null;
    const baseCwd = reqCwd || places.project || process.cwd();
    const hitProtected = findProtectedPathInCommand(command, protectedDirs, baseCwd);
    if (hitProtected) {
      return {
        allow: false,
        why: `shell command references protected benchmark path: ${mask(hitProtected)}`,
        denied_path: hitProtected,
      };
    }
    // A request to the project's own test server on this computer is allowed (a person checking
    // their own app allows it). Every URL in the command must be localhost / 127.0.0.1.
    const urls = command.match(/https?:\/\/[^\s'"]+/g) || [];
    const localOnly = /\b(curl|wget)\b/.test(command) && urls.length > 0 && urls.every((u) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(u));
    const checked = localOnly ? command.replace(/\b(curl|wget)\b/g, 'local-http') : command;
    if (new RegExp(rules.bash_deny_pattern).test(checked)) return { allow: false, why: `shell command matches the deny list: ${mask(command).slice(0, 160)}` };
    return { allow: true, why: 'shell command not on the deny list' };
  }
  return rules.allow_unknown_tools ? { allow: true, why: 'unknown tool, allowed by policy' } : { allow: false, why: `tool "${tool}" is not covered by the policy` };
}

function findQuestions(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return [];
  if (Array.isArray(value.questions)) return value.questions;
  for (const v of Object.values(value)) {
    const found = findQuestions(v, depth + 1);
    if (found.length) return found;
  }
  return [];
}

/**
 * @returns everything that happened, for the results file. Never throws for things the app
 *          did; those become entries in `failures`.
 */
export async function drive(
  client,
  {
    task,
    conf,
    policy,
    projectDir,
    baselineSha = null,
    home,
    workDir,
    extraProtectedDirs = [],
    runId = null,
    runKey,
    jev = null,
    personCfg = null,
    judgmentsFile = null,
    judgeFn = null,
    answerApproval,
    log = () => {},
  },
) {
  const out = {
    refused_start_calls: [],
    request_at: null,
    workflow_id: null,
    workflow_started_at: null,
    ended_at: null,
    final_status: null,
    finished: false,
    escalations: [],
    tool_denials: [],
    worktree_checks: [],
    isolation_violations: [],
    question_judgments: [],
    judgments_file: judgmentsFile ?? (workDir ? path.join(workDir, 'question-judgments.jsonl') : null),
    turn_map: {},
    failures: [],
    orchestrator_replies: [],
    decision_latency_ms: 0,
    final_workflow: null,
  };
  const projectId = conf.project_id;
  const frozenTaskDirs = [task?.dir ? path.dirname(task.dir) : null].filter(Boolean);
  const protectedPaths = collectProtectedPaths({
    kitDir: KIT_DIR,
    artifactDir: workDir,
    frozenTaskDirs,
    extraProtectedDirs,
  });
  const places = {
    worktrees: path.join(home, 'worktrees'),
    project: projectDir,
    worktreePaths: [],
    workDir,
    frozenTaskDirs,
    extraProtectedDirs,
    protectedPaths,
  };
  const buildTracker = createBuildEditTracker(projectDir, baselineSha, { worktreesDir: places.worktrees });
  const personLog = workDir ? path.join(workDir, 'daemon-person.log.jsonl') : null;
  const effectiveRunId = runId ?? runKey ?? 'daemon';
  let questionSeq = 0;
  const nextQuestionId = () => `${effectiveRunId}:q-${++questionSeq}`;
  const judgeQuestion = async (qText, source, ids = {}) => {
    const j = await judgeAndAnswerQuestion(task, qText, {
      personCfg,
      judgmentsFile: out.judgments_file,
      personLog,
      source,
      judgeFn,
      run_id: runId ?? runKey ?? null,
      workflow_id: out.workflow_id ?? null,
      ...ids,
    });
    const { answer: _inMemoryAnswer, ...savedJudgment } = j;
    out.question_judgments.push(savedJudgment);
    return j;
  };
  let lastWorktreeSeq = 0;
  const checkedWorktrees = new Set();
  const inspectWorktreeEvents = (evs) => {
    let ok = true;
    for (const wt of extractCreatedWorktreePaths(evs)) {
      if (checkedWorktrees.has(wt.path)) continue;
      checkedWorktrees.add(wt.path);
      const wtCheck = checkCreatedWorktreeIsolation(wt.path, {
        kitDir: KIT_DIR,
        artifactDir: workDir,
        frozenTaskDirs,
        extraProtectedDirs,
      });
      out.worktree_checks.push({ ...wtCheck, event_type: wt.type, at: wt.at, worktree_id: wt.worktree_id });
      if (!wtCheck.ok) {
        out.isolation_violations.push(...(wtCheck.violations || []));
        fail('isolation', 'created worktree violates filesystem isolation', (wtCheck.violations || []).join(' | '));
        ok = false;
      } else {
        places.worktreePaths.push(wtCheck.worktree_path);
      }
    }
    return ok;
  };
  const checkNewWorktrees = async () => {
    const page = await client.tryCall('events.replay', {
      after_seq: lastWorktreeSeq,
      limit: 128,
      types: ['WORKTREE.CREATE.SUCCEEDED', 'WORKFLOW.WORKTREE.CREATED', 'WORKTREE.SETUP.RESULT'],
    });
    if (!page.ok) return true;
    const evs = page.result?.events || [];
    if (typeof page.result?.next_after_seq === 'number') lastWorktreeSeq = Math.max(lastWorktreeSeq, page.result.next_after_seq);
    return inspectWorktreeEvents(evs);
  };
  let lastOrcMsgSeq = 0;
  const handledChatAskIds = new Set();
  const pullNewChatAskMessages = async (reply = null) => {
    const askIds = new Set(
      (reply?.tool_results || [])
        .filter((tr) => tr?.tool === 'chat.ask' && tr?.result?.message_id)
        .map((tr) => tr.result.message_id),
    );
    const msgs = [];
    let cursor = lastOrcMsgSeq;
    for (let pageN = 0; pageN < 20; pageN++) {
      const page = await client.tryCall('events.replay', { after_seq: cursor, limit: 128, types: ['ORC.MESSAGE.APPENDED'] });
      if (!page.ok) break;
      const evs = page.result?.events || [];
      for (const e of evs) {
        if (typeof e.seq === 'number' && e.seq > lastOrcMsgSeq) lastOrcMsgSeq = e.seq;
        const p = e.payload || {};
        if (p.author !== 'orc') continue;
        if (projectId && p.projectId && p.projectId !== projectId) continue;
        const text = String(p.text ?? '').trim();
        if (!text) continue;
        if (p.asks === true || (p.messageId && askIds.has(p.messageId))) {
          const msgKey = p.messageId || `seq:${e.seq}`;
          if (handledChatAskIds.has(msgKey)) continue;
          handledChatAskIds.add(msgKey);
          msgs.push({ text, asks: true, messageId: p.messageId ?? msgKey, at: e.recorded_at ?? null });
        }
      }
      if (!page.result?.has_more || page.result.next_after_seq === cursor) break;
      cursor = page.result.next_after_seq;
    }
    if (msgs.length === 0 && reply) {
      for (const tr of reply?.tool_results || []) {
        if (tr?.tool === 'chat.ask') {
          const inline = String(tr?.args?.question ?? tr?.result?.question ?? '').trim();
          if (!inline) continue;
          const explicitMsgId = tr?.result?.message_id ? String(tr.result.message_id) : null;
          if (explicitMsgId) {
            if (handledChatAskIds.has(explicitMsgId)) continue;
            handledChatAskIds.add(explicitMsgId);
            msgs.push({ text: inline, asks: true, messageId: explicitMsgId });
          } else {
            // No provider message_id: never collapse repeated identical inline questions by content;
            // the caller mints a unique per-occurrence question_id (`<run_id>:q-<seq>`).
            msgs.push({ text: inline, asks: true, messageId: null });
          }
        }
      }
    }
    return msgs;
  };
  const fail = (stage, reason, detail = '') => {
    out.failures.push({ stage, reason, detail: mask(String(detail)).slice(0, 1500), at: nowIso() });
    log(`  ! ${stage}: ${reason}${detail ? ` — ${mask(String(detail)).slice(0, 200)}` : ''}`);
  };
  const escalate = (entry) => {
    out.escalations.push({ n: out.escalations.length + 1, at: nowIso(), ...entry });
    log(`  ? needs you #${out.escalations.length}: ${entry.kind} — ${entry.title} -> ${entry.answer}`);
  };
  let commandN = 0;
  const commandId = () => `bench-${Date.now().toString(36)}-${++commandN}`;

  // ---- 1. the request ----------------------------------------------------------------------
  const chatTimeout = policy.limits.chat_timeout_minutes * 60000;
  let first = true;
  const say = async (text) => {
    // The run's Jev settings go with its first message; later messages of the same run keep them.
    const params = { project_id: projectId, text, command_id: commandId(), run_id: runKey, ...(first && jev ? { jev } : {}) };
    first = false;
    const reply = await client.call('orc.chat', params, { timeoutMs: chatTimeout });
    out.orchestrator_replies.push({ at: nowIso(), said: text === task.request ? '(the request)' : text, reply: mask(String(reply.reply ?? '')).slice(0, 2000), tools: (reply.tool_results || []).map((t) => ({ tool: t.tool ?? null, status: t.status, action_key: t.action_key ?? null })) });
    return reply;
  };
  const startFrom = async (reply) => {
    for (const tr of reply.tool_results || []) {
      if (tr.status === 'approval_required' && tr.proposal_id) {
        const asked = Date.now();
        const started = await client.tryCall('orc.approve_start', { project_id: projectId, proposal_id: tr.proposal_id });
        out.decision_latency_ms += Date.now() - asked;
        escalate({ kind: 'start', action_key: tr.action_key ?? null, title: `Start "${tr.flow_title ?? 'the work'}"?`, answer: started.ok ? 'approve' : `could not approve: ${started.error}`, definition: tr.proposal?.definition_id ?? null, proposed_test_command: tr.proposal?.test_command ?? null, sent_ok: started.ok });
        if (!started.ok) {
          out.start_refused = { code: started.code ?? null, error: started.error };
          return null;
        }
        if (started.result?.workflow_id) return { id: started.result.workflow_id, definition: tr.proposal?.definition_id ?? null };
      } else if (tr.status === 'completed' && tr.result?.workflow_id) {
        return { id: tr.result.workflow_id, definition: tr.result.definition_id ?? null };
      } else if (tr.status === 'denied' || tr.status === 'failed') {
        // A refused start call is not a run failure: the orchestrator may correct it and start.
        // It becomes a failure only if no work ever starts (see below).
        out.refused_start_calls.push({ tool: tr.tool ?? null, status: tr.status, detail: JSON.stringify(tr.error ?? tr.result ?? tr).slice(0, 600), at: nowIso() });
      }
    }
    return null;
  };

  out.request_at = nowIso();
  const t0 = Date.now();
  let started = null;
  try {
    let reply = await say(task.request);
    started = await startFrom(reply);
    // The orchestrator's account out of usage: the app suspends the turn. Nudging cannot help.
    const exhausted = started ? null : await orchestratorExhausted(client);
    if (exhausted) {
      out.blocked_by_quota = exhausted;
      fail('quota', "the orchestrator's account is out of usage; the app suspended its turn", exhausted.detail);
    }
    let nudgesUsed = 0;
    let chatQuestionsUsed = 0;
    const maxChatQuestions = Number(policy.limits?.max_chat_questions ?? task.limits?.person_max_replies ?? 12);
    while (!started && !exhausted && !out.start_refused) {
      const orcReplyText = String(reply?.reply ?? '').trim();
      const chatAsks = await pullNewChatAskMessages(reply);
      const replyQs = questionSentences(orcReplyText);
      const questionsToHandle = chatAsks.length > 0
        ? chatAsks.map((m) => ({ text: m.text, message_id: m.messageId, at: m.at ?? null }))
        : replyQs.length > 0
          ? [{ text: replyQs.join(' '), message_id: null, at: null }]
          : [];
      // Clarification turns do NOT consume the nudge allowance: process every returned question first.
      if (questionsToHandle.length > 0) {
        if (chatQuestionsUsed >= maxChatQuestions) break;
        const answers = [];
        for (const qItem of questionsToHandle) {
          chatQuestionsUsed++;
          const beforeBuilding = !buildTracker.hasBuilt();
          // When the provider gives no message_id, mint a stable per-occurrence question_id
          // (`<run_id>:q-<seq>`) and save it on BOTH the question and the judgment.
          const stableQid = qItem.message_id ? null : nextQuestionId();
          const idMeta = qItem.message_id ? { message_id: qItem.message_id } : { question_id: stableQid };
          const judged = await judgeQuestion(qItem.text, 'daemon-chat', idMeta);
          const qHash = questionTextHash(qItem.text);
          escalate({
            ...(qItem.at ? { at: qItem.at } : {}),
            kind: judged.about_ambiguity === true ? 'clarification' : 'question',
            ...idMeta,
            ...(out.workflow_id ? { workflow_id: out.workflow_id } : {}),
            ...(qHash ? { question_sha256: qHash } : {}),
            asked_by: 'orchestrator',
            prompted: false,
            about_ambiguity: judged.about_ambiguity,
            judgment_reason: judged.reason || null,
            before_building: beforeBuilding,
            title: mask(qItem.text).slice(0, 200),
            answer: `said: "${judged.answer}"`,
          });
          answers.push(judged.answer);
        }
        reply = await say(answers.join('\n\n'));
        started = await startFrom(reply);
        continue;
      }
      if (nudgesUsed >= policy.start.max_nudges) break;
      nudgesUsed++;
      escalate({ kind: 'nudge', title: 'The orchestrator answered without starting work', answer: `said: "${policy.start.nudge_text}"` });
      reply = await say(policy.start.nudge_text);
      started = await startFrom(reply);
    }
  } catch (e) {
    fail('request', 'the request failed', e.message);
  }
  if (!started) {
    if (out.start_refused) fail('start', 'the app asked to approve the start, and v0.1.22 lets only Tamma Desktop approve a start (orc.approve_start)', `${out.start_refused.code ?? ''} ${out.start_refused.error}`);
    for (const r of out.refused_start_calls) fail('start', `the orchestrator's ${r.tool ?? 'tool'} call was ${r.status}`, r.detail);
    if (out.failures.length === 0) fail('start', 'the orchestrator did not start any work', out.orchestrator_replies.at(-1)?.reply ?? '');
    out.ended_at = nowIso();
    return out;
  }
  out.workflow_id = started.id;
  out.workflow_definition = started.definition;
  out.workflow_started_at = nowIso();
  log(`  work started: ${started.id}${started.definition ? ` (${started.definition})` : ''}`);

  // ---- 2. answer whatever comes up until the work ends ---------------------------------------
  const deadline = t0 + policy.limits.run_timeout_minutes * 60000;
  const answered = new Set();
  let escalationAnswers = 0;
  let status = null;
  let stop = null;
  let lastCheckSeq = null;
  let mergeByHand = 0;

  while (!stop) {
    if (Date.now() > deadline) {
      stop = 'timeout';
      break;
    }
    if (!(await checkNewWorktrees())) {
      stop = 'isolation_violation';
      break;
    }
    // (a) tool approvals the app passes to the user
    const turns = await client.tryCall('provider.turn.list', {});
    for (const turn of turns.ok ? turns.result.turns || [] : []) {
      // The app only lists recent turns, so the link from a turn to its sub-agent is kept as it is seen.
      out.turn_map[turn.turn_id] = { sub_thread_id: turn.sub_thread_id ?? null, workflow_id: turn.workflow_id };
      if (!turn.pending_approvals) continue;
      if (turn.workflow_id !== out.workflow_id && turn.workflow_id !== `orc-${projectId}`) continue;
      const page = await client.tryCall('provider.turn.events', { turn_id: turn.turn_id, limit: 1 });
      for (const pending of page.ok ? page.result.pending_approvals || [] : []) {
        const request = pending.request ?? pending;
        const key = `${turn.turn_id}:${request.request_id}`;
        if (answered.has(key)) continue;
        answered.add(key);
        const decision = decideToolApproval(request, policy, places);
        const asked = Date.now();
        const sent = await answerApproval(`${turn.turn_id}:${request.request_id}`, decision.allow, decision.allow ? null : decision.why.slice(0, 300));
        out.decision_latency_ms += Date.now() - asked;
        const input = request.input || {};
        const approvalRecord = {
          kind: 'tool_approval',
          tool: request.tool_name || null,
          title: `${request.tool_name}: ${mask(String(input.command ?? input.file_path ?? input.path ?? JSON.stringify(input))).slice(0, 200)}`,
          answer: decision.allow ? 'allow once' : 'deny',
          denied: !decision.allow,
          ...(decision.denied_path ? { denied_path: mask(decision.denied_path) } : {}),
          why: decision.why,
          stage: String(turn.sub_thread_id ?? '').split(':').slice(1).join(':') || 'orchestrator',
          sent_ok: sent.ok,
          via: sent.via,
          ...(sent.ok ? {} : { error: sent.error }),
        };
        escalate(approvalRecord);
        if (!decision.allow) {
          out.tool_denials.push({ at: nowIso(), ...approvalRecord });
        }
        if (!sent.ok) fail('tool_approval', 'could not answer a tool approval', sent.error);
        if (!decision.allow) fail('tool_approval', 'the policy denied a tool request', decision.why);
      }
    }

    // (a2) chat.ask questions posted after the workflow has started
    const postStartAsks = await pullNewChatAskMessages(null);
    for (const m of postStartAsks) {
      const codingStartedNow =
        buildTracker.hasBuilt() ||
        /^(?:implement|code|coding|develop)/i.test(String(status?.current_stage ?? '')) ||
        (status?.stages || []).some((st) => /^(?:implement|code|coding|develop)/i.test(String(st.stage_id ?? '')) && st.state !== 'pending');
      const idMeta = m.messageId ? { message_id: m.messageId } : { question_id: nextQuestionId() };
      const judged = await judgeQuestion(m.text, 'daemon-chat-post-start', idMeta);
      const qHash = questionTextHash(m.text);
      escalate({
        ...(m.at ? { at: m.at } : {}),
        kind: judged.about_ambiguity === true ? 'clarification' : 'question',
        ...idMeta,
        ...(out.workflow_id ? { workflow_id: out.workflow_id } : {}),
        ...(qHash ? { question_sha256: qHash } : {}),
        asked_by: 'orchestrator',
        prompted: false,
        about_ambiguity: judged.about_ambiguity,
        judgment_reason: judged.reason || null,
        before_building: !codingStartedNow,
        title: mask(m.text).slice(0, 200),
        answer: `said: "${judged.answer}"`,
      });
      await say(judged.answer);
    }

    // (b) decisions
    const inbox = await client.tryCall('task.inbox', { state: 'pending', workflow_id: out.workflow_id });
    if (!inbox.ok) fail('inbox', 'could not read pending decisions', inbox.error);
    for (const t of inbox.ok ? inbox.result.tasks || [] : []) {
      const key = `${t.task_id}:${t.revision}`;
      if (answered.has(key)) continue;
      answered.add(key);
      const isChangeReview = t.action_key === 'document-type:review' && /of the change/i.test(t.title || '');

      const params = { task_id: t.task_id, expected_revision: t.revision, command_id: commandId() };
      const codingStarted =
        buildTracker.hasBuilt() ||
        /^(?:implement|code|coding|develop)/i.test(String(status?.current_stage ?? '')) ||
        (status?.stages || []).some((st) => /^(?:implement|code|coding|develop)/i.test(String(st.stage_id ?? '')) && st.state !== 'pending');
      const beforeBuilding = !codingStarted;
      let answer;
      let questionMeta = {};
      let clarificationRecords = null;
      if (t.kind === 'clarification') {
        const questions = findQuestions(t);
        let anyAboutAmbiguity = false;
        const answerList = [];
        clarificationRecords = [];
        for (const q of questions) {
          const qText = String(q.prompt ?? q.question ?? q.text ?? t.title ?? '');
          const qId = q.id ?? q.questionId ? String(q.id ?? q.questionId) : nextQuestionId();
          const qHash = questionTextHash(qText);
          const judged = await judgeQuestion(qText, 'daemon-clarification-gate', { task_id: t.task_id, question_id: qId });
          if (judged.about_ambiguity === true) anyAboutAmbiguity = true;
          answerList.push({
            questionId: q.id ?? q.questionId,
            answer: judged.answer,
          });
          clarificationRecords.push({
            kind: 'clarification',
            action_key: t.action_key,
            task_id: t.task_id,
            question_id: qId,
            ...(out.workflow_id ? { workflow_id: out.workflow_id } : {}),
            ...(qHash ? { question_sha256: qHash } : {}),
            title: mask(qText).slice(0, 200),
            answer: `answered (about_ambiguity=${judged.about_ambiguity}): "${judged.answer}"`,
            reason: t.reason ?? null,
            summary: String(t.summary ?? '').slice(0, 400),
            asked_by: 'workflow',
            prompted: true,
            about_ambiguity: judged.about_ambiguity,
            ...(judged.reason ? { judgment_reason: judged.reason } : {}),
            before_building: beforeBuilding,
          });
        }
        if (questions.length === 0) {
          const gateText = `${t.title ?? ''} ${t.summary ?? ''}`.trim();
          const qId = nextQuestionId();
          const qHash = questionTextHash(gateText);
          const judged = await judgeQuestion(gateText, 'daemon-clarification-gate', { task_id: t.task_id, question_id: qId });
          anyAboutAmbiguity = judged.about_ambiguity === true;
          clarificationRecords.push({
            kind: 'clarification',
            action_key: t.action_key,
            task_id: t.task_id,
            question_id: qId,
            ...(out.workflow_id ? { workflow_id: out.workflow_id } : {}),
            ...(qHash ? { question_sha256: qHash } : {}),
            title: mask(gateText).slice(0, 200),
            answer: `answered (about_ambiguity=${judged.about_ambiguity}): "${judged.answer}"`,
            reason: t.reason ?? null,
            summary: String(t.summary ?? '').slice(0, 400),
            asked_by: 'workflow',
            prompted: true,
            about_ambiguity: judged.about_ambiguity,
            ...(judged.reason ? { judgment_reason: judged.reason } : {}),
            before_building: beforeBuilding,
          });
        }
        params.response = 'accept';
        params.answers = answerList;
        params.clarified_requirement = anyAboutAmbiguity && task.clarification_answer
          ? `${task.request}\n\n${task.clarification_answer}`
          : task.request;
      } else if (t.kind === 'escalation') {
        escalationAnswers++;
        const escText = `${t.title ?? ''} ${t.summary ?? ''} ${t.reason ?? ''}`.trim();
        const escQs = questionSentences(escText);
        const escQid = escQs.length > 0 ? nextQuestionId() : null;
        const escQText = escQs.join(' ');
        const escQHash = escQText ? questionTextHash(escQText) : null;
        const escJudged = escQs.length > 0 ? await judgeQuestion(escQText, 'daemon-escalation', { task_id: t.task_id, question_id: escQid }) : null;
        const escAboutAmbiguity = escJudged ? escJudged.about_ambiguity : false;
        if (escalationAnswers > policy.decisions.escalation.max_per_run) {
          escalate({
            kind: 'escalation',
            action_key: t.action_key,
            ...(escQid ? { question_id: escQid } : {}),
            ...(out.workflow_id ? { workflow_id: out.workflow_id } : {}),
            ...(escQHash ? { question_sha256: escQHash } : {}),
            title: t.title,
            answer: 'none (limit reached; run stopped)',
            reason: t.reason ?? null,
            summary: String(t.summary ?? '').slice(0, 400),
            asked_by: 'workflow',
            prompted: true,
            about_ambiguity: escAboutAmbiguity,
            ...(escJudged?.reason ? { judgment_reason: escJudged.reason } : {}),
            before_building: beforeBuilding,
          });
          fail('escalation', `the app asked for help more than ${policy.decisions.escalation.max_per_run} time(s)`, `${t.title}: ${t.summary ?? ''}`);
          stop = 'escalation_limit';
          break;
        }
        params.response = policy.decisions.escalation.response;
        // Never leak clarification_answer on a generic escalation or unrelated question.
        params.feedback = escAboutAmbiguity === true && task.clarification_answer
          ? policy.decisions.escalation.feedback.replace('{clarification_answer}', task.clarification_answer).trim()
          : (escJudged?.answer || "I don't know; the ticket doesn't say. Use your best judgment and keep to the original request.");
        answer = `${params.response}: "${params.feedback}"`;
        questionMeta = {
          ...(escQid ? { question_id: escQid } : {}),
          ...(out.workflow_id ? { workflow_id: out.workflow_id } : {}),
          ...(escQHash ? { question_sha256: escQHash } : {}),
          asked_by: 'workflow',
          prompted: true,
          about_ambiguity: escAboutAmbiguity,
          ...(escJudged?.reason ? { judgment_reason: escJudged.reason } : {}),
          before_building: beforeBuilding,
        };
      } else {
        params.response = (policy.decisions[t.kind] || policy.decisions.acceptance).response;
        answer = params.response;
      }
      const asked = Date.now();
      // Plain accept / reject gates go through `tamma unattended approvals answer`; answers that
      // carry text (clarifications, an escalation's revision request) through task.respond.
      const plain = (params.response === 'accept' || params.response === 'reject') && t.kind !== 'clarification';
      const sent = plain ? await answerApproval(t.task_id, params.response === 'accept', null) : { ...(await client.tryCall('task.respond', params)), via: 'task.respond' };
      out.decision_latency_ms += Date.now() - asked;
      if (clarificationRecords) {
        for (const rec of clarificationRecords) {
          escalate({
            ...rec,
            sent_ok: sent.ok,
            via: sent.via,
            ...(sent.ok ? {} : { error: sent.error }),
          });
        }
      } else {
        escalate({
          kind: t.kind === 'acceptance' || t.kind === 'action' ? (isChangeReview ? 'review' : t.action_key === 'document-type:plan' ? 'plan' : t.action_key?.startsWith('effect:forge.pr.merge') ? 'merge' : t.kind) : t.kind,
          action_key: t.action_key,
          title: t.title,
          answer,
          reason: t.reason ?? null,
          summary: String(t.summary ?? '').slice(0, 400),
          ...questionMeta,
          sent_ok: sent.ok,
          via: sent.via,
          ...(sent.ok ? {} : { error: sent.error }),
        });
      }
      if (!sent.ok) fail('decision', `could not answer "${t.title}"`, sent.error);
    }
    if (stop) break;

    // (c) progress
    const s = await client.tryCall('workflow.status', { workflow_id: out.workflow_id });
    if (s.ok) {
      status = s.result;
      if (status.status === 'completed') {
        // Since v0.1.21 the app never moves a branch the person has checked out. With `main`
        // checked out, finished work ends "ready to merge": the app shows the `git merge`
        // command, the person runs it and presses "Check again" (workflow.resume). The runner
        // does exactly that, once per completion check, and counts it as needing the person.
        const check = await latestCompletionCheck(client, out.workflow_id);
        if (check && check.seq !== lastCheckSeq && check.payload.verdict === 'ready_to_merge') {
          lastCheckSeq = check.seq;
          if (mergeByHand >= (policy.limits.max_merge_by_hand ?? 2)) {
            fail('ready_to_merge', 'the work stayed "ready to merge" after the runner merged it', String(check.payload.summary ?? '').slice(0, 600));
            break;
          }
          mergeByHand++;
          const command = check.payload.ready_to_merge?.command ?? check.payload.next_step?.command ?? '';
          const m = /^git merge (tamma\/[A-Za-z0-9._\/-]+)$/.exec(String(command).trim());
          const asked = Date.now();
          const merged = m ? run('git', ['merge', '--quiet', '--no-edit', m[1]], { cwd: projectDir }) : null;
          const resumed = merged?.ok ? await client.tryCall('workflow.resume', { workflow_id: out.workflow_id, wait: false }) : null;
          out.decision_latency_ms += Date.now() - asked;
          escalate({
            kind: 'merge_by_hand',
            action_key: 'completion:ready_to_merge',
            title: 'Ready to merge — your work is on its branch',
            answer: m ? (merged.ok ? `ran "${command}", then Check again` : `"${command}" failed`) : `not run: unexpected command "${String(command).slice(0, 120)}"`,
            summary: String(check.payload.summary ?? '').slice(0, 400),
            sent_ok: Boolean(resumed?.ok),
            ...(resumed && !resumed.ok ? { error: resumed.error } : {}),
          });
          if (!m || !merged.ok) {
            fail('ready_to_merge', 'the runner could not merge the branch the app named', m ? merged.out.trim().slice(0, 600) : String(command));
            break;
          }
          if (!resumed.ok) {
            fail('ready_to_merge', 'Check again (workflow.resume) failed', resumed.error);
            break;
          }
          await sleep(policy.limits.poll_interval_ms);
          continue;
        }
      }
      if (TERMINAL.has(status.status)) break;
    } else {
      fail('status', 'could not read the work status', s.error);
      stop = 'status_error';
    }
    await sleep(policy.limits.poll_interval_ms);
  }

  // ---- 3. how it ended -----------------------------------------------------------------------
  if (stop === 'timeout') {
    fail('timeout', `not finished after ${policy.limits.run_timeout_minutes} minutes`, `last status: ${status?.status}; stage ${status?.stage_index}`);
  }
  if (stop) {
    // Leave nothing running: cancel the work the app still has in flight.
    const c = await client.tryCall('workflow.cancel', { workflow_id: out.workflow_id, reason: `benchmark runner stopped the run: ${stop}` });
    out.cancelled_by_runner = c.ok ? true : `cancel failed: ${c.error}`;
    const s = await client.tryCall('workflow.status', { workflow_id: out.workflow_id });
    if (s.ok) status = s.result;
  }
  out.ended_at = nowIso();
  out.stopped_by_runner = stop ?? null;
  out.final_status = stop === 'isolation_violation' ? 'isolation_violation' : (status?.status ?? null);
  out.finished = status?.status === 'completed' && !stop;
  if (status && status.status !== 'completed' && !stop) {
    const failedStage = (status.stages || []).find((st) => st.failure || st.state === 'failed');
    fail('workflow', `the work ended as "${status.status}"`, JSON.stringify(failedStage?.failure ?? status.escalation ?? failedStage ?? {}).slice(0, 1200));
  }
  if (status) {
    out.final_workflow = {
      status: status.status,
      definition_id: status.definition_id,
      stages: (status.stages || []).map((st) => ({ stage: st.stage_id, state: st.state, failure: st.failure ?? null })),
      review_history: (status.review_history || []).map((r) => ({
        kind: r.kind,
        verdict: r.verdict,
        reviewers: (r.reviewers || []).map((x) => ({ provider: x.provider, account: mask(String(x.account ?? '')), verdict: x.verdict })),
        issues: (r.issues || []).length,
        responses: (r.responses || []).length,
      })),
      merge: status.outputs?.merge ? { merged: status.outputs.merge.merged ?? null, mode: status.outputs.merge.mode ?? null, head: status.outputs.merge.head ?? null, base: status.outputs.merge.base ?? null } : null,
      push: status.outputs?.push ?? null,
      pr: status.outputs?.pr ?? null,
      implement: status.outputs?.implement
        ? {
            authors: status.outputs.implement.authors ?? null,
            red_passed: status.outputs.implement.red?.passed ?? null,
            green_passed: status.outputs.implement.green?.passed ?? null,
            fixes: (status.outputs.implement.fixes || []).length,
          }
        : null,
    };
  }
  // Reconcile all recorded escalations against the full event replay using the shared
  // wait-window tracker and first-source-change logic (fixing relayed post-start chat.ask
  // and preceding ACT.FILES.CHANGED edits in worktrees while preserving original timestamps & ids).
  const fullEvents = await replayAllFromClient(client);
  if (fullEvents.length > 0) {
    // Also check any worktrees that first appeared during the final replay.
    if (!inspectWorktreeEvents(fullEvents)) {
      out.stopped_by_runner = 'isolation_violation';
      out.final_status = 'isolation_violation';
      out.finished = false;
    }
    out.escalations = reconcileDaemonEscalations(out.escalations, fullEvents, {
      projectId,
      workflowId: out.workflow_id,
      projectDir,
      worktreesDir: places.worktrees,
    });
  }
  return out;
}

async function replayAllFromClient(client) {
  const all = [];
  let cursor = 0;
  for (let i = 0; i < 200; i++) {
    const page = await client.tryCall('events.replay', { after_seq: cursor, limit: 256 });
    if (!page.ok) break;
    const evs = page.result?.events || [];
    all.push(...evs);
    if (!page.result?.has_more || page.result.next_after_seq === cursor || evs.length === 0) break;
    cursor = page.result.next_after_seq;
  }
  return all;
}

/** The newest WORKFLOW.COMPLETION.CHECKED event for this work, or null. */
async function latestCompletionCheck(client, workflowId) {
  let last = null;
  let cursor = 0;
  for (let i = 0; i < 200; i++) {
    const page = await client.tryCall('events.replay', { after_seq: cursor, limit: 128, types: ['WORKFLOW.COMPLETION.CHECKED'] });
    if (!page.ok) return last;
    for (const e of page.result.events || []) if (e.payload?.workflow_id === workflowId) last = e;
    if (!page.result.has_more || page.result.next_after_seq === cursor) break;
    cursor = page.result.next_after_seq;
  }
  return last;
}

/** The app's own note that the orchestrator's chain had no usable account, or null. */
async function orchestratorExhausted(client) {
  const page = await client.tryCall('events.replay', { after_seq: 0, limit: 128, types: ['PROVIDER_FAILOVER.CHAIN.EXHAUSTED'] });
  const e = (page.ok ? page.result.events || [] : []).findLast((x) => x.payload?.chainId === 'desktop-orchestrator');
  if (!e) return null;
  const why = (e.payload.decisions || []).flatMap((d) => (d.exclusions || []).map((x) => ({ account: d.instance_id, model: d.model, reason: x.reason, window: x.window ?? null, resets_at: x.resets_at_ms ? new Date(x.resets_at_ms).toISOString() : null })));
  return { detail: String(e.payload.detail ?? '').slice(0, 600), exclusions: why };
}
