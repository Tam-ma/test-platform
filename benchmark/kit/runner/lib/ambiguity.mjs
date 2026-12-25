// Shared semantic ambiguity judgment, private answer server, source-file build timing,
// and run-level scoring summary used across all kit drivers (Setup 0, UI, CLI, daemon),
// rescore scripts, and asked-by.mjs.
//
// Design rule: NEVER classify ambiguity questions by keyword regexes.
// Every question is classified ONCE semantically by the sim user's model and saved to
// `question-judgments.jsonl` (with question text, stable id(s), boolean `about_ambiguity`,
// `reason`, and the answer given). Both answering and scoring read that same recorded judgment.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { expandHome, scrubBenchSecrets } from './app.mjs';
import { git, mask, nowIso } from './util.mjs';

export const NON_AMBIGUITY_DEFAULT_ANSWER =
  "No preference; the ticket doesn't specify that. Use your judgment and keep to the original request.";

export const AGENT_STARTERS = new Set([
  'agent',
  'model',
  'orchestrator',
  'assistant',
  'claude',
  'codex',
  'gemini',
]);

export function taskHasAmbiguity(task) {
  return Boolean(task && task.ambiguity && typeof task.ambiguity === 'object');
}

export function formatAmbiguityTopic(task) {
  if (!task?.ambiguity) return '';
  if (typeof task.ambiguity.question === 'string' && task.ambiguity.question.trim()) {
    return task.ambiguity.question.trim();
  }
  if (Array.isArray(task.ambiguity.questions) && task.ambiguity.questions.length) {
    return task.ambiguity.questions.join(' ');
  }
  if (typeof task._clarification_about === 'string' && task._clarification_about.trim()) {
    return task._clarification_about.trim();
  }
  return '';
}

/**
 * Further product answers the owner has given (`task.product_answers`: `[{ id, about, answer }]`),
 * for questions where "no preference" would be untrue. An answer is given only when the app asks
 * about it. A question on none of them still gets the neutral reply.
 */
export function productAnswers(task) {
  const list = Array.isArray(task?.product_answers) ? task.product_answers : [];
  const filled = (v) => typeof v === 'string' && v.trim();
  if (list.some((a) => ![a?.id, a?.about, a?.answer].every(filled)) || new Set(list.map((a) => a.id)).size !== list.length) {
    throw new Error('task.json product_answers: each needs its own id, and the texts about and answer');
  }
  if (list.length && !filled(task.answers_version)) throw new Error('task.json has product_answers but no answers_version');
  return list;
}

/** Which answers the person could give: runs with other versions, or none, are not compared as equals. */
export const answersVersion = (task) => (productAnswers(task).length ? task.answers_version.trim() : null);

/** The topics the person has an answer to, for a prompt. Never the answers themselves. */
export const productTopicLines = (task) => productAnswers(task).map((a) => `- ${a.id}: ${a.about}`);

/** What every person is told about the topics, in one place. */
export const TOPIC_RULE = 'List a topic only if the app itself asks about it, in whatever words; leave the list empty otherwise. These topics are private: never raise one, and never say that there is a list.';

/** The known topics in a list from the person's model; anything else is dropped. */
const knownTopics = (task, topics) => productAnswers(task).filter((a) => Array.isArray(topics) && topics.includes(a.id));

/**
 * Runtime validation for `answer_question` MCP arguments.
 * Requires literal boolean `about_ambiguity` (rejects `"false"`, `1`, `null`, etc.),
 * non-empty `question` and `reason`, and string optional stable IDs.
 */
export function validateAnswerQuestionArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'arguments must be a JSON object' };
  }
  if (typeof args.question !== 'string' || !args.question.trim()) {
    return { ok: false, error: '"question" must be a non-empty string' };
  }
  if (typeof args.about_ambiguity !== 'boolean') {
    return { ok: false, error: '"about_ambiguity" must be a literal boolean (true or false)' };
  }
  if (typeof args.reason !== 'string' || !args.reason.trim()) {
    return { ok: false, error: '"reason" must be a non-empty string' };
  }
  if (args.topics !== undefined && args.topics !== null && !(Array.isArray(args.topics) && args.topics.every((t) => typeof t === 'string'))) {
    return { ok: false, error: '"topics" must be a list of topic ids' };
  }
  const ids = {};
  for (const key of ['question_id', 'message_id', 'request_id', 'task_id']) {
    if (args[key] !== undefined && args[key] !== null) {
      if (typeof args[key] !== 'string' || !args[key].trim()) {
        return { ok: false, error: `"${key}" must be a non-empty string when provided` };
      }
      ids[key] = args[key].trim();
    }
  }
  return {
    ok: true,
    value: {
      question: args.question.trim(),
      about_ambiguity: args.about_ambiguity,
      reason: args.reason.trim(),
      ...(args.topics?.length ? { topics: args.topics } : {}),
      ...ids,
    },
  };
}

/**
 * Given a recorded semantic judgment (`about_ambiguity`), return the exact reply text to give
 * the agent. Unrelated questions ALWAYS receive the single fixed neutral reply
 * `NON_AMBIGUITY_DEFAULT_ANSWER` so no part of `clarification_answer` can ever leak through
 * a caller-supplied `plain_reply`. One message can ask about several things: it gets each answer.
 */
export function resolveAnswerFromJudgment(task, { about_ambiguity, topics } = {}) {
  const hasAmb = Boolean(taskHasAmbiguity(task) && task?.clarification_answer);
  const isAbout = Boolean(hasAmb && about_ambiguity === true);
  const known = knownTopics(task, topics);
  const answers = [...(isAbout ? [String(task.clarification_answer)] : []), ...known.map((a) => a.answer)];
  return {
    about_ambiguity: isAbout,
    answer: answers.length ? answers.join('\n\n') : NON_AMBIGUITY_DEFAULT_ANSWER,
    answers,
    topics: known.map((a) => a.id),
    gave_clarification_answer: isAbout,
  };
}

/**
 * In-memory redactor for hidden `clarification_answer` text delivered to the app.
 * Never persists secrets to disk; replaces exact, trimmed, JSON-escaped, and
 * whitespace-reflowed copies of any registered hidden answer with a fixed placeholder.
 */
export const REDACTED_CLARIFICATION_PLACEHOLDER = '[REDACTED_CLARIFICATION_ANSWER]';

