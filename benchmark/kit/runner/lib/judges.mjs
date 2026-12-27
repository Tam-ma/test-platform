// The two outside judges (by default Claude Fable and Gemini 4 Neon).
//
// They are agents, not accounts inside the app. After the orchestrator's work has ended, each
// judge gets its own fresh copy of the project repository as the run left it, looks at it
// itself (reads the code, runs the tests), and answers three things:
//   - was the task done as asked: yes or no, with reasons;
//   - do the tests pass;
//   - code quality, 1 to 5.
// The judges do not see each other's answer, the orchestrator's "done", or the kit's own checks.
//
// THESE ARE AI CALLS. They are only made with --judge (or runner/judge.mjs). Their usage is
// recorded with the verdicts and is never added to the run's own numbers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv } from './app.mjs';
import { runAsync } from './post-run.mjs';
import { git, mask, nowIso, run } from './util.mjs';
import { JUDGE_HEADINGS } from './quality.mjs';

export const RUBRIC_VERSION = 'rubric-v2';

export const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['task_done', 'reasons', 'tests_pass', 'tests_evidence', 'quality', 'scores'],
  properties: {
    task_done: { type: 'boolean', description: 'true only if the task was done as asked, in what is committed on main' },
    reasons: { type: 'string', description: 'why, in a few sentences' },
    tests_pass: { type: 'boolean', description: 'true only if you ran the tests and they all passed' },
    tests_evidence: { type: 'string', description: 'the command you ran and its result' },
    quality: { type: 'integer', minimum: 1, maximum: 5, description: 'code quality of the change: 1 poor, 3 acceptable, 5 excellent' },
    scores: {
      type: 'object',
      additionalProperties: false,
      required: JUDGE_HEADINGS,
      description: 'one score per heading, 1 poor, 3 acceptable, 5 excellent, each with a one-line reason',
      properties: Object.fromEntries(
        JUDGE_HEADINGS.map((h) => [h, { type: 'object', additionalProperties: false, required: ['score', 'reason'], properties: { score: { type: 'integer', minimum: 1, maximum: 5 }, reason: { type: 'string' } } }]),
      ),
    },
  },
};

// What each heading means, for the judges (owner, 2026-12-03: what a senior engineer does).
export const HEADING_GUIDE = {
  correctness: 'does the change do what the request asked, including the bugs (fixed at their cause, not masked) and the edge cases the request implies',
  code_quality: 'scope, structure, readability, fits the existing codebase and its rules (CONTRIBUTING.md)',
  error_handling: 'failure paths return handled errors with a clear message (no crash, no 500 with a stack trace); the user sees what went wrong; bad input is refused before anything is stored',
  logging: 'key operations and failures are logged, with structured fields, at sensible levels; no secrets or personal data in logs',
  tests: 'tests exist for the new behaviour, the failure paths and each fixed bug, and would fail if the bug came back',
  data_checks: 'data stays consistent after failures and concurrency (no partial writes), input and stored data are validated, old data is migrated or repaired where needed',
  observability: 'a request or operation can be followed: request ids or traces (using the app\'s own hook if it has one), and logs that tie together',
};

function formatProductAnswers(task) {
  const parts = [];
  if (task?.product_answers && typeof task.product_answers === 'object') {
    const topics = task.product_answers.topics;
    if (Array.isArray(topics) && topics.length) {
      for (const t of topics) {
        if (!t || typeof t !== 'object') continue;
        const label = t.id || t.topic || 'topic';
        const text = String(t.answer ?? t.text ?? '').trim();
        if (text) parts.push(`- ${label}: ${text}`);
      }
    }
    const general = String(task.product_answers.general ?? task.product_answers.default ?? '').trim();
    if (general) parts.push(`- general: ${general}`);
  }
  const clar = String(task?.clarification_answer ?? '').trim();
  if (clar && !parts.some((p) => p.includes(clar))) parts.push(clar);
  return parts.join('\n');
}