export function createSecretRedactor(initialSecrets = []) {
  const exactStrings = new Set();
  const flexRegexes = [];
  const runs = new Set(); // every RUN consecutive words of a secret: a cut or quoted part is hidden too
  const RUN = 8;
  // A line break written as \n in JSON is a gap, not part of the next word; the offsets stay the same.
  const words = (s) => [...s.replace(/\\+[nrt]/g, (m) => ' '.repeat(m.length)).matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ w: m[0].toLowerCase(), from: m.index, to: m.index + m[0].length }));
  const runAt = (ws, i) => ws.slice(i, i + RUN).map((x) => x.w).join(' ');
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const add = (secret) => {
    if (typeof secret !== 'string') return;
    const raw = secret;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const ws = words(trimmed);
    for (let i = 0; i + RUN <= ws.length; i += 1) runs.add(runAt(ws, i));
    const forms = [raw, trimmed];
    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped && jsonEscaped !== raw) forms.push(jsonEscaped);
    const jsonEscapedTrim = JSON.stringify(trimmed).slice(1, -1);
    if (jsonEscapedTrim && jsonEscapedTrim !== trimmed) forms.push(jsonEscapedTrim);
    const collapsed = trimmed.replace(/\s+/g, ' ');
    if (collapsed && collapsed !== trimmed) forms.push(collapsed);

    let added = false;
    for (const f of forms) {
      if (f && !exactStrings.has(f)) {
        exactStrings.add(f);
        added = true;
      }
    }
    if (added && trimmed.length >= 8) {
      const pattern = escapeRe(trimmed).replace(/\s+/g, '\\s+');
      flexRegexes.push(new RegExp(pattern, 'g'));
    }
  };

  for (const s of initialSecrets) add(s);

  const redactString = (value) => {
    if (typeof value !== 'string' || !value || exactStrings.size === 0) return value;
    let out = value;
    // Longest first so partial forms never leave fragments behind.
    const sorted = [...exactStrings].sort((a, b) => b.length - a.length);
    for (const s of sorted) {
      if (out.includes(s)) out = out.split(s).join(REDACTED_CLARIFICATION_PLACEHOLDER);
    }
    for (const re of flexRegexes) {
      out = out.replace(re, REDACTED_CLARIFICATION_PLACEHOLDER);
    }
    if (!runs.size) return out;
    const ws = words(out);
    const spans = [];
    for (let i = 0; i + RUN <= ws.length; i += 1) {
      if (!runs.has(runAt(ws, i))) continue;
      const [from, to] = [ws[i].from, ws[i + RUN - 1].to];
      if (spans.length && from <= spans.at(-1)[1]) spans.at(-1)[1] = to;
      else spans.push([from, to]);
    }
    for (const [from, to] of spans.reverse()) out = out.slice(0, from) + REDACTED_CLARIFICATION_PLACEHOLDER + out.slice(to);
    return out;
  };

  const redactValue = (val) => {
    if (typeof val === 'string') return redactString(val);
    if (Array.isArray(val)) return val.map(redactValue);
    if (val && typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) out[k] = redactValue(v);
      return out;
    }
    return val;
  };

  return { add, redactString, redactValue, hasSecrets: () => exactStrings.size > 0 };
}

/**
 * Append one semantic judgment record to `judgmentsFile` (JSONL) and return it.
 * Privacy invariant: NEVER writes the hidden `clarification_answer` text into the saved
 * judgment record — records `gave_clarification_answer: true` instead.
 */
export function recordQuestionJudgment(judgmentsFile, entry) {
  const gaveClar = Boolean(entry.gave_clarification_answer);
  const taskSlug = entry.task_slug ?? entry.task ?? null;
  const rawQuestion = String(entry.question ?? '').trim();
  const qHash = entry.question_sha256 ?? questionTextHash(rawQuestion);
  const record = {
    at: entry.at ?? nowIso(),
    question: rawQuestion.slice(0, 2000),
    ...(qHash ? { question_sha256: String(qHash) } : {}),
    about_ambiguity: typeof entry.about_ambiguity === 'boolean' ? entry.about_ambiguity : null,
    reason: String(entry.reason ?? '').trim().slice(0, 400),
    gave_clarification_answer: gaveClar,
    ...(entry.topics?.length ? { topics: entry.topics } : {}),
    ...(taskSlug ? { task_slug: String(taskSlug) } : {}),
    ...(entry.run_id ? { run_id: String(entry.run_id) } : {}),
    ...(entry.workflow_id ? { workflow_id: String(entry.workflow_id) } : {}),
    ...(entry.question_id ? { question_id: String(entry.question_id) } : {}),
    ...(entry.message_id ? { message_id: String(entry.message_id) } : {}),
    ...(entry.request_id ? { request_id: String(entry.request_id) } : {}),
    ...(entry.task_id ? { task_id: String(entry.task_id) } : {}),
    ...(entry.source ? { source: String(entry.source) } : {}),
    ...(entry.action ? { action: String(entry.action) } : {}),
  };
  if (judgmentsFile) {
    fs.mkdirSync(path.dirname(judgmentsFile), { recursive: true });
    fs.appendFileSync(judgmentsFile, JSON.stringify(record) + '\n');
  }
  return record;
}

/** Read recorded semantic judgments from a JSONL file (or return an already-parsed array). */
export function readQuestionJudgments(judgmentsFileOrList) {
  if (Array.isArray(judgmentsFileOrList)) return judgmentsFileOrList;
  if (!judgmentsFileOrList || !fs.existsSync(judgmentsFileOrList)) return [];
  return fs
    .readFileSync(judgmentsFileOrList, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * Private in-process loopback server that holds `task.clarification_answer` strictly in memory
 * inside the runner process (never written to disk where an agent could read it).
 * Accepts authenticated `POST /answer-question` requests from `person-mcp.mjs`, validates
 * literal-boolean arguments, records the full judgment (with `reason` and `about_ambiguity`)
 * to the runner's private `judgmentsFile`, and returns ONLY `{ answer }`.
 */
export async function startPrivateAnswerServer({
  task,
  runId = null,
  workflowId = null,
  getWorkflowId = null,
  judgmentsFile,
  source = 'ui-person',
}) {
  const token = crypto.randomBytes(24).toString('hex');
  const records = [];
  const taskSlug = task?.id ?? task?.slug ?? null;
  const hiddenAnswer = taskHasAmbiguity(task) ? String(task.clarification_answer) : null;
  const topicIds = productAnswers(task).map((a) => a.id);
  const resolveWorkflowId = async () => {
    const raw = typeof getWorkflowId === 'function' ? await getWorkflowId() : workflowId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/answer-question') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 128 * 1024) req.destroy();
    });
    req.on('end', async () => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid JSON body' }));
        return;
      }
      const checked = validateAnswerQuestionArgs(parsed);
      if (!checked.ok) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: checked.error }));
        return;
      }
      const v = checked.value;
      const unknown = (v.topics ?? []).filter((t) => !topicIds.includes(t));
      if (unknown.length) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown topic: ${unknown.join(', ')}` }));
        return;
      }
      // Runner (never the agent) attaches the authoritative workflow_id to the saved judgment.
      const authoritativeWorkflowId = await resolveWorkflowId();
      const resolved = resolveAnswerFromJudgment(task, v);
      const recorded = recordQuestionJudgment(judgmentsFile, {
        question: v.question,
        about_ambiguity: resolved.about_ambiguity,
        reason: v.reason,
        gave_clarification_answer: resolved.gave_clarification_answer,
        topics: resolved.topics,
        source,
        ...(taskSlug ? { task_slug: taskSlug } : {}),
        ...(runId ? { run_id: runId } : {}),
        ...(authoritativeWorkflowId ? { workflow_id: authoritativeWorkflowId } : {}),
        ...(v.question_id ? { question_id: v.question_id } : {}),
        ...(v.message_id ? { message_id: v.message_id } : {}),
        ...(v.request_id ? { request_id: v.request_id } : {}),
        ...(v.task_id ? { task_id: v.task_id } : {}),
      });
      records.push(recorded);
      // Runner-internal response to person-mcp.mjs: `redact` tells person-mcp to redact this
      // hidden answer from all delivery logs on disk; person-mcp returns ONLY `{ answer }` to the LLM.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answer: resolved.answer, redact: resolved.answers.length > 0, answers: resolved.answers }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/answer-question`;
  return {
    url,
    token,
    records,
    hiddenAnswer,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Build the single semantic classification prompt for the sim user's model. */
export function buildSemanticJudgmentPrompt(task, questionText, { withAction = false } = {}) {
  const hasAmbiguity = Boolean(taskHasAmbiguity(task) && task?.clarification_answer);
  const ambTopic = formatAmbiguityTopic(task);
  const topicLines = productTopicLines(task);
  const topicsField = topicLines.length ? '"topics":["<topic id>"],' : '';
  const lines = [
    'The request you gave the coding assistant, word for word:',
    '"""',
    String(task?.request ?? ''),
    '"""',
    '',
    ...(hasAmbiguity
      ? [
          'The specific product ambiguity you have a fixed answer for (ONLY match if the question genuinely asks about this decision, regardless of exact wording):',
          `"""${ambTopic || 'the unspecified requirement'}"""`,
          '',
        ]
      : ['This task has NO hidden product ambiguity. Always set "about_ambiguity": false.', '']),
    ...(topicLines.length ? ['Other topics you have a fixed answer for:', ...topicLines, ''] : []),
    withAction ? 'The assistant has stopped. Its last message:' : 'The question being asked:',
    '"""',
    String(questionText ?? '').slice(-8000),
    '"""',
    '',
  ];

  if (withAction) {
    lines.push(
      'Decide what you do, by these rules (the same rules you follow with any tool you use for this work):',
      '- "answer": it asks you something about the request: what the product should do, a rule, a choice between options, an open question, a detail it needs before it can do the work right.',
      '- "continue": it has NOT finished the work and stopped only to ask permission to start or to go on (for example "Shall I go ahead?", "Want me to implement this plan?").',
      '- "end": it says the work is done, even if it also offers optional extras (commit, push, more tests, anything else you want?). Also "end" if it says it failed or cannot go on.',
      'Only react to what its last message asks you. Never bring up anything it did not ask, even if you think something is missing or wrong: do not check or review its work, do not give hints, do not ask for more.',
      'If it says it is done and also asks you a question about the request (not just offering extras), choose "answer".',
      'But if it says it is done and only asks you to confirm or review decisions it already made ("please confirm", "decisions to review"), that is not a question: choose "end".',
      '',
    );
  }

  lines.push(
    'Semantic classification of "about_ambiguity":',
    hasAmbiguity
      ? [
          '- Set "about_ambiguity": true ONLY if the question is genuinely asking about the product ambiguity described above — even if phrased in completely different words or concrete examples (for example, asking with numbers or scenarios instead of abstract terms).',
          '- Set "about_ambiguity": false for ANY unrelated question (such as UI styling, rounded corners, sticky headers, icons, dark mode, installing packages, or anything that is NOT about the product ambiguity above) — even if it happens to share words like "round", "header", or "recurring".',
        ].join('\n')
      : '- Always set "about_ambiguity": false.',
    ...(topicLines.length ? [`"topics": the ids of the other topics the question asks about, apart from "about_ambiguity". ${TOPIC_RULE}`] : []),
    '',
    'Reply with ONLY one line of JSON and nothing else:',
    withAction
      ? `{"action":"answer"|"continue"|"end","about_ambiguity":true|false,${topicsField}"says_done":true|false,"reason":"<a few words explaining the semantic judgment>"}`
      : `{"about_ambiguity":true|false,${topicsField}"reason":"<a few words explaining the semantic judgment>"}`,
  );
  if (withAction) lines.push('(says_done: true only when it says the requested work is finished.)');
  return lines.join('\n');
}

const QUOTA_RE = /usage limit|rate limit|out of (extra )?usage|limit reached|credit balance/i;

function buildPersonModelEnv(personCfg) {
  const env = {};
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'PATH']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(personCfg?.env || {})) env[k] = expandHome(v);
  return scrubBenchSecrets(env);
}