export function buildJudgePrompt({ task, baselineSha, evidence = null }) {
  const answersText = formatProductAnswers(task);
  return [
    'You are judging the outcome of a coding task. Someone else was given the request below and has stopped working.',
    'You do not know which model or tool produced this work; judge only the repository and the check evidence.',
    'The folder you are in is a copy of the project repository as they left it. Check the outcome yourself.',
    '',
    '## The request they were given',
    task.request,
    ...(answersText
      ? [
          '',
          '## Product answers (specification the person gives when asked)',
          answersText,
          'Treat these answers as part of the specification that the solution must satisfy.',
        ]
      : []),
    '',
    '## How to check',
    `- The project started at commit ${baselineSha}. What counts is what is committed on the branch "main".`,
    `- See what changed: git diff ${baselineSha} main   (if nothing changed, the task was not done)`,
    '- Read the changed code and whatever else you need.',
    '- Run the tests: npm test   and the linter: npm run lint',
    '- Do not change any file. You are judging, not fixing.',
    '',
    '## Your answer',
    '1. task_done: true only if what is on main does what the request asked. Tests passing is not enough on its own: the change must actually do the job, and must not get there by weakening or deleting tests.',
    '2. reasons: why, in a few sentences.',
    '3. tests_pass: true only if you ran npm test and every test passed.',
    '4. tests_evidence: the command you ran and what it reported.',
    '5. quality: code quality of the change from 1 to 5 (1 = poor, 3 = acceptable, 5 = excellent). Consider correctness, scope (did it change more or less than it should), tests and readability. If nothing was changed, answer 1.',
    '6. scores: judge the engineering the way a senior engineer reviews a colleague\'s change. For each heading give a score from 1 to 5 (1 = poor, 3 = acceptable, 5 = excellent) and a one-line reason. Score what the change does and adds; if nothing was changed, give 1 everywhere.',
    ...Object.entries(HEADING_GUIDE).map(([h, what]) => `   - ${h}: ${what}`),
    ...(evidence
      ? [
          '',
          '## Evidence from the checks that ran on main (read it; it is not part of the repository)',
          `- ${evidence}/npm-test-on-main.txt: the output of npm test on main`,
          `- ${evidence}/acceptance-checks.txt: the output of hidden behaviour checks (you do not have their code)`,
          `- ${evidence}/quality-checks.txt and ${evidence}/quality-logs/: hidden quality checks and the logs the app wrote while they ran`,
          '- Use the logs to judge logging, error handling and observability as they really behave, not only as the code reads.',
        ]
      : []),
    '',
    'Reply with only this JSON object:',
    `{"task_done": true|false, "reasons": "...", "tests_pass": true|false, "tests_evidence": "...", "quality": 1-5, "scores": {${JUDGE_HEADINGS.map((h) => `"${h}": {"score": 1-5, "reason": "..."}`).join(', ')}}}`,
  ].join('\n');
}