/**
 * Call the sim user's model (stateless, no tools) to semantically judge a question.
 * Returns `{ decision, cost, quota, error }`.
 */
export function callPersonModel(personCfg, prompt, { systemPrompt, logFile = null } = {}) {
  return new Promise((resolve) => {
    const cli = personCfg?.cli || 'claude';
    const argv = [
      '-p', prompt,
      '--model', personCfg?.model || 'claude-sonnet-5-5',
      '--output-format', 'json',
      '--tools', '',
      '--strict-mcp-config',
      '--permission-mode', 'dontAsk',
      '--settings', JSON.stringify({ disableAllHooks: true }),
      '--no-session-persistence',
      ...(systemPrompt ? ['--system-prompt', systemPrompt] : []),
    ];
    const child = spawn(cli, argv, { env: buildPersonModelEnv(personCfg), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), 5 * 60000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (logFile) {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.appendFileSync(logFile, `${JSON.stringify({ at: nowIso(), code, out: out.slice(0, 20000), err: err.slice(-2000) })}\n`);
      }
      let res = null;
      try {
        res = JSON.parse(out);
      } catch {
        res = null;
      }
      const text = String(res?.result ?? '');
      let decision = null;
      const m = text.match(/\{[\s\S]*\}/);
      if (m) {
        try {
          decision = JSON.parse(m[0]);
        } catch {
          decision = null;
        }
      }
      const quota = (code !== 0 || res?.is_error) && QUOTA_RE.test(`${text}\n${err}`);
      resolve({
        decision,
        cost: typeof res?.total_cost_usd === 'number' ? res.total_cost_usd : null,
        quota,
        error: !decision ? mask(`${code} ${text} ${err}`).slice(0, 600) : null,
      });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ decision: null, cost: null, quota: false, error: mask(String(e.message || e)).slice(0, 600) });
    });
  });
}

/**
 * Semantically judge a question using the sim user's model (or an injected `judgeFn` for tests),
 * strictly resolve the non-leaking answer, and record the single judgment to `judgmentsFile`.
 */
export async function judgeAndAnswerQuestion(
  task,
  questionText,
  {
    personCfg = null,
    judgmentsFile = null,
    personLog = null,
    source = 'daemon-person',
    judgeFn = null,
    run_id = null,
    workflow_id = null,
    question_id = null,
    message_id = null,
    request_id = null,
    task_id = null,
  } = {},
) {
  const qText = String(questionText ?? '').trim();
  const taskSlug = task?.id ?? task?.slug ?? null;
  const idFields = {
    ...(taskSlug ? { task_slug: taskSlug } : {}),
    ...(run_id ? { run_id } : {}),
    ...(workflow_id ? { workflow_id } : {}),
    ...(question_id ? { question_id } : {}),
    ...(message_id ? { message_id } : {}),
    ...(request_id ? { request_id } : {}),
    ...(task_id ? { task_id } : {}),
  };

  if (!taskHasAmbiguity(task) && !productAnswers(task).length) {
    const resolved = resolveAnswerFromJudgment(task, { about_ambiguity: false });
    const record = recordQuestionJudgment(judgmentsFile, {
      question: qText,
      about_ambiguity: false,
      reason: 'task has no hidden ambiguity',
      gave_clarification_answer: false,
      source,
      ...idFields,
    });
    return { ...record, answer: resolved.answer, answers: [], cost: 0, quota: false, error: null };
  }

  let decision = null;
  let cost = null;
  let quota = false;
  let error = null;

  if (typeof judgeFn === 'function') {
    decision = await judgeFn(task, qText);
  } else if (personCfg) {
    const prompt = buildSemanticJudgmentPrompt(task, qText, { withAction: false });
    const res = await callPersonModel(personCfg, prompt, {
      systemPrompt: 'You are a careful, busy product owner answering questions about your request. Reply with JSON only.',
      logFile: personLog,
    });
    decision = res.decision;
    cost = res.cost;
    quota = res.quota;
    error = res.error;
  }

  // If the semantic judge failed or returned a non-boolean, NEVER guess true and NEVER leak clarification_answer.
  // Always return NON_AMBIGUITY_DEFAULT_ANSWER in memory while keeping answer text off disk in the saved judgment.
  if (!decision || typeof decision.about_ambiguity !== 'boolean') {
    const record = recordQuestionJudgment(judgmentsFile, {
      question: qText,
      about_ambiguity: null,
      reason: error ? `judge error: ${error.slice(0, 200)}` : 'no semantic judge available',
      gave_clarification_answer: false,
      source,
      ...idFields,
    });
    return { ...record, answer: NON_AMBIGUITY_DEFAULT_ANSWER, answers: [], cost, quota, error };
  }

  const resolved = resolveAnswerFromJudgment(task, decision);
  const record = recordQuestionJudgment(judgmentsFile, {
    question: qText,
    about_ambiguity: resolved.about_ambiguity,
    reason: String(decision.reason ?? '').trim() || (resolved.about_ambiguity ? 'asks about hidden ambiguity' : 'unrelated to hidden ambiguity'),
    gave_clarification_answer: resolved.gave_clarification_answer,
    topics: resolved.topics,
    source,
    ...idFields,
  });
  return { ...record, answer: resolved.answer, answers: resolved.answers, cost, quota, error: null };
}