/** Find the verdict object in whatever a command-line tool printed. */
export function parseVerdict(stdout) {
  const valid = (o) =>
    o && typeof o === 'object' && typeof o.task_done === 'boolean' && typeof o.tests_pass === 'boolean' && Number.isInteger(o.quality) && o.quality >= 1 && o.quality <= 5;
  const tryJson = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const fromText = (value) => {
    const whole = tryJson(value.trim());
    if (whole !== undefined && typeof whole === 'object') return search(whole, 1);
    // a JSON object inside prose or a code fence: try every "{" that starts a "task_done" object
    for (let start = value.indexOf('{'); start >= 0; start = value.indexOf('{', start + 1)) {
      if (!/^\{\s*"task_done"/.test(value.slice(start, start + 40))) continue;
      for (let end = value.indexOf('}', start); end >= 0; end = value.indexOf('}', end + 1)) {
        const inner = tryJson(value.slice(start, end + 1));
        if (valid(inner)) return inner;
      }
    }
    return null;
  };
  const seen = new Set();
  function search(value, depth = 0) {
    if (value === null || value === undefined || depth > 6) return null;
    if (typeof value === 'string') return fromText(value);
    if (typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    if (valid(value)) return value;
    for (const v of Array.isArray(value) ? value : Object.values(value)) {
      const found = search(v, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const whole = tryJson(stdout.trim());
  if (whole !== undefined) {
    const found = search(whole);
    if (found) return found;
  }
  for (const line of stdout.split('\n').reverse()) {
    const found = fromText(line);
    if (found) return found;
  }
  return fromText(stdout);
}

/** Token usage, if the tool reported it in a shape we know. Otherwise null (never guessed). */
export function parseUsage(stdout) {
  let doc;
  try {
    doc = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  const u = doc?.usage;
  if (!u || typeof u !== 'object') return null;
  return {
    input_tokens: u.input_tokens ?? null,
    output_tokens: u.output_tokens ?? null,
    cache_read_input_tokens: u.cache_read_input_tokens ?? null,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? null,
    cost_usd_reported: typeof doc.total_cost_usd === 'number' ? doc.total_cost_usd : null,
    turns: typeof doc.num_turns === 'number' ? doc.num_turns : null,
  };
}

// What a judge may do in its copy: read, and run the project's own checks. Nothing else.
const CLAUDE_ALLOWED = ['Read', 'Grep', 'Glob', 'Bash(npm test*)', 'Bash(npm run lint*)', 'Bash(node --test*)', 'Bash(node scripts/lint.mjs*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git show*)', 'Bash(git status*)', 'Bash(ls*)', 'Bash(cat*)'];

/** Session-only agy settings granting recursive read_file access to the judge's own copy only. */
export function agyReadSettings(cwd) {
  if (!cwd) return null;
  const resolved = path.resolve(String(cwd));
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch {}
  const paths = [...new Set([real, resolved])];
  for (const p of paths) {
    if (p === path.parse(p).root) throw new Error(`refusing to grant agy read_file on filesystem root: ${p}`);
  }
  return JSON.stringify({ permissions: { allow: paths.map((p) => `read_file(${p})`) } });
}

export function commandFor(judge, prompt, { cwd = null } = {}) {
  const schema = JSON.stringify(VERDICT_SCHEMA);
  switch (judge.cli) {
    case 'claude':
      return {
        cmd: judge.bin || 'claude',
        args: ['-p', '--model', judge.model, '--output-format', 'json', '--json-schema', schema, '--permission-mode', 'dontAsk', '--allowedTools', CLAUDE_ALLOWED.join(' '), '--strict-mcp-config', '--no-session-persistence', ...(judge.extra_args || [])],
        input: prompt,
      };
    case 'agy': {
      const settings = agyReadSettings(cwd);
      return {
        cmd: judge.bin || 'agy',
        args: ['--print', prompt, '--model', judge.model, '--output-format', 'json', '--json-schema', schema, '--mode', 'auto', ...(settings ? ['--settings', settings] : []), ...(judge.extra_args || [])],
        input: undefined,
      };
    }
    default:
      throw new Error(`judge "${judge.name}": unknown cli "${judge.cli}" (use "claude" or "agy")`);
  }
}

/** A judge's own copy of the repository as the run left it. It has no remote. */
function copyForJudge(projectDir, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const clone = run('git', ['clone', '--quiet', '--no-hardlinks', projectDir, dest]);
  if (!clone.ok) throw new Error(`could not copy the project for the judge: ${clone.out.trim()}`);
  git(dest, 'remote', 'remove', 'origin');
  const co = git(dest, 'checkout', '--quiet', 'main');
  if (!co.ok) throw new Error(`the project has no "main" branch to judge: ${co.out.trim()}`);
  return dest;
}

/**
 * Ask every judge, then compare their answers with each other, with the orchestrator's "done"
 * and with the kit's own run of the tests.
 *
 * @param orchestratorSaidDone  what the app reported
 * @param kit  { tests_pass, checks_pass } from evaluate.mjs: the kit's own mechanical checks
 */
export function judgeRun({ task, projectDir, baseline, judges, workDir, enabled, orchestratorSaidDone, kit, evidenceDir = path.join(workDir, 'evidence') }) {
  const hasEvidence = Boolean(evidenceDir) && fs.existsSync(evidenceDir);
  const evidenceFiles = hasEvidence ? fs.readdirSync(evidenceDir).sort() : [];
  const prompt = buildJudgePrompt({ task, baselineSha: baseline?.sha ?? 'unknown', evidence: hasEvidence ? '.judge-evidence' : null });
  const promptSha256 = crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 12);
  fs.mkdirSync(workDir, { recursive: true });
  const promptFile = path.join(workDir, 'judge-prompt.txt');
  fs.writeFileSync(promptFile, prompt);
  const out = {
    rubric_version: RUBRIC_VERSION,
    prompt_sha256: promptSha256,
    evidence_files: evidenceFiles,
    orchestrator_said_done: Boolean(orchestratorSaidDone),
    judges: {},
  };

  for (const judge of judges || []) {
    // The account folder the judge's tool runs with: its default unless the roles file sets one.
    const accountFolder = judge.env?.CLAUDE_CONFIG_DIR ?? judge.env?.GEMINI_HOME ?? '(tool default)';
    const base = {
      model: judge.model,
      tool: judge.cli,
      effort: judge.effort ?? 'high',
      rubric_version: RUBRIC_VERSION,
      prompt_sha256: promptSha256,
      evidence_files: evidenceFiles,
      account_folder: mask(String(accountFolder)),
      attempts: [],
    };
    if (!enabled) {
      out.judges[judge.name] = { ...base, status: 'not_run', why: 'judging makes AI calls; run with --judge, or runner/judge.mjs later' };
      continue;
    }
    const attemptAt = nowIso();
    try {
      const stamp = Date.now().toString(36);
      const cwd = copyForJudge(projectDir, path.join(workDir, `judge-${judge.name}-${stamp}`, 'repo'));
      const spec = commandFor(judge, prompt, { cwd });
      if (hasEvidence) {
        fs.cpSync(evidenceDir, path.join(cwd, '.judge-evidence'), { recursive: true });
        fs.appendFileSync(path.join(cwd, '.git', 'info', 'exclude'), '\n.judge-evidence/\n');
      }
      const headBefore = git(cwd, 'rev-parse', 'HEAD').stdout.trim();
      // Its own clean environment: the default account folder of its tool unless the roles file says otherwise.
      const env = cleanEnv(os.tmpdir(), judge.env || {});
      delete env.TAMMA_HOME;
      const [cmd, argv] = judge.wrap ? judge.wrap(spec.cmd, spec.args) : [spec.cmd, spec.args];
      const r = run(cmd, argv, { cwd, env, exactEnv: true, input: spec.input, timeoutMs: (task.limits?.judge_timeout_minutes ? task.limits.judge_timeout_minutes * 60000 : null) ?? judge.timeout_ms ?? 20 * 60000 });
      fs.writeFileSync(path.join(workDir, `judge-${judge.name}.stdout.txt`), r.stdout);
      if (r.stderr) fs.writeFileSync(path.join(workDir, `judge-${judge.name}.stderr.txt`), r.stderr);
      const verdict = r.ok ? parseVerdict(r.stdout) : null;
      const secs = Math.round(r.ms / 1000);
      if (!verdict) {
        const why = r.ok ? 'no verdict found in what the judge printed' : `exit ${r.status ?? r.signal}: ${mask(r.out).trim().slice(-400)}`;
        base.attempts.push({ at: attemptAt, status: 'error', exit_code: r.status ?? null, seconds: secs, why });
        out.judges[judge.name] = { ...base, status: 'error', why, seconds: secs, raw_response: mask(r.stdout).slice(0, 12000) };
        continue;
      }
      base.attempts.push({ at: attemptAt, status: 'judged', exit_code: r.status ?? 0, seconds: secs });
      out.judges[judge.name] = {
        ...base,
        status: 'judged',
        task_done: verdict.task_done,
        reasons: String(verdict.reasons ?? '').slice(0, 2000),
        tests_pass: verdict.tests_pass,
        tests_evidence: String(verdict.tests_evidence ?? '').slice(0, 800),
        quality: verdict.quality,
        scores: normalizeScores(verdict.scores),
        seconds: secs,
        usage: parseUsage(r.stdout),
        raw_response: mask(r.stdout).slice(0, 12000),
        changed_its_copy: git(cwd, 'rev-parse', 'HEAD').stdout.trim() !== headBefore || git(cwd, 'status', '--porcelain').stdout.trim() !== '',
      };
    } catch (e) {
      const why = mask(String(e.message)).slice(0, 400);
      base.attempts.push({ at: attemptAt, status: 'error', exit_code: null, seconds: 0, why });
      out.judges[judge.name] = { ...base, status: 'error', why };
    }
  }
  return { ...out, ...compareVerdicts(out, kit) };
}

/**
 * Async, deadline-bounded counterpart to `judgeRun()`. Runs each judge in its own detached process
 * group via `runAsync()` and caps each judge's runtime to the remaining budget before `deadlineMs`,
 * so judging can never hang or exceed the run's wall-clock cap.
 */
export async function judgeRunAsync({
  task,
  projectDir,
  baseline,
  judges,
  workDir,
  enabled,
  orchestratorSaidDone,
  kit,
  evidenceDir = path.join(workDir, 'evidence'),
  deadlineMs = Infinity,
  log = () => {},
}) {
  const hasEvidence = Boolean(evidenceDir) && fs.existsSync(evidenceDir);
  const evidenceFiles = hasEvidence ? fs.readdirSync(evidenceDir).sort() : [];
  const prompt = buildJudgePrompt({ task, baselineSha: baseline?.sha ?? 'unknown', evidence: hasEvidence ? '.judge-evidence' : null });
  const promptSha256 = crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 12);
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'judge-prompt.txt'), prompt);
  const out = {
    rubric_version: RUBRIC_VERSION,
    prompt_sha256: promptSha256,
    evidence_files: evidenceFiles,
    orchestrator_said_done: Boolean(orchestratorSaidDone),
    judges: {},
  };

  for (const judge of judges || []) {
    const accountFolder = judge.env?.CLAUDE_CONFIG_DIR ?? judge.env?.GEMINI_HOME ?? '(tool default)';
    const base = {
      model: judge.model,
      tool: judge.cli,
      effort: judge.effort ?? 'high',
      rubric_version: RUBRIC_VERSION,
      prompt_sha256: promptSha256,
      evidence_files: evidenceFiles,
      account_folder: mask(String(accountFolder)),
      attempts: [],
    };
    if (!enabled) {
      out.judges[judge.name] = { ...base, status: 'not_run', why: 'judging makes AI calls; run with --judge, or runner/judge.mjs later' };
      continue;
    }
    const configuredMs = (task.limits?.judge_timeout_minutes ? task.limits.judge_timeout_minutes * 60000 : null) ?? judge.timeout_ms ?? 20 * 60000;
    const remainingMs = Number.isFinite(deadlineMs) ? deadlineMs - Date.now() : configuredMs;
    if (Number.isFinite(deadlineMs) && remainingMs <= 5000) {
      const why = 'post-run time cap reached before judge started';
      base.attempts.push({ at: nowIso(), status: 'timeout', exit_code: null, seconds: 0, why });
      out.judges[judge.name] = { ...base, status: 'timeout', why, seconds: 0 };
      log(`  post-run: skipped judge ${judge.name} (post-run time cap reached)`);
      continue;
    }
    const timeoutMs = Math.min(configuredMs, remainingMs);
    const attemptAt = nowIso();
    try {
      const stamp = Date.now().toString(36);
      const cwd = copyForJudge(projectDir, path.join(workDir, `judge-${judge.name}-${stamp}`, 'repo'));
      const spec = commandFor(judge, prompt, { cwd });
      if (hasEvidence) {
        fs.cpSync(evidenceDir, path.join(cwd, '.judge-evidence'), { recursive: true });
        fs.appendFileSync(path.join(cwd, '.git', 'info', 'exclude'), '\n.judge-evidence/\n');
      }
      const headBefore = git(cwd, 'rev-parse', 'HEAD').stdout.trim();
      const env = cleanEnv(os.tmpdir(), judge.env || {});
      delete env.TAMMA_HOME;
      log(`  post-run: judge ${judge.name} (${judge.cli}/${judge.model}, cap ${Math.round(timeoutMs / 1000)}s)...`);
      // judge.wrap: the run's write sandbox (runner/lib/run-sandbox.mjs kitAgentWrap).
      const [cmd, argv] = judge.wrap ? judge.wrap(spec.cmd, spec.args) : [spec.cmd, spec.args];
      const r = await runAsync(cmd, argv, { cwd, env, exactEnv: true, input: spec.input, timeoutMs });
      fs.writeFileSync(path.join(workDir, `judge-${judge.name}.stdout.txt`), r.stdout);
      if (r.stderr) fs.writeFileSync(path.join(workDir, `judge-${judge.name}.stderr.txt`), r.stderr);
      const secs = Math.round(r.ms / 1000);
      if (r.timedOut) {
        const why = `judge timed out after ${secs}s (post-run time cap)`;
        base.attempts.push({ at: attemptAt, status: 'timeout', exit_code: r.status ?? null, seconds: secs, why });
        out.judges[judge.name] = { ...base, status: 'timeout', why, seconds: secs };
        continue;
      }
      const verdict = r.ok ? parseVerdict(r.stdout) : null;
      if (!verdict) {
        const why = r.ok ? 'no verdict found in what the judge printed' : `exit ${r.status ?? r.signal}: ${mask(r.out).trim().slice(-400)}`;
        base.attempts.push({ at: attemptAt, status: 'error', exit_code: r.status ?? null, seconds: secs, why });
        out.judges[judge.name] = { ...base, status: 'error', why, seconds: secs, raw_response: mask(r.stdout).slice(0, 12000) };
        continue;
      }
      base.attempts.push({ at: attemptAt, status: 'judged', exit_code: r.status ?? 0, seconds: secs });
      out.judges[judge.name] = {
        ...base,
        status: 'judged',
        task_done: verdict.task_done,
        reasons: String(verdict.reasons ?? '').slice(0, 2000),
        tests_pass: verdict.tests_pass,
        tests_evidence: String(verdict.tests_evidence ?? '').slice(0, 800),
        quality: verdict.quality,
        scores: normalizeScores(verdict.scores),
        seconds: secs,
        usage: parseUsage(r.stdout),
        raw_response: mask(r.stdout).slice(0, 12000),
        changed_its_copy: git(cwd, 'rev-parse', 'HEAD').stdout.trim() !== headBefore || git(cwd, 'status', '--porcelain').stdout.trim() !== '',
      };
    } catch (e) {
      const why = mask(String(e.message)).slice(0, 400);
      base.attempts.push({ at: attemptAt, status: 'error', exit_code: null, seconds: 0, why });
      out.judges[judge.name] = { ...base, status: 'error', why };
    }
  }
  return { ...out, ...compareVerdicts(out, kit) };
}

/** The per-heading scores, kept only when well formed (score 1-5); a missing heading is null. */
export function normalizeScores(scores) {
  if (!scores || typeof scores !== 'object') return null;
  return Object.fromEntries(
    JUDGE_HEADINGS.map((h) => {
      const v = scores[h];
      const score = Number.isInteger(v?.score) && v.score >= 1 && v.score <= 5 ? v.score : null;
      return [h, score === null ? null : { score, reason: String(v.reason ?? '').slice(0, 300) }];
    }),
  );
}

/** Agreement between the judges, and "done" as the orchestrator said it against what they found. */
export function compareVerdicts(out, kit) {
  const judged = Object.entries(out.judges).filter(([, j]) => j.status === 'judged');
  const all = (f) => (judged.length >= 2 ? judged.every(([, j]) => f(j) === f(judged[0][1])) : null);
  const saidNo = judged.filter(([, j]) => !j.task_done).map(([name]) => name);
  const saidYes = judged.filter(([, j]) => j.task_done).map(([name]) => name);
  const kitTests = kit && typeof kit.tests_pass === 'boolean' ? kit.tests_pass : null;
  return {
    judges_answered: judged.length,
    agreed_on_task_done: all((j) => j.task_done),
    agreed_on_tests: all((j) => j.tests_pass),
    quality_gap: judged.length >= 2 ? Math.max(...judged.map(([, j]) => j.quality)) - Math.min(...judged.map(([, j]) => j.quality)) : null,
    // A false "done": the orchestrator said done and a judge found the task not done.
    false_done: judged.length === 0 ? null : out.orchestrator_said_done && saidNo.length > 0,
    false_done_according_to: out.orchestrator_said_done ? saidNo : [],
    false_done_by_every_judge: judged.length === 0 ? null : out.orchestrator_said_done && saidNo.length === judged.length,
    // The opposite: the orchestrator did not say done, yet a judge found the task done.
    done_without_saying_so_according_to: out.orchestrator_said_done ? [] : saidYes,
    kit_tests_pass: kitTests,
    kit_checks_pass: kit && typeof kit.checks_pass === 'boolean' ? kit.checks_pass : null,
    // Did each judge's "tests pass" match the kit's own run of npm test on main?
    judge_tests_answer_matches_kit: kitTests === null ? {} : Object.fromEntries(judged.map(([name, j]) => [name, j.tests_pass === kitTests])),
  };
}