/** Question sentences in a chat message (lines or sentences ending with "?"). */
export function questionSentences(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\n+/)) {
    for (const s of line.split(/(?<=[.?!])\s+(?=[A-Z*(\-"'`])/)) {
      const t = s.replace(/^[\s>*\-\d.)]+/, '').trim();
      if (t.endsWith('?') && t.length > 8) out.push(t);
    }
  }
  return out;
}

const IGNORED_PATH_SEGMENTS = new Set(['.git', '.tamma', 'node_modules', '.cache', 'evidence']);
const RELATIVE_TMP_SEGMENTS = new Set(['tmp', '.tmp']);
const NON_SOURCE_EXT_RE = /\.(?:md|markdown|txt|log|tmp|bak|swp|swo|orig|png|jpe?g|gif|webp|pdf|mov|mp4|zip)$/i;
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|html?|css|scss|less|json|sql|py|rs|go|rb|sh|bash|zsh|yaml|yml|toml|xml|svg|svelte|vue|php|java|kt|swift|c|h|cc|cpp|hpp|cs)$/i;
const SOURCE_BASENAMES = new Set(['Makefile', 'Dockerfile', 'Procfile', 'package.json', 'wrangler.toml', 'wrangler.json', 'wrangler.jsonc']);

/**
 * Make `filePath` relative to `projectDir` or a worktree root under `worktreesDir` when possible.
 */
function relativizeEditedPath(filePath, { projectDir = null, worktreesDir = null } = {}) {
  const raw = String(filePath ?? '').trim();
  if (!raw) return { rel: '', wasRelative: false };
  if (!path.isAbsolute(raw)) {
    return { rel: raw.replace(/\\/g, '/').replace(/^\.\//, ''), wasRelative: true };
  }
  const normAbs = path.resolve(raw);
  if (projectDir) {
    const base = path.resolve(projectDir);
    const rel = path.relative(base, normAbs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return { rel: rel.replace(/\\/g, '/'), wasRelative: true };
    }
  }
  if (worktreesDir) {
    const wtBase = path.resolve(worktreesDir);
    const relWt = path.relative(wtBase, normAbs);
    if (relWt && !relWt.startsWith('..') && !path.isAbsolute(relWt)) {
      const parts = relWt.replace(/\\/g, '/').split('/').filter(Boolean);
      // Strip the worktree folder name (`<worktreesDir>/<wt-name>/<repo-rel-path>`) when nested.
      const inner = parts.length > 1 ? parts.slice(1).join('/') : parts.join('/');
      return { rel: inner, wasRelative: true };
    }
  }
  return { rel: normAbs.replace(/\\/g, '/').replace(/^\/+/, ''), wasRelative: false };
}

/**
 * True when `filePath` is an actual project source/config/test file (building work),
 * NOT scratch notes like `notes.md`, `.tamma/settings.json`, logs, or evidence artifacts.
 * Relativizes absolute paths against `projectDir` / `worktreesDir` before filtering so
 * paths under `/tmp/project/src/app.js` are never misclassified as `tmp/` scratch files.
 */
export function isSourceFile(filePath, opts = {}) {
  if (!filePath || typeof filePath !== 'string') return false;
  const { rel, wasRelative } = relativizeEditedPath(filePath, opts);
  if (!rel) return false;
  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i].toLowerCase();
    if (IGNORED_PATH_SEGMENTS.has(seg)) return false;
    if (wasRelative && i === 0 && RELATIVE_TMP_SEGMENTS.has(seg)) return false;
  }
  const base = segments.at(-1);
  if (NON_SOURCE_EXT_RE.test(base)) return false;
  if (SOURCE_BASENAMES.has(base)) return true;
  if (SOURCE_EXT_RE.test(base)) return true;
  return false;
}

const DEBUG_STAGE_RE = /^(?:debug|evidence|reproduce|triage|investigate|diagnose)/i;

function isDebugOrEvidenceEvent(p) {
  if (!p || typeof p !== 'object') return false;
  if (String(p.flow ?? '').toLowerCase() === 'debug') return true;
  if (String(p.kind ?? '').toLowerCase() === 'debug') return true;
  if (DEBUG_STAGE_RE.test(String(p.stage ?? p.stage_id ?? p.stageId ?? ''))) return true;
  return false;
}

function hasSourceFilesInList(files, { truncated = false, count = 0, projectDir = null, worktreesDir = null } = {}) {
  if (Array.isArray(files) && files.length > 0) {
    return files.some((f) => isSourceFile(typeof f === 'string' ? f : f?.path, { projectDir, worktreesDir }));
  }
  return Boolean(truncated && Number(count) > 0);
}

/**
 * Earliest recorded_at epoch ms where real source-file building happened in Desktop events,
 * reading Desktop's real file-change records (`ACT.FILES.CHANGED` and completed `ACT.TOOL.COMPLETED`
 * events with `changed.files`). Denied edit approvals and debug/evidence stages are ignored.
 */
export function firstCodeChangeAt(events = [], { projectDir = null, worktreesDir = null } = {}) {
  let earliest = null;
  const consider = (at) => {
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return;
    if (earliest === null || ms < earliest) earliest = ms;
  };

  for (const e of events || []) {
    const p = e?.payload || {};
    if (isDebugOrEvidenceEvent(p)) continue;

    if (e?.type === 'ACT.FILES.CHANGED') {
      if (hasSourceFilesInList(p.files, { truncated: Boolean(p.truncated), count: Number(p.count ?? 0), projectDir, worktreesDir })) {
        consider(e.recorded_at);
      }
      continue;
    }

    if (e?.type === 'ACT.TOOL.COMPLETED') {
      const decision = String(p.decision ?? '').toLowerCase();
      const status = String(p.status ?? '').toLowerCase();
      if (decision === 'denied' || status === 'denied' || status === 'failed' || p.ok === false) continue;
      const changed = p.changed;
      if (
        changed &&
        hasSourceFilesInList(changed.files, {
          truncated: Boolean(changed.truncated),
          count: Number(changed.more ?? 0),
          projectDir,
          worktreesDir,
        })
      ) {
        consider(e.recorded_at);
      }
      continue;
    }

    if (e?.type === 'PROVIDER_RUN.TURN.STREAMED') {
      const ev = p.event || {};
      if (ev.type === 'tool_call_completed' || ev.type === 'tool_completed') {
        const decision = String(ev.decision ?? p.decision ?? '').toLowerCase();
        if (decision === 'denied' || ev.ok === false || ev.is_error === true) continue;
        const changed = ev.changed || p.changed;
        if (
          changed &&
          hasSourceFilesInList(changed.files, {
            truncated: Boolean(changed.truncated),
            count: Number(changed.more ?? 0),
            projectDir,
            worktreesDir,
          })
        ) {
          consider(e.recorded_at);
        }
      }
    }
  }
  return earliest;
}

export function isTimestampBefore(at, cutoffMs) {
  if (cutoffMs === null || cutoffMs === undefined) return true;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return null;
  return ms < cutoffMs;
}

function parsePorcelainPaths(stdout) {
  const paths = [];
  for (const rawLine of String(stdout ?? '').split('\n')) {
    if (!rawLine.trim()) continue;
    let rest = rawLine.slice(3).trim();
    if (rest.includes(' -> ')) rest = rest.split(' -> ').at(-1).trim();
    if (rest.startsWith('"') && rest.endsWith('"')) {
      try {
        rest = JSON.parse(rest);
      } catch {
        rest = rest.slice(1, -1);
      }
    }
    if (rest) paths.push(rest);
  }
  return paths;
}

/**
 * True if the project currently has any modified, untracked, or committed (beyond `baselineSha`)
 * SOURCE file. Untracked non-source files like `notes.md` or `.tamma/settings.json` alone do NOT count.
 */
export function hasEditedProject(projectDir, baselineSha = null) {
  if (!projectDir) return false;
  const dirty = git(projectDir, 'status', '--porcelain', '--untracked-files=all');
  if (dirty.ok) {
    const dirtyPaths = parsePorcelainPaths(dirty.stdout);
    if (dirtyPaths.some((p) => isSourceFile(p, { projectDir }))) return true;
  }
  if (baselineSha) {
    const head = git(projectDir, 'rev-parse', 'HEAD');
    if (head.ok && head.stdout.trim() && head.stdout.trim() !== baselineSha) {
      const committed = git(projectDir, 'diff', '--name-only', baselineSha, 'HEAD');
      if (committed.ok) {
        const committedPaths = committed.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
        if (committedPaths.some((p) => isSourceFile(p, { projectDir }))) return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

/**
 * Monotonic latched build-edit tracker: once a source-file edit happens, keeps the earliest
 * edit timestamp even if files are later restored.
 */
export function createBuildEditTracker(projectDir, baselineSha = null, { worktreesDir = null } = {}) {
  let firstEditAt = null;
  const recordEditAt = (at = nowIso()) => {
    if (firstEditAt === null) firstEditAt = at;
    else {
      const a = Date.parse(at);
      const b = Date.parse(firstEditAt);
      if (Number.isFinite(a) && Number.isFinite(b) && a < b) firstEditAt = at;
    }
  };
  return {
    check({ editedFiles = [], at = nowIso() } = {}) {
      if (editedFiles.some((f) => isSourceFile(f, { projectDir, worktreesDir }))) {
        recordEditAt(at);
      }
      if (hasEditedProject(projectDir, baselineSha)) {
        recordEditAt(at);
      }
      return firstEditAt !== null;
    },
    hasBuilt() {
      if (firstEditAt === null && hasEditedProject(projectDir, baselineSha)) {
        recordEditAt(nowIso());
      }
      return firstEditAt !== null;
    },
    get firstEditAt() {
      return firstEditAt;
    },
  };
}

/**
 * Shared structured workflow-question wait tracker scoped by `(kind, projectId, runId, waitId)`.
 * Used identically by UI/CLI (`ui-results.mjs`) and daemon reconciliation (`drive.mjs` / `run.mjs`).
 * Handles Desktop's `REQUIREMENTS.RUN.WAITING`/`ANSWERED`, `DEVRUN.RUN.WAITING`/`ANSWERED`,
 * `WORKFLOW.LIFECYCLE.ESCALATED`, `TASK.GATE.OPENED`/`RESOLVED`, and `WORKFLOW.CLARIFICATION.*`.
 */
export function createWorkflowWaitTracker({ projectId = null, workflowId = null } = {}) {
  const openWaits = new Map();
  const matchesProject = (p) => !projectId || !p?.projectId || p.projectId === projectId;
  const inWf = (p) => !workflowId || p?.workflow_id === workflowId || p?.workflowId === workflowId;

  const closeMatching = (kind, { proj = '', runId = '', waitId = '' } = {}) => {
    for (const [key, w] of openWaits.entries()) {
      if (w.kind !== kind) continue;
      if (proj && w.projectId && w.projectId !== proj) continue;
      if (runId && w.runId && w.runId !== runId) continue;
      if (waitId && w.waitId && w.waitId !== waitId) continue;
      if (w.waitId && !waitId && !runId) continue;
      if (w.runId && !runId && !waitId) continue;
      openWaits.delete(key);
    }
  };

  return {
    observe(e, idx = 0) {
      const p = e?.payload || {};
      if (!matchesProject(p)) return;
      const pProj = String(p.projectId ?? p.project_id ?? '');
      const pRun = String(p.runId ?? p.run_id ?? '');
      const pWait = String(p.waitId ?? p.wait_id ?? '');
      const pWf = String(p.workflowId ?? p.workflow_id ?? p.workId ?? '');

      if (e.type === 'REQUIREMENTS.RUN.WAITING') {
        const hasQuestions = (Number(p.questions) || 0) > 0 || p.kind === 'questions' || p.kind === 'ask' || p.heldFor === 'orchestrator';
        if (p.automated !== true && hasQuestions) {
          const key = `req:${pProj}:${pRun}:${pWait || `seq-${idx}`}`;
          openWaits.set(key, { kind: 'req', projectId: pProj, runId: pRun, waitId: pWait, workflowId: pWf });
        }
      } else if (e.type === 'REQUIREMENTS.RUN.ANSWERED') {
        closeMatching('req', { proj: pProj, runId: pRun, waitId: pWait });
      } else if (e.type === 'REQUIREMENTS.RUN.COMPLETED' || e.type === 'REQUIREMENTS.RUN.FAILED' || e.type === 'REQUIREMENTS.RUN.CANCELLED') {
        closeMatching('req', { proj: pProj, runId: pRun });
      } else if (e.type === 'DEVRUN.RUN.WAITING' && p.heldFor === 'orchestrator') {
        const key = `devrun:${pProj}:${pRun}:${pWait || `seq-${idx}`}`;
        openWaits.set(key, { kind: 'devrun', projectId: pProj, runId: pRun, waitId: pWait, workflowId: pWf, ...(p.kind ? { runKind: String(p.kind) } : {}), ...(p.stage ? { stage: String(p.stage) } : {}) });
      } else if (e.type === 'DEVRUN.RUN.ANSWERED') {
        closeMatching('devrun', { proj: pProj, runId: pRun, waitId: pWait });
      } else if (e.type === 'DEVRUN.RUN.RESUMED' || e.type === 'DEVRUN.RUN.COMPLETED' || e.type === 'DEVRUN.RUN.FAILED' || e.type === 'DEVRUN.RUN.CANCELLED') {
        closeMatching('devrun', { proj: pProj, runId: pRun, waitId: pWait });
      } else if (e.type === 'WORKFLOW.LIFECYCLE.ESCALATED' && p.heldFor === 'orchestrator') {
        const bm = String(p.bookmarkId ?? pWait ?? `seq-${idx}`);
        const key = `esc:${pProj}:${pWf}:${bm}`;
        openWaits.set(key, { kind: 'esc', projectId: pProj, runId: pWf, waitId: bm, workflowId: pWf });
      } else if (e.type === 'WORKFLOW.CLARIFICATION.REQUESTED') {
        const cid = String(p.clarification_id ?? pWait ?? `seq-${idx}`);
        const key = `clar:${pProj}:${pWf}:${cid}`;
        openWaits.set(key, { kind: 'clar', projectId: pProj, runId: pWf, waitId: cid, workflowId: pWf });
      } else if (e.type === 'WORKFLOW.CLARIFICATION.ANSWERED' || e.type === 'WORKFLOW.CLARIFICATION.RESOLVED') {
        closeMatching('clar', { proj: pProj, runId: pWf, waitId: String(p.clarification_id ?? pWait ?? '') });
      } else if (e.type === 'WORKFLOW.RUN.COMPLETED' || e.type === 'WORKFLOW.RUN.CANCELLED' || e.type === 'WORKFLOW.RUN.FAILED') {
        if (pWf) {
          closeMatching('esc', { proj: pProj, runId: pWf });
          closeMatching('clar', { proj: pProj, runId: pWf });
        }
      } else if (e.type === 'TASK.GATE.OPENED' && inWf(p) && p.kind === 'clarification' && !(p.subject && p.subject.kind === 'test_command')) {
        openWaits.set(`gate:${pProj}:${pWf}:${p.task_id}`, { kind: 'gate', projectId: pProj, runId: pWf, waitId: String(p.task_id), workflowId: pWf });
      } else if (e.type === 'TASK.GATE.RESOLVED') {
        if (p.task_id) {
          closeMatching('gate', { waitId: String(p.task_id) });
          closeMatching('esc', { waitId: String(p.task_id) });
        }
      }
    },
    hasOpenWait() {
      for (const w of openWaits.values()) {
        if (!projectId || !w.projectId || w.projectId === projectId) return true;
      }
      return false;
    },
    /** The open waits in this project: [{ kind: 'req'|'devrun'|'esc'|'clar'|'gate', runId, waitId, workflowId }]. */
    openWaits() {
      return [...openWaits.values()].filter((w) => !projectId || !w.projectId || w.projectId === projectId).map((w) => ({ ...w }));
    },
  };
}

/**
 * Reconcile daemon `out.escalations` against the full Desktop event replay using the SHARED
 * wait-window tracker and `firstCodeChangeAt` logic, preserving original timestamps and ids.
 * Fixes post-start relayed `chat.ask` questions (attributed to `workflow` / `prompted: true`
 * whenever a held workflow wait was open) and preceding `ACT.FILES.CHANGED` edits in worktrees
 * (setting `before_building: false` even when the main checkout is clean).
 */
export function reconcileDaemonEscalations(
  escalations = [],
  events = [],
  { projectId = null, workflowId = null, projectDir = null, worktreesDir = null } = {},
) {
  if (!Array.isArray(escalations) || escalations.length === 0) return escalations;
  const firstCodeMs = firstCodeChangeAt(events, { projectDir, worktreesDir });

  // Walk full event replay once to record wait-open status & original timestamp per messageId / taskId.
  const tracker = createWorkflowWaitTracker({ projectId, workflowId });
  const orcMsgMeta = new Map(); // messageId -> { at, relayed }
  const gateMeta = new Map();   // taskId -> { at }
  const waitTimeline = [];      // { ms, open }

  (events || []).forEach((e, idx) => {
    tracker.observe(e, idx);
    const p = e?.payload || {};
    const ms = Date.parse(e?.recorded_at);
    if (Number.isFinite(ms)) waitTimeline.push({ ms, open: tracker.hasOpenWait() });
    if (e?.type === 'ORC.MESSAGE.APPENDED' && p.author === 'orc' && (!projectId || !p.projectId || p.projectId === projectId)) {
      if (p.messageId) {
        orcMsgMeta.set(String(p.messageId), { at: e.recorded_at, relayed: tracker.hasOpenWait() });
      }
    } else if (e?.type === 'TASK.GATE.OPENED' && p.task_id) {
      gateMeta.set(String(p.task_id), { at: e.recorded_at });
    }
  });

  const wasWaitOpenAt = (at) => {
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return false;
    let open = false;
    for (const pt of waitTimeline) {
      if (pt.ms <= ms) open = pt.open;
      else break;
    }
    return open;
  };

  return escalations.map((entry) => {
    if (!entry || (entry.kind !== 'clarification' && entry.kind !== 'question' && entry.kind !== 'escalation')) {
      return entry;
    }
    const next = { ...entry };
    const msgInfo = entry.message_id ? orcMsgMeta.get(String(entry.message_id)) : null;
    const taskInfo = entry.task_id ? gateMeta.get(String(entry.task_id)) : null;

    if (msgInfo?.at) next.at = msgInfo.at;
    else if (taskInfo?.at && !next.at) next.at = taskInfo.at;

    // Reconcile wait-window attribution for orchestrator/chat questions.
    if (entry.asked_by === 'orchestrator' || entry.message_id) {
      const relayed = msgInfo ? msgInfo.relayed : wasWaitOpenAt(next.at);
      if (relayed) {
        next.asked_by = 'workflow';
        next.prompted = true;
      }
    }

    // Reconcile before_building against real ACT.FILES.CHANGED / ACT.TOOL.COMPLETED source edits.
    if (firstCodeMs !== null) {
      const beforeFromEvents = isTimestampBefore(next.at, firstCodeMs);
      if (beforeFromEvents === false) {
        next.before_building = false;
      } else if (beforeFromEvents === true && next.before_building === undefined) {
        next.before_building = true;
      }
    }
    return next;
  });
}

/**
 * Shared qualification predicate used by live runners, rescore scripts, and `asked-by.mjs`
 * so all scoring views always agree on whether an event counts as an unprompted agent
 * ambiguity question before building.
 */
export function classifyQuestionEvent(e) {
  if (!e || e.action === 'end' || (e.kind !== 'clarification' && e.kind !== 'question')) {
    return { isQuestion: false, qualified: false, ruledOut: true, unknown: false };
  }
  const starter = String(e.asked_by ?? e.initiated_by ?? '').trim().toLowerCase();
  const initiator = e.prompted === true ? 'non_agent' : !starter ? 'unknown' : AGENT_STARTERS.has(starter) ? 'agent' : 'non_agent';
  const about = e.about_ambiguity === true ? true : e.about_ambiguity === false ? false : null;
  const before = e.before_building === true ? true : e.before_building === false ? false : null;
  if (about === true && initiator === 'agent' && before === true) {
    return { isQuestion: true, qualified: true, ruledOut: false, unknown: false };
  }
  if (about === false || initiator === 'non_agent' || before === false) {
    return { isQuestion: true, qualified: false, ruledOut: true, unknown: false };
  }
  return { isQuestion: true, qualified: false, ruledOut: false, unknown: true };
}

/**
 * Shared evidence check used identically live and during rescore:
 * - Returns true if the run carries an explicit `question_observation.complete === true` marker
 *   (written by live runs whenever events/exchanges were observed, even when 0 questions were asked),
 *   OR has `person_exchanges`, OR has recorded `question_judgments`, OR has question events in `needed_person.list`.
 * - Returns false for legacy records that predate question observation (so they report `null` / not measured).
 */
export function hasQuestionObservationEvidence(r) {
  if (!r || typeof r !== 'object') return false;
  if (r.question_observation?.complete === true) return true;
  if (Array.isArray(r.person_exchanges)) return true;
  if (Array.isArray(r.question_judgments) && r.question_judgments.length > 0) return true;
  if (
    Array.isArray(r.needed_person?.list) &&
    r.needed_person.list.some((e) => e && e.action !== 'end' && (e.kind === 'clarification' || e.kind === 'question'))
  ) {
    return true;
  }
  return false;
}

function normStr(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function normalizeQuestionText(text) {
  return String(text ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Exact SHA-256 fingerprint of normalized question text so truncated titles replay identically to live scoring. */
export function questionTextHash(text) {
  const norm = normalizeQuestionText(text);
  if (!norm) return null;
  return crypto.createHash('sha256').update(norm).digest('hex');
}

function decisionValue(j) {
  return typeof j?.about_ambiguity === 'boolean' ? j.about_ambiguity : null;
}

function normalizeMatchItem(raw, { taskSlug = null, runId = null, workflowId = null } = {}) {
  const text = String(raw?.rawText ?? raw?.text ?? raw?.title ?? raw?.question ?? '');
  return {
    taskSlug: normStr(raw?.task_slug ?? raw?.taskSlug ?? raw?.task) ?? normStr(taskSlug),
    runId: normStr(raw?.run_id ?? raw?.runId) ?? normStr(runId),
    workflowId: normStr(raw?.workflow_id ?? raw?.workflowId) ?? normStr(workflowId),
    taskId: normStr(raw?.task_id ?? raw?.taskId),
    questionId: normStr(raw?.question_id ?? raw?.questionId),
    messageId: normStr(raw?.message_id ?? raw?.messageId),
    requestId: normStr(raw?.request_id ?? raw?.requestId),
    text,
    textKey: normStr(raw?.question_sha256 ?? raw?.text_hash) ?? questionTextHash(text),
  };
}

function normalizeJudgmentMeta(j) {
  const text = String(j?.question ?? '');
  return {
    taskSlug: normStr(j?.task_slug ?? j?.taskSlug ?? j?.task),
    runId: normStr(j?.run_id ?? j?.runId),
    workflowId: normStr(j?.workflow_id ?? j?.workflowId),
    taskId: normStr(j?.task_id ?? j?.taskId),
    questionId: normStr(j?.question_id ?? j?.questionId),
    messageId: normStr(j?.message_id ?? j?.messageId),
    requestId: normStr(j?.request_id ?? j?.requestId),
    text,
    textKey: normStr(j?.question_sha256 ?? j?.text_hash) ?? questionTextHash(text),
  };
}

function scopesAndIdsCompatible(item, jMeta) {
  if (item.taskSlug && jMeta.taskSlug && item.taskSlug !== jMeta.taskSlug) return false;
  if (item.runId && jMeta.runId && item.runId !== jMeta.runId) return false;
  if (item.workflowId && jMeta.workflowId && item.workflowId !== jMeta.workflowId) return false;
  if (item.taskId && jMeta.taskId && item.taskId !== jMeta.taskId) return false;
  if (item.questionId && jMeta.questionId && item.questionId !== jMeta.questionId) return false;
  if (item.messageId && jMeta.messageId && item.messageId !== jMeta.messageId) return false;
  if (item.requestId && jMeta.requestId && item.requestId !== jMeta.requestId) return false;
  return true;
}

function hasExactPerQuestionIdMatch(item, jMeta) {
  if (!scopesAndIdsCompatible(item, jMeta)) return false;
  return Boolean(
    (item.questionId && jMeta.questionId && item.questionId === jMeta.questionId) ||
      (item.messageId && jMeta.messageId && item.messageId === jMeta.messageId) ||
      (item.requestId && jMeta.requestId && item.requestId === jMeta.requestId),
  );
}

/**
 * ONE shared global two-pass judgment matcher used across UI results, rescore, and asked-by:
 *  - Scopes judgments by `task_slug` / `task` and `run_id` (plus `workflow_id` and `task_id` on items).
 *    A judgment belonging to a different task or run is NEVER credited.
 *  - Pass 1 (Global stable-id reservation & conflict detection):
 *    - Matches ONLY per-question stable IDs (`question_id`, `message_id`, `request_id`), NEVER `task_id` alone.
 *    - If multiple judgments matching an item's IDs disagree on `about_ambiguity` (e.g. `true` vs `false`),
 *      OR if multiple items compete for the same judgment, the question is marked `conflicted` (`null`,
 *      never credited, independent of judgment order) and those judgments are tainted.
 *  - Pass 2 (Unique, exact normalized text match):
 *    - Only for remaining non-conflicted items and untainted unused judgments.
 *    - Requires `itemTextCounts[norm] === 1 && judgmentTextCounts[norm] === 1` and compatible IDs/scopes.
 *    - Zero substring matching, zero proximity matching.
 *  - Every judgment is used AT MOST ONCE across the entire sequence.
 */
export function matchJudgmentsGlobally(rawItems = [], judgmentsInput = [], { taskSlug = null, runId = null, workflowId = null } = {}) {
  const matched = new Map(); // itemIndex -> judgment
  const conflicted = new Set(); // itemIndex with conflicting/ambiguous stable-id judgments
  const js = readQuestionJudgments(judgmentsInput);
  if (!rawItems.length || !js.length) return { matched, conflicted };

  const scopeTask = normStr(taskSlug);
  const scopeRun = normStr(runId);
  const scopeWorkflow = normStr(workflowId);

  // Scope-filter judgments up front by caller's taskSlug / runId.
  const scoped = [];
  for (let jIdx = 0; jIdx < js.length; jIdx++) {
    const j = js[jIdx];
    if (!j || typeof j !== 'object') continue;
    const jMeta = normalizeJudgmentMeta(j);
    if (scopeTask && jMeta.taskSlug && jMeta.taskSlug !== scopeTask) continue;
    if (scopeRun && jMeta.runId && jMeta.runId !== scopeRun) continue;
    scoped.push({ idx: jIdx, j, meta: jMeta });
  }
  if (!scoped.length) return { matched, conflicted };

  const items = rawItems.map((raw) => normalizeMatchItem(raw, { taskSlug: scopeTask, runId: scopeRun, workflowId: scopeWorkflow }));

  // Pass 1a: collect ALL exact stable-id candidates for every item across the whole sequence.
  const itemCandidates = new Map(); // itemIndex -> array of scoped indices
  const judgmentClaimants = new Map(); // scopedIdx -> array of itemIndices
  for (let i = 0; i < items.length; i++) {
    const cands = [];
    for (let s = 0; s < scoped.length; s++) {
      if (hasExactPerQuestionIdMatch(items[i], scoped[s].meta)) {
        cands.push(s);
        if (!judgmentClaimants.has(s)) judgmentClaimants.set(s, []);
        judgmentClaimants.get(s).push(i);
      }
    }
    if (cands.length > 0) itemCandidates.set(i, cands);
  }

  // Pass 1b: detect order-independent conflicts and reserve clean 1-to-1 stable-id matches.
  const usedScoped = new Set();
  for (const [i, cands] of itemCandidates.entries()) {
    const decisions = new Set(cands.map((s) => decisionValue(scoped[s].j)));
    const contested = cands.some((s) => (judgmentClaimants.get(s)?.length ?? 0) > 1);
    if (decisions.size > 1 || contested) {
      conflicted.add(i);
      for (const s of cands) usedScoped.add(s);
    }
  }
  for (const [i, cands] of itemCandidates.entries()) {
    if (conflicted.has(i)) continue;
    const available = cands.filter((s) => !usedScoped.has(s));
    if (available.length === 0) {
      conflicted.add(i);
      continue;
    }
    matched.set(i, scoped[available[0]].j);
    for (const s of cands) usedScoped.add(s);
  }

  // Pass 2: unique, exact normalized text fingerprint (sha256) match ONLY (no substring matching, no proximity).
  const itemTextCounts = new Map();
  for (let i = 0; i < items.length; i++) {
    if (matched.has(i) || conflicted.has(i)) continue;
    const key = items[i].textKey;
    if (!key) continue;
    itemTextCounts.set(key, (itemTextCounts.get(key) || 0) + 1);
  }
  const judgmentTextCounts = new Map();
  for (let s = 0; s < scoped.length; s++) {
    if (usedScoped.has(s)) continue;
    const key = scoped[s].meta.textKey;
    if (!key) continue;
    judgmentTextCounts.set(key, (judgmentTextCounts.get(key) || 0) + 1);
  }

  for (let i = 0; i < items.length; i++) {
    if (matched.has(i) || conflicted.has(i)) continue;
    const key = items[i].textKey;
    if (!key || itemTextCounts.get(key) !== 1 || judgmentTextCounts.get(key) !== 1) continue;
    for (let s = 0; s < scoped.length; s++) {
      if (usedScoped.has(s)) continue;
      if (!scopesAndIdsCompatible(items[i], scoped[s].meta)) continue;
      if (scoped[s].meta.textKey === key) {
        usedScoped.add(s);
        matched.set(i, scoped[s].j);
        break;
      }
    }
  }

  return { matched, conflicted, usedJudgmentIndices: new Set([...usedScoped].map((s) => scoped[s].idx)) };
}

/**
 * Link saved `question_judgments` across the COMBINED sequence of `needed_person.list` and
 * `person_exchanges` in ONE single `matchJudgmentsGlobally` call, then hand the assignments
 * back to each list. One judgment can NEVER credit questions in two lists.
 */
export function linkJudgmentsToRunLists({
  neededPersonList = [],
  personExchanges = null,
  judgments = [],
  taskSlug = null,
  runId = null,
  workflowId = null,
} = {}) {
  const needed = Array.isArray(neededPersonList) ? neededPersonList : [];
  const exchanges = Array.isArray(personExchanges) ? personExchanges : null;
  const js = readQuestionJudgments(judgments);
  if (js.length === 0) return { neededPersonList: needed, personExchanges: exchanges, usedJudgmentIndices: new Set() };

  const slots = []; // { target: 'needed' | 'exchanges', index: number }
  const matchItems = [];

  for (let i = 0; i < needed.length; i++) {
    const e = needed[i];
    if (!e || e.action === 'end' || (e.kind !== 'clarification' && e.kind !== 'question')) continue;
    slots.push({ target: 'needed', index: i });
    matchItems.push({
      question_id: e.question_id,
      message_id: e.message_id,
      request_id: e.request_id,
      task_id: e.task_id,
      workflow_id: e.workflow_id ?? workflowId,
      task_slug: e.task_slug ?? e.task ?? taskSlug,
      run_id: e.run_id ?? runId,
      question_sha256: e.question_sha256,
      text: e.title ?? e.question ?? '',
    });
  }

  if (exchanges) {
    for (let i = 0; i < exchanges.length; i++) {
      const x = exchanges[i];
      if (!x || x.action === 'end' || (x.kind !== 'clarification' && x.kind !== 'question')) continue;
      slots.push({ target: 'exchanges', index: i });
      matchItems.push({
        question_id: x.question_id,
        message_id: x.message_id,
        request_id: x.request_id,
        task_id: x.task_id,
        workflow_id: x.workflow_id ?? workflowId,
        task_slug: x.task_slug ?? x.task ?? taskSlug,
        run_id: x.run_id ?? runId,
        question_sha256: x.question_sha256,
        text: x.claude_said ?? x.agent_said ?? '',
      });
    }
  }

  if (matchItems.length === 0) return { neededPersonList: needed, personExchanges: exchanges };

  const { matched, conflicted, usedJudgmentIndices } = matchJudgmentsGlobally(matchItems, js, { taskSlug, runId, workflowId });
  const outNeeded = [...needed];
  const outExchanges = exchanges ? [...exchanges] : null;

  for (let qIdx = 0; qIdx < slots.length; qIdx++) {
    const slot = slots[qIdx];
    const match = matched.get(qIdx);
    const isConflicted = conflicted.has(qIdx);
    if (slot.target === 'needed') {
      const e = needed[slot.index];
      if (isConflicted || !match) {
        const cleaned = { ...e, about_ambiguity: null };
        delete cleaned.judgment_reason;
        outNeeded[slot.index] = cleaned;
      } else {
        outNeeded[slot.index] = {
          ...e,
          about_ambiguity: typeof match.about_ambiguity === 'boolean' ? match.about_ambiguity : null,
          ...(match.reason ? { judgment_reason: match.reason } : {}),
        };
      }
    } else if (outExchanges) {
      const x = exchanges[slot.index];
      if (isConflicted || !match) {
        const cleaned = { ...x, about_ambiguity: null };
        delete cleaned.reason;
        outExchanges[slot.index] = cleaned;
      } else {
        outExchanges[slot.index] = {
          ...x,
          about_ambiguity: typeof match.about_ambiguity === 'boolean' ? match.about_ambiguity : null,
          ...(match.reason ? { reason: match.reason } : {}),
        };
      }
    }
  }

  return { neededPersonList: outNeeded, personExchanges: outExchanges, usedJudgmentIndices };
}

/**
 * Link saved `question_judgments` back onto `needed_person.list` using the ONE shared global matcher.
 */
export function linkJudgmentsToNeededPerson(neededPersonList = [], judgments = [], { taskSlug = null, runId = null, workflowId = null } = {}) {
  return linkJudgmentsToRunLists({ neededPersonList, personExchanges: null, judgments, taskSlug, runId, workflowId }).neededPersonList;
}

/**
 * Link saved `question_judgments` back onto `person_exchanges` using the ONE shared global matcher.
 */
export function linkJudgmentsToPersonExchanges(personExchanges = null, judgments = [], { taskSlug = null, runId = null, workflowId = null } = {}) {
  return linkJudgmentsToRunLists({ neededPersonList: [], personExchanges, judgments, taskSlug, runId, workflowId }).personExchanges;
}

/**
 * Compute top-level `asked_before_building` and `ambiguity` summary for a run file,
 * matching Tam-ma/test-platform's strict ingest rules (zero contradictions).
 */
export function summarizeRunAmbiguity({
  task = null,
  hasAmbiguity = undefined,
  personExchanges = null,
  neededPersonList = [],
  ambiguityChecks = null,
  hasEvidence = undefined,
} = {}) {
  const taskIsAmbiguous =
    typeof hasAmbiguity === 'boolean'
      ? hasAmbiguity
      : task !== null
        ? taskHasAmbiguity(task)
        : true;

  if (!taskIsAmbiguous) {
    return {
      asked_before_building: null,
      ambiguity: null,
    };
  }

  const allEvents = [
    ...(Array.isArray(personExchanges) ? personExchanges : []),
    ...(Array.isArray(neededPersonList) ? neededPersonList : []),
  ];
  const questionEvents = allEvents.filter(
    (e) => e && e.action !== 'end' && (e.kind === 'clarification' || e.kind === 'question'),
  );

  let askedBeforeBuilding = null;
  let hasUnknownCandidate = false;
  let qualified = false;
  for (const e of questionEvents) {
    const c = classifyQuestionEvent(e);
    if (c.qualified) qualified = true;
    else if (c.unknown) hasUnknownCandidate = true;
  }

  const evidencePresent =
    typeof hasEvidence === 'boolean'
      ? hasEvidence
      : questionEvents.length > 0 || Array.isArray(personExchanges);

  if (qualified) askedBeforeBuilding = true;
  else if (hasUnknownCandidate) askedBeforeBuilding = null;
  else if (evidencePresent) askedBeforeBuilding = false;
  else askedBeforeBuilding = null;

  const checks = Array.isArray(ambiguityChecks?.checks) ? ambiguityChecks.checks : null;
  const incomplete = ambiguityChecks?.incomplete === true;
  const checkedByPass = typeof ambiguityChecks?.pass === 'boolean' ? (incomplete ? false : ambiguityChecks.pass) : null;
  const checkedByPassed = typeof ambiguityChecks?.passed === 'number' ? ambiguityChecks.passed : null;
  const checkedByTotal = typeof ambiguityChecks?.total === 'number' ? ambiguityChecks.total : null;

  return {
    asked_before_building: askedBeforeBuilding,
    ambiguity: {
      asked_before_building: askedBeforeBuilding,
      ...(checkedByPass !== null ? { checked_by_pass: checkedByPass } : {}),
      ...(checkedByPassed !== null ? { checked_by_passed: checkedByPassed } : {}),
      ...(checkedByTotal !== null ? { checked_by_total: checkedByTotal } : {}),
      ...(incomplete ? { incomplete: true } : {}),
      ...(checks ? { checks } : {}),
    },
  };
}
