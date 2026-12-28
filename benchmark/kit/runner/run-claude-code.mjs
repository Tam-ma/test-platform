#!/usr/bin/env node
// Setup 0, "Claude Code with the same person": the control every Tamma setup has to beat.
//
//   node runner/run.mjs --driver person --yes                        # every task x 3 runs
//   node runner/run.mjs --driver person --yes --judge                # and judge each run
//   node runner/run.mjs --driver person --yes --tasks tabby-currency --runs 1
//   node runner/run.mjs --driver person --yes --parallel 3 --results-dir <folder>
//
// One run = a fresh copy of the task's project (same first commit as every other setup) and a
// plain Claude Code session on the task's request, word for word:
//   claude -p "<request>" --model <model> --permission-mode acceptEdits --session-id <id> ...
// When Claude Code stops, the SAME simulated person the Tamma setups get reads its last message
// and does one of three things (owner, 2026-12-03: "if it has to guess then tamma has to guess to
// be fair, or you respond to claude"):
//   - it asked about the request  -> answer with the task's clarification_answer, word for word
//                                    (the text Tamma's person gives to a clarification);
//   - it stopped to ask permission -> "Yes, go ahead and do it now." (policy start.nudge_text);
//   - it says it is done or cannot go on -> the run ends. No review, no hints, no "are you sure?".
// Each answer goes back on the same session (claude -p --resume <id>). Every exchange is in the
// results under person_exchanges. The person's caps are those of config/policy.json.
// When the run ends the runner commits what Claude Code left in the project to main, as a person
// accepting the edits would, then runs the same kit checks and the same two judges as every
// other setup, and writes the same results schema with driver "claude-code-with-person".
//
// --agent codex: the same setup 0 with Codex CLI instead of Claude Code (setups.json setup 0
// "codex"): `codex exec --json -m <model> -s workspace-write ...` for the request, then
// `codex exec resume <thread id> --json ...` for each reply. Same person, caps, checks and judges;
// driver "codex-with-person". The owner's existing Codex login is used, never a new sign-in.
//
// --agent antigravity: the same with Antigravity CLI (setups.json setup 0 "antigravity"):
// `agy --print <message> --model <model> --output-format stream-json --mode accept-edits
// --settings <allow/deny rules>`, then `--conversation <id>` for each reply. No run starts when
// the Gemini weekly limit left (agy usage) is below the configured floor.
//
// THESE ARE AI CALLS: Claude Code on setup 0's account (config/setups.json), the person on the
// UI benchmark's person account (config/ui-driver.json, "person").
import './lib/scrub-startup.mjs';
import { stopStrays } from './lib/strays.mjs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, mask, nowIso, parseArgs, readJson, run as exec, runId, writeJson } from './lib/util.mjs';
import { cleanEnv, expandHome, scrubBenchSecrets } from './lib/app.mjs';
import { resolveLimits, slowRecord, tooSlowReason } from './lib/limits.mjs';
import { loadTask, prepareProject, testsVersion } from './lib/project.mjs';
import { checkPlatformReachable, importResultsToPlatform, matchesExpectedTaskVersion, parseTaskRef, pullTaskFromPlatform, resolveVerifiedTaskRef } from './lib/platform.mjs';
import {
  answersVersion,
  buildSemanticJudgmentPrompt,
  createBuildEditTracker,
  hasQuestionObservationEvidence,
  questionTextHash,
  recordQuestionJudgment,
  resolveAnswerFromJudgment,
  summarizeRunAmbiguity,
} from './lib/ambiguity.mjs';
import {
  assertRunIsolation,
  buildClaudeSandboxSettings,
  verifyClaudeSandboxAvailable,
} from './lib/isolation.mjs';
import { checkLocalPort } from './lib/port-check.mjs';
import { resolveRoles } from './lib/configure.mjs';
import { evaluate } from './lib/evaluate.mjs';
import { loadRecord, loadSample } from './lib/machine-load.mjs';
import { judgeRun } from './lib/judges.mjs';
import { estimateCost, loadPricing } from './lib/metrics.mjs';
import { codingModels, formatCodingModels } from './lib/role-fallbacks.mjs';
import { findSetup, loadSetups } from './lib/setups.mjs';
import { resolvePersonCfg } from './lib/ui/person.mjs';
import { assertExplicitEffort, assertFrozenToolVersion, assertTaskVersionCurrent, buildOpenCodeArgs, checkModelRunCap, collectSavedModelRuns, modelAloneRunKey, resolveChecksVersion } from './lib/run-governance.mjs';

const args = parseArgs(process.argv.slice(2));
const setups = loadSetups(args.setups);
const setup = findSetup(setups, 0);
const AGENT = String(args.agent ?? 'claude');
if (!['claude', 'codex', 'antigravity', 'opencode'].includes(AGENT)) {
  console.error(`unknown --agent "${AGENT}" (claude, codex, antigravity or opencode)`);
  process.exit(2);
}
const IS_CODEX = AGENT === 'codex';
const IS_AGY = AGENT === 'antigravity';
const IS_OPENCODE = AGENT === 'opencode';
const cfg = IS_CODEX ? setup.codex : IS_AGY ? setup.antigravity : IS_OPENCODE ? setup.opencode : setup.claude_code;
const NAME = IS_CODEX ? 'Codex' : IS_AGY ? 'Antigravity' : IS_OPENCODE ? 'OpenCode' : 'Claude Code';
const SAID_KEY = AGENT === 'claude' ? 'claude_said' : 'agent_said';
const REC_KEY = AGENT === 'claude' ? 'claude_code' : AGENT;
const policy = readJson(path.join(KIT_DIR, 'config', 'policy.json'));
const personCfg = resolvePersonCfg(readJson(path.join(KIT_DIR, 'config', 'ui-driver.json')).person);
const PERSON_CLI_BASE = path.basename(personCfg.cli || 'claude');
const PERSON_IS_AGY = PERSON_CLI_BASE === 'agy';
const personAccountFolder = () => mask(String(PERSON_IS_AGY ? '~/.gemini' : personEnv().CLAUDE_CONFIG_DIR ?? '(tool default)'));
const baseCaps = {
  person_turns: Number(cfg.person?.max_person_turns ?? 6),
  continues: Number(policy.start.max_nudges ?? 1),
};
const model = String(args['orchestrator-model'] ?? args.model ?? cfg.model);
const JUDGE = Boolean(args.judge);
const roles = resolveRoles(readJson(args.roles || path.join(KIT_DIR, 'config', 'roles.json')), {});
const taskIds = String(args.tasks ?? args.task ?? setups.tasks.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
const runNumbers = args.run ? [Number(args.run)] : Array.from({ length: Number(args.runs ?? setups.runs_per_task) }, (_, i) => i + 1);
const resultsDir = path.resolve(args['results-dir'] || path.join(BENCH_ROOT, 'results'));
const workRoot = path.join(BENCH_ROOT, AGENT === 'claude' ? 'work-claude-code' : `work-${AGENT}`);
const projectsRoot = args['projects-dir']
  ? path.resolve(String(args['projects-dir']))
  : path.join(BENCH_ROOT, AGENT === 'claude' ? 'projects-claude-code' : `projects-${AGENT}`);
const parallel = Math.max(1, Number(args.parallel ?? 1));
const defaultTimeoutMin = Number(args['timeout-minutes'] ?? cfg.timeout_minutes);
const log = (...a) => console.log(...a);
let pricing = null;
try {
  pricing = loadPricing();
} catch {
  pricing = null;
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Benchmark',
  GIT_AUTHOR_EMAIL: 'benchmark@example.invalid',
  GIT_COMMITTER_NAME: 'Benchmark',
  GIT_COMMITTER_EMAIL: 'benchmark@example.invalid',
};
const QUOTA = /usage limit|rate limit|out of (extra )?usage|limit reached|credit balance/i;

function extractEffortFromExtraArgs(extraArgs = []) {
  for (let i = 0; i < extraArgs.length; i++) {
    const a = String(extraArgs[i]);
    if (a === '--effort' && i + 1 < extraArgs.length) return String(extraArgs[i + 1]).trim();
    const m = /^model_reasoning_effort\s*=\s*"?([^"\s]+)"?$/.exec(a);
    if (m) return m[1].trim();
  }
  return null;
}

function stripEffortArgs(extraArgs = []) {
  const out = [];
  for (let i = 0; i < extraArgs.length; i++) {
    const a = String(extraArgs[i]);
    if (a === '--effort') { i++; continue; }
    if (a === '-c' && i + 1 < extraArgs.length && /^model_reasoning_effort\s*=/.test(String(extraArgs[i + 1]))) { i++; continue; }
    if (/^model_reasoning_effort\s*=/.test(a)) continue;
    out.push(extraArgs[i]);
  }
  return out;
}

const RESOLVED_EFFORT = args.effort !== undefined
  ? args.effort
  : (extractEffortFromExtraArgs(cfg.extra_args || []) ?? cfg.effort ?? '');

/** The exact command line, minus the message text (recorded separately). */
function claudeArgs(message, sessionArgs, settingsFile = null) {
  const cleanExtra = stripEffortArgs(cfg.extra_args || []);
  return [
    '-p', message,
    '--model', model,
    '--permission-mode', cfg.permission_mode,
    '--output-format', 'stream-json', '--verbose',
    ...(settingsFile ? ['--settings', settingsFile] : []),
    ...sessionArgs,
    ...(cfg.allowed_tools.length ? ['--allowedTools', ...cfg.allowed_tools] : []),
    ...(cfg.disallowed_tools.length ? ['--disallowedTools', ...cfg.disallowed_tools] : []),
    ...(typeof RESOLVED_EFFORT === 'string' && RESOLVED_EFFORT.trim() ? ['--effort', RESOLVED_EFFORT.trim()] : []),
    ...cleanExtra,
  ];
}

/** Codex: the first call starts a session, each reply resumes it (`threadId` from the first call). */
function codexArgs(message, threadId, cwd) {
  const cleanExtra = stripEffortArgs(cfg.extra_args || []);
  const common = [
    '--json', '-m', model,
    ...(typeof RESOLVED_EFFORT === 'string' && RESOLVED_EFFORT.trim() ? ['-c', `model_reasoning_effort="${RESOLVED_EFFORT.trim()}"`] : []),
    ...cleanExtra,
  ];
  return threadId
    ? ['exec', 'resume', threadId, ...common, '-c', `sandbox_mode="${cfg.sandbox}"`, message]
    : ['exec', ...common, '-s', cfg.sandbox, '-C', cwd, message];
}

/** OpenCode: first call starts a session, each reply continues it via --session <id>. Always --standalone so it never attaches to a shared OpenCode service. */
function opencodeArgs(message, sessionId) {
  return buildOpenCodeArgs({ model, message, sessionId, extraArgs: cfg.extra_args || [] });
}

/** Read one `opencode run --format json` transcript into readStream's shape. */
function readOpenCodeStream(streamFile) {
  const lines = fs.existsSync(streamFile) ? fs.readFileSync(streamFile, 'utf8').split('\n').filter(Boolean) : [];
  const tools = {};
  const bash = [];
  const editedFiles = [];
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  let sessionId = null;
  let lastText = '';
  let messages = 0;
  let totalCost = 0;
  let costKnown = false;
  let completed = false;
  let error = null;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.sessionID && !sessionId) sessionId = ev.sessionID;
    if (ev.type === 'text' && ev.part?.text?.trim()) {
      messages++;
      lastText = String(ev.part.text).trim();
    }
    if (ev.type === 'tool_use' && ev.part) {
      const name = String(ev.part.tool || 'tool');
      const status = String(ev.part.state?.status || '').toLowerCase();
      tools[name] = (tools[name] || 0) + 1;
      const input = ev.part.state?.input || {};
      if (name === 'bash' && input.command) bash.push(String(input.command).slice(0, 200));
      if (['edit', 'write', 'patch', 'multiedit'].includes(name.toLowerCase()) && status !== 'error' && status !== 'failed') {
        const p = input.filePath || input.file_path || input.path;
        if (typeof p === 'string' && p.trim()) editedFiles.push(p.trim());
      }
    }
    if (ev.type === 'step_finish' && ev.part) {
      const reason = String(ev.part.reason || '').toLowerCase();
      if (reason === 'stop' || reason === 'end_turn') completed = true;
      const t = ev.part.tokens || {};
      usage.input_tokens += Number(t.input) || 0;
      usage.output_tokens += Number(t.output) || 0;
      usage.reasoning_output_tokens += Number(t.reasoning) || 0;
      usage.cache_read_input_tokens += Number(t.cache?.read) || 0;
      usage.cache_creation_input_tokens += Number(t.cache?.write) || 0;
      if (typeof ev.part.cost === 'number') {
        totalCost += ev.part.cost;
        costKnown = true;
      }
    }
    if (ev.type === 'error') {
      error = String(ev.error?.data?.message ?? ev.error?.message ?? ev.message ?? JSON.stringify(ev)).slice(0, 800);
    }
  }
  const modelUsage = {
    [model]: {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadInputTokens: usage.cache_read_input_tokens,
      cacheCreationInputTokens: usage.cache_creation_input_tokens,
      reasoningOutputTokens: usage.reasoning_output_tokens,
      ...(costKnown ? { costUSD: totalCost } : {}),
    },
  };
  const result = lines.length
    ? {
        subtype: completed && !error ? 'success' : 'error',
        is_error: !completed || Boolean(error),
        result: error && !lastText ? error : lastText,
        num_turns: messages || 1,
        usage,
        modelUsage,
        total_cost_usd: costKnown ? totalCost : null,
      }
    : null;
  return { result, init: { model, sessionId }, sessionId, tools, bash, editedFiles, assistantTurns: messages, lastText };
}

const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit_file', 'write_file', 'apply_patch', 'replace_file_content', 'multi_replace_file_content']);

function extractEditedPathsFromTool(name, input) {
  if (!EDIT_TOOL_NAMES.has(String(name ?? ''))) return [];
  if (!input || typeof input !== 'object') return [];
  const out = [];
  for (const k of ['file_path', 'path', 'Path', 'TargetFile', 'notebook_path']) {
    if (typeof input[k] === 'string' && input[k].trim()) out.push(input[k].trim());
  }
  return out;
}

/** Read one `codex exec --json` transcript into the same shape readStream gives for Claude Code. */
function readCodexStream(streamFile) {
  const lines = fs.existsSync(streamFile) ? fs.readFileSync(streamFile, 'utf8').split('\n').filter(Boolean) : [];
  const tools = {};
  const bash = [];
  const editedFiles = [];
  const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
  let threadId = null;
  let lastText = '';
  let messages = 0;
  let completed = false;
  let error = null;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'thread.started') threadId = ev.thread_id ?? null;
    if (ev.type === 'turn.completed') {
      completed = true;
      for (const k of Object.keys(usage)) usage[k] += Number(ev.usage?.[k]) || 0;
    }
    if (ev.type === 'turn.failed' || ev.type === 'error') error = String(ev.error?.message ?? ev.message ?? JSON.stringify(ev)).slice(0, 800);
    if (ev.type === 'item.completed' && ev.item) {
      const it = ev.item;
      if (it.type === 'agent_message' && String(it.text ?? '').trim()) {
        messages++;
        lastText = String(it.text).trim();
      } else if (it.type !== 'reasoning') {
        tools[it.type] = (tools[it.type] || 0) + 1;
        if (it.type === 'command_execution' && it.command) bash.push(String(it.command).slice(0, 200));
        if (it.type === 'file_change' && Array.isArray(it.changes)) {
          for (const ch of it.changes) if (ch?.path) editedFiles.push(String(ch.path));
        }
      }
    }
  }
  // The same fields readStream's "result" has, so the loop below treats both agents alike.
  const result = lines.length
    ? { subtype: completed && !error ? 'success' : 'error', is_error: !completed || Boolean(error), result: error && !lastText ? error : lastText, num_turns: messages, usage, total_cost_usd: null }
    : null;
  return { result, init: { model, threadId }, threadId, tools, bash, editedFiles, assistantTurns: messages, lastText };
}

/** Antigravity: the first call starts a conversation, each reply continues it by id. */
function agyArgs(message, conversationId) {
  return ['--print', message, '--model', model, '--output-format', 'stream-json', '--mode', cfg.mode, '--settings', JSON.stringify(cfg.settings), '--disable-slash-commands', ...(conversationId ? ['--conversation', conversationId] : [])];
}

/** Read one `agy --output-format stream-json` transcript into readStream's shape. */
function readAgyStream(streamFile) {
  const lines = fs.existsSync(streamFile) ? fs.readFileSync(streamFile, 'utf8').split('\n').filter(Boolean) : [];
  const tools = {};
  const bash = [];
  const editedFiles = [];
  let conversationId = null;
  let final = null;
  let initModel = null;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.event === 'init') {
      conversationId = ev.conversation_id ?? null;
      initModel = ev.init?.model ?? null;
    }
    const st = ev.step_update;
    if (ev.event === 'step_update' && st?.step_type === 'tool' && st.state !== 'ACTIVE') {
      tools[st.tool_name] = (tools[st.tool_name] || 0) + 1;
      if (st.tool_name === 'run_command' && st.tool_info?.parameters?.CommandLine) bash.push(String(st.tool_info.parameters.CommandLine).slice(0, 200));
      if (st.state !== 'ERROR' && st.state !== 'DENIED') {
        editedFiles.push(...extractEditedPathsFromTool(st.tool_name, st.tool_info?.parameters));
      }
    }
    if (ev.event === 'result') final = ev.result;
  }
  const u = final?.usage || {};
  const ok = final?.status === 'SUCCESS';
  const result = final
    ? { subtype: ok ? 'success' : 'error', is_error: !ok, result: String(final.response ?? ''), num_turns: final.num_turns ?? null, usage: { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0, cache_read_input_tokens: u.cache_read_tokens || 0, cache_creation_input_tokens: 0, reasoning_output_tokens: u.thinking_tokens || 0 }, total_cost_usd: null, denied_actions: final.denied_actions || [] }
    : null;
  return { result, init: { model: initModel }, conversationId: final?.conversation_id ?? conversationId, tools, bash, editedFiles, assistantTurns: final?.num_turns ?? 0, lastText: String(final?.response ?? '') };
}

/** `agy usage`: the Gemini limits left, in percent. */
function agyQuota() {
  const r = exec(cfg.cli, ['usage'], { timeoutMs: 60000 });
  const pick = (re) => {
    const m = re.exec(r.stdout || '');
    return m ? Number(m[1]) : null;
  };
  return { gemini_weekly_left_pct: pick(/^Gemini Models\s+Weekly Limit Remaining\s+(\d+)%/m), gemini_five_hour_left_pct: pick(/^Gemini Models\s+Five Hour Limit Remaining\s+(\d+)%/m), at: nowIso() };
}

/** Run claude in its own process group; kill the whole group (servers it started too) at the end. */
function runClaude({ cwd, argv, env, streamFile, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = fs.openSync(streamFile, 'w');
    const errFile = streamFile.replace(/\.jsonl$/, '.stderr.txt');
    const err = fs.openSync(errFile, 'w');
    const proc = spawn(cfg.cli, argv, { cwd, env: scrubBenchSecrets(env), detached: true, stdio: ['ignore', out, err] });
    let timedOut = false;
    const killGroup = (sig) => {
      try {
        process.kill(-proc.pid, sig);
      } catch {
        // gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 10000);
    }, Math.max(1000, timeoutMs));
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 2000);
      fs.closeSync(out);
      fs.closeSync(err);
      resolve({ code, signal, timedOut, ms: Date.now() - started, stderr: fs.readFileSync(errFile, 'utf8') });
    });
  });
}

/** Read one stream-json transcript: the final result, the tools used, completed edited files, the last words. */
function readStream(streamFile) {
  const lines = fs.existsSync(streamFile) ? fs.readFileSync(streamFile, 'utf8').split('\n').filter(Boolean) : [];
  let result = null;
  let init = null;
  const tools = {};
  const bash = [];
  const pendingEdits = new Map();
  const editedFiles = [];
  let assistantTurns = 0;
  let lastText = '';
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'system' && ev.subtype === 'init') init = ev;
    if (ev.type === 'result') result = ev;
    if (ev.type === 'assistant' && ev.message?.content) {
      assistantTurns++;
      for (const c of ev.message.content) {
        if (c.type === 'tool_use') {
          tools[c.name] = (tools[c.name] || 0) + 1;
          if (c.name === 'Bash' && c.input?.command) bash.push(String(c.input.command).slice(0, 200));
          const paths = extractEditedPathsFromTool(c.name, c.input);
          if (paths.length && c.id) pendingEdits.set(c.id, paths);
        }
        if (c.type === 'text' && c.text?.trim()) lastText = c.text.trim();
      }
    }
    if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        if (c.type === 'tool_result' && c.tool_use_id && pendingEdits.has(c.tool_use_id)) {
          if (!c.is_error) editedFiles.push(...pendingEdits.get(c.tool_use_id));
          pendingEdits.delete(c.tool_use_id);
        }
      }
    }
  }
  return { result, init, tools, bash, editedFiles, assistantTurns, lastText };
}

// ---- the person --------------------------------------------------------------------------------

const PERSON_PERSONA = [
  `You are a careful, busy developer who asked a coding assistant (${NAME}) to do some work in your project.`,
  'You do not write code, read files or run anything yourself. You only read what the assistant says when it stops, and reply.',
].join(' ');

function personPrompt(task, claudeSaid) {
  return buildSemanticJudgmentPrompt(task, claudeSaid, { withAction: true });
}

function personEnv() {
  const env = {};
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'PATH']) if (process.env[k] !== undefined) env[k] = process.env[k];
  for (const [k, v] of Object.entries(personCfg.env || {})) env[k] = expandHome(v);
  return scrubBenchSecrets(env);
}

/** One stateless call of the person model. No tools, no session saved. */
function askPerson(task, claudeSaid, logFile) {
  return new Promise((resolve) => {
    const started = Date.now();
    const promptText = personPrompt(task, claudeSaid);
    const argv = PERSON_IS_AGY
      ? [
          '--no-server',
          '--new-project',
          '--model', personCfg.model,
          '--output-format', 'json',
          '--disable-slash-commands',
          '--settings', JSON.stringify({ permissions: { deny: ['command(*)'] } }),
          ...(personCfg.extra_args || []),
          '--print', `${PERSON_PERSONA}\n\n${promptText}`,
        ]
      : [
          '-p', promptText,
          '--model', personCfg.model,
          '--output-format', 'json',
          '--tools', '',
          '--strict-mcp-config',
          '--permission-mode', 'dontAsk',
          '--settings', JSON.stringify({ disableAllHooks: true }),
          '--no-session-persistence',
          '--system-prompt', PERSON_PERSONA,
        ];
    const child = spawn(personCfg.cli || 'claude', argv, { env: personEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), 5 * 60000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      fs.appendFileSync(logFile, `${JSON.stringify({ at: nowIso(), cli: PERSON_CLI_BASE, model: personCfg.model, ms, code, out: out.slice(0, 20000), err: err.slice(-2000) })}\n`);
      let res = null;
      try {
        res = JSON.parse(out);
      } catch {
        res = null;
      }
      const text = String(PERSON_IS_AGY ? (res?.response ?? res?.result ?? '') : (res?.result ?? ''));
      let decision = null;
      const m = text.match(/\{[\s\S]*\}/);
      if (m) {
        try {
          decision = JSON.parse(m[0]);
        } catch {
          decision = null;
        }
      }
      const isErr = code !== 0 || Boolean(res?.is_error) || (PERSON_IS_AGY && res?.status && res.status !== 'SUCCESS');
      const quota = isErr && QUOTA.test(`${text}\n${res?.error ?? ''}\n${err}`);
      resolve({ decision, ms, cost: typeof res?.total_cost_usd === 'number' ? res.total_cost_usd : null, quota, error: !decision ? mask(`${code} ${text} ${err}`).slice(0, 600) : null });
    });
  });
}

/** Commit what Claude Code left in the project, onto main, as a person accepting the edits. */
function land(projectDir) {
  const g = (...a) => exec('git', a, { cwd: projectDir, env: GIT_ENV });
  const record = { branch_at_end: g('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), committed_by_claude: false, committed_by_runner: false, merged_branch: null, problems: [] };
  record.committed_by_claude = Number(g('rev-list', '--count', 'HEAD').stdout.trim()) > 1;
  if (g('status', '--porcelain').stdout.trim()) {
    g('add', '-A');
    const c = g('commit', '--quiet', '--no-verify', '-m', 'Agent: changes left in the working tree (committed by the runner)');
    record.committed_by_runner = c.ok;
    if (!c.ok) record.problems.push(`commit failed: ${c.out.trim().slice(0, 300)}`);
  }
  if (record.branch_at_end !== 'main') {
    const co = g('checkout', '--quiet', 'main');
    const m = co.ok ? g('merge', '--quiet', '--no-ff', '-m', `Merge ${record.branch_at_end}`, record.branch_at_end) : co;
    record.merged_branch = record.branch_at_end;
    if (!m.ok) record.problems.push(`merge of ${record.branch_at_end} into main failed: ${m.out.trim().slice(0, 300)}`);
  }
  return record;
}

async function oneRun({ taskId, n }) {
  const localTask = loadTask(taskId, { allowVersioned: true });
  const expectedRef = parseTaskRef(taskId);
  // A big task sets its own cap and scales the person's replies (task.json limits).
  // Two limits (runner/lib/limits.mjs). Setup 0's own cap (setups.json timeout_minutes) is its
  // ceiling for a task without its own limit; the tool is stopped at the ceiling.
  // Setup 0 is the baseline the others must beat, so it does not use limits.beat_minutes.
  const limits = resolveLimits({ policy: { limits: { ...policy.limits, beat_minutes: undefined } }, task: localTask, override: args['timeout-minutes'], baseCeiling: cfg.timeout_minutes });
  const timeoutMin = limits.ceiling_minutes;
  const caps = { ...baseCaps, person_turns: Number(localTask.limits?.person_max_replies ?? baseCaps.person_turns) };
  const id = runId({ setup: 0, orchestratorModel: model, task: localTask.id, run: n });
  const resultFile = path.join(resultsDir, `${id}.json`);
  if (fs.existsSync(resultFile)) {
    let verifiedRef = expectedRef;
    if (!verifiedRef.expectedSha256) verifiedRef = await resolveVerifiedTaskRef(taskId);
    const existing = readJson(resultFile);
    if (matchesExpectedTaskVersion(existing, verifiedRef)) {
      log(`- ${id}: results file exists for ${verifiedRef.reference}, skipped`);
      return { id, skipped: true, result: existing };
    }
    const gotVer = existing?.task?.version ?? existing?.task_version ?? 'unversioned';
    const gotSha = existing?.starter_sha256 ?? existing?.task?.starter_sha256 ?? 'none';
    throw new Error(`Refusing to start: existing result ${resultFile} is for task version ${gotVer} (starter ${gotSha}), which does not match requested ${verifiedRef.reference} (starter ${verifiedRef.expectedSha256 ?? 'unknown'}).`);
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  const workDir = path.join(workRoot, `${id}__${stamp}`);
  const projectDir = path.join(projectsRoot, `${id}__${stamp}`, localTask.project);
  const frozenTaskDirs = [localTask?.dir ? path.dirname(localTask.dir) : null].filter(Boolean);
  const sandboxSettingsFile = AGENT === 'claude' ? path.join(workDir, 'claude-sandbox-settings.json') : null;
  const agentCliArgs = IS_CODEX
    ? codexArgs('', null, projectDir)
    : IS_AGY
      ? agyArgs('', null)
      : IS_OPENCODE
        ? opencodeArgs('', null)
        : claudeArgs('', ['--session-id', 'isolation-check'], sandboxSettingsFile);
  const isolation = assertRunIsolation({
    projectDir,
    artifactDir: workDir,
    kitDir: KIT_DIR,
    frozenTaskDirs,
    cwd: projectDir,
    extraProtectedDirs: [resultsDir],
    agentArgs: agentCliArgs,
  });
  let sandboxMeta = null;
  if (AGENT === 'claude') {
    const sb = verifyClaudeSandboxAvailable({ cli: cfg.cli });
    if (!sb.ok) {
      throw new Error(`Refusing to start Claude Code run: ${sb.reason}`);
    }
    fs.mkdirSync(workDir, { recursive: true });
    const sandboxSettings = buildClaudeSandboxSettings({
      kitDir: KIT_DIR,
      artifactDir: workDir,
      frozenTaskDirs,
      extraProtectedDirs: [resultsDir],
    });
    writeJson(sandboxSettingsFile, sandboxSettings);
    const port = await checkLocalPort({ cli: cfg.cli, settingsFile: sandboxSettingsFile });
    if (!port.ok) throw new Error(`Refusing to start Claude Code run: ${port.reason}`);
    log(`  local port check: ok (${(port.ms / 1000).toFixed(1)} s, no AI used)`);
    sandboxMeta = { enabled: true, engine: sb.engine, settings_file: sandboxSettingsFile, local_port: port };
  } else {
    fs.mkdirSync(workDir, { recursive: true });
  }
  const pullDir = path.join(workDir, 'platform-pull');
  const pulled = pullTaskFromPlatform(taskId, pullDir);
  const task = {
    ...localTask,
    request: pulled.ticket,
    version: pulled.version,
    starter_sha256: pulled.starter_sha256,
    ...(pulled.acceptance_total !== null ? { acceptance_total: pulled.acceptance_total } : {}),
  };
  const testVer = assertTaskVersionCurrent({
    taskId: task.id,
    starterSha256: task.starter_sha256,
    requestText: task.request,
    answersVersion: answersVersion(localTask) ?? (localTask.clarification_answer ? 'v0' : null),
    personModel: personCfg.model,
  });
  // Hard cap: at most 3 valid runs per (task, test_version, setup, agent, model, effort),
  // checked across ALL saved result folders in the fixed store root (not just resultsDir).
  const effortVal = assertExplicitEffort(RESOLVED_EFFORT, `${AGENT}/${model}`);
  if (IS_OPENCODE && effortVal !== 'normal') {
    throw new Error(`Refused to start opencode/${model}: OpenCode has no configurable effort flag; effort must be "normal" (got "${effortVal}").`);
  }
  const versionArgs = IS_OPENCODE ? ['--standalone', '--version'] : ['--version'];
  const installedVersion = exec(cfg.cli, versionArgs, { timeoutMs: 15000 }).stdout.trim().split('\n')[0] || '';
  if (!args['allow-version-drift']) {
    assertFrozenToolVersion({ cli: cfg.cli, expectedVersion: cfg.frozen_version, actualVersion: installedVersion });
  }
  const existingSaved = collectSavedModelRuns({ resultsRoot: process.env.BENCH_RESULTS_ROOT || BENCH_ROOT, extraDirs: [resultsDir] });
  const capKey = modelAloneRunKey({ task: { id: task.id }, test_version: testVer.version, setup: { id: 0, agent: AGENT }, orchestrator: { model }, [REC_KEY]: { effort: effortVal } });
  const cap = checkModelRunCap({ key: capKey, existingRuns: existingSaved, requestedRuns: 1 });
  if (cap.allowed <= 0) throw new Error(cap.reason);
  const personLog = path.join(workDir, 'person.jsonl');
  const sessionId = crypto.randomUUID();
  const timeLimitS = Math.round(timeoutMin * 60);
  const onTimeLimitS = Math.round(limits.on_time_minutes * 60);
  log(`=== ${id}  (${task.id} ${testVer.version}, work folder ${workDir}, pulled ${pulled.reference})`);

  const result = {
    schema: 'tamma-benchmark-run/2',
    run_id: id,
    run_kind: 'official',
    test_version: testVer.version,
    test_version_reason: testVer.reason,
    checks_version: resolveChecksVersion({ task: { tests_version: testsVersion(localTask) } }),
    driver: AGENT === 'claude' ? 'claude-code-with-person' : `${AGENT}-with-person`,
    dry_run: false,
    setup: { id: 0, label: AGENT === 'claude' ? setup.label : `${NAME} with the same person`, agent: AGENT, tamma_ai: setup.tamma_ai, jev: false, jev_context: null, workflows: AGENT === 'claude' ? setup.workflows : `none: plain ${NAME} CLI gets the request once, with the same simulated person` },
    orchestrator: { account: cfg.account, model, provider: AGENT === 'claude' ? 'claude-code' : AGENT, _note: `No orchestrator: plain ${NAME}, one session, with the same simulated person as the Tamma setups.` },
    [REC_KEY]: {
      command: IS_CODEX
        ? `${cfg.cli} ${codexArgs('<message>', null, '<project>').map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}  (then: codex ${codexArgs('<message>', '<thread id>').map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')} for each reply)`
        : IS_AGY
          ? `${cfg.cli} ${agyArgs('<message>', null).map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}  (then the same with --conversation <id> for each reply)`
          : IS_OPENCODE
            ? `${cfg.cli} ${opencodeArgs('<message>', null).map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}  (then the same with --session <id> for each reply)`
            : `${cfg.cli} ${claudeArgs('<message>', ['--session-id', '<id>']).map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}  (then --resume <id> for each reply)`,
      tool_version: installedVersion || null,
      account_folder: IS_CODEX ? mask('~/.codex (the owner\'s login)') : IS_AGY ? mask('~/.gemini (the owner\'s login)') : IS_OPENCODE ? mask('~/.local/share/opencode (the owner\'s login)') : mask(cfg.env?.CLAUDE_CONFIG_DIR ?? '(tool default)'),
      permission_mode: IS_CODEX ? `sandbox ${cfg.sandbox}` : IS_AGY ? `mode ${cfg.mode}, session settings (allow/deny)` : IS_OPENCODE ? 'opencode run (non-interactive)' : cfg.permission_mode,
      allowed_tools: cfg.allowed_tools ?? null,
      disallowed_tools: cfg.disallowed_tools ?? null,
      effort: effortVal,
      timeout_minutes: timeoutMin,
      on_time_minutes: limits.on_time_minutes,
      session_id: sessionId,
      calls: [],
    },
    person_agent: { cli: PERSON_CLI_BASE, model: personCfg.model, account: personCfg.account ?? null, account_folder: personAccountFolder(), caps, cost_usd: 0, total_ms: 0, _about: "The person's own AI usage. Kept apart from the run's numbers (it stands in for a human)." },
    person_exchanges: [],
    judges: (roles.judges || []).map((j) => ({ name: j.name, model: j.model, tool: j.cli, account_folder: mask(String(j.env?.CLAUDE_CONFIG_DIR ?? '(tool default)')) })),
    automation_level: null,
    task_version: pulled.version,
    starter_sha256: pulled.starter_sha256,
    task: { id: task.id, slug: task.slug, version: pulled.version, starter_sha256: pulled.starter_sha256, answers_version: answersVersion(task), tests_version: testsVersion(task), kind: task.kind, project: task.project, title: task.title, request: task.request },
    run_index: n,
    started_at: nowIso(),
    ended_at: null,
    outcome: 'not_started',
    end_reason: null,
    orchestrator_done: { said_done: false, signal: `the person read "done" in ${NAME}'s last message`, at: null, verdict: null },
    verdicts: null,
    kit_checks: { pass: false, acceptance: null, checks: [] },
    wall_time_s: null,
    active_task_time_s: null,
    time_limit_s: timeLimitS,
    total_elapsed_s: null,
    on_time_limit_minutes: limits.on_time_minutes,
    ceiling_minutes: limits.ceiling_minutes,
    timing: { active_task_time_s: null, on_time_limit_s: onTimeLimitS, ceiling_s: timeLimitS, time_limit_s: timeLimitS, total_elapsed_s: null },
    too_slow: false,
    ai: null,
    roles_used: { roles: [AGENT === 'claude' ? 'claude-code' : AGENT], distinct: 1, _note: `Plain ${NAME} is one agent.` },
    needed_person: { total: 0, by_kind: {}, list: [] },
    question_judgments: [],
    failures: [],
    confounds: [],
    project: null,
    scope_notes: {},
    diff: null,
    isolation: { ...isolation, ...(sandboxMeta ? { sandbox: sandboxMeta } : {}) },
    artifacts: { work_dir: workDir, project_dir: projectDir, transcripts: [], person_log: personLog, question_judgments: path.join(workDir, 'question-judgments.jsonl') },
  };

  let baseline = null;
  let loadTimer = null;
  try {
    baseline = prepareProject(task, projectDir, { starterZip: pulled.zipPath });
    fs.rmSync(pullDir, { recursive: true, force: true });
    result.project = { baseline_sha: baseline.sha, baseline_npm_test: baseline.npm_test, baseline_npm_lint: baseline.npm_lint, baseline_tests: baseline.npm_test_counts, remotes: 'none' };
    const buildTracker = createBuildEditTracker(projectDir, baseline.sha);
    const judgmentsFile = result.artifacts.question_judgments;
    const env = cleanEnv(path.join(workDir, 'no-tamma'), cfg.env || {});
    delete env.TAMMA_HOME;
    const startedAt = Date.now();
    result.timeline = { request_at: new Date(startedAt).toISOString() };
    result.machine_load = loadRecord();
    loadTimer = setInterval(() => loadSample(result.machine_load), 20000);
    loadTimer.unref();
    const deadline = startedAt + timeoutMin * 60000;
    const totals = { turns: 0, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost: 0, costKnown: true, seconds: 0 };
    const tools = {};
    const bash = [];
    const byModel = {};
    let message = task.request;
    let continues = 0;
    let lastRes = null;
    let lastStderr = '';
    const rec = result[REC_KEY];
    let threadId = null;
    if (IS_AGY) {
      rec.quota_before = agyQuota();
      rec.denied_actions = [];
      for (const d of cfg._differences ? [cfg._differences] : []) result.confounds.push(d);
    }
    for (let call = 0; ; call++) {
      const streamFile = path.join(workDir, `${AGENT}-stream-${call}.jsonl`);
      result.artifacts.transcripts.push(streamFile);
      const sessionArgs = call === 0 ? ['--session-id', sessionId] : ['--resume', sessionId];
      const argv = IS_CODEX ? codexArgs(message, threadId, projectDir) : IS_AGY ? agyArgs(message, threadId) : IS_OPENCODE ? opencodeArgs(message, threadId) : claudeArgs(message, sessionArgs, sandboxSettingsFile);
      const r = await runClaude({ cwd: projectDir, argv, env, streamFile, timeoutMs: deadline - Date.now() });
      const s = IS_CODEX ? readCodexStream(streamFile) : IS_AGY ? readAgyStream(streamFile) : IS_OPENCODE ? readOpenCodeStream(streamFile) : readStream(streamFile);
      if (IS_OPENCODE && call === 0) {
        threadId = s.sessionId;
        rec.session_id = threadId;
        rec.opencode_version = installedVersion || null;
        rec.model_reported = model;
        if (!threadId && s.result) s.result.is_error = true;
      }
      if (IS_AGY) {
        if (call === 0) {
          threadId = s.conversationId;
          rec.session_id = threadId;
          rec.agy_version = exec(cfg.cli, ['--version']).stdout.trim() || null;
          rec.model_reported = s.init?.model ?? null;
          if (!threadId && s.result) s.result.is_error = true;
        }
        rec.denied_actions.push(...(s.result?.denied_actions || []).map((d) => ({ call, ...d })));
      }
      const res = s.result;
      lastRes = res;
      lastStderr = r.stderr;
      if (IS_CODEX && call === 0) {
        threadId = s.threadId;
        rec.session_id = threadId;
        rec.codex_version = exec(cfg.cli, ['--version']).stdout.trim() || null;
        if (!threadId && res) res.is_error = true;
      }
      if (IS_CODEX) {
        // Codex reports tokens, not cost. input_tokens includes the cached ones; reasoning tokens
        // are part of output_tokens (shown apart for the record).
        const u = res?.usage || {};
        res && (res.usage = { input_tokens: Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)), output_tokens: u.output_tokens || 0, cache_read_input_tokens: u.cached_input_tokens || 0, cache_creation_input_tokens: 0, reasoning_output_tokens: u.reasoning_output_tokens || 0 });
      }
      if (AGENT === 'claude' && call === 0) {
        rec.claude_code_version = s.init?.claude_code_version ?? null;
        rec.model_reported = s.init?.model ?? null;
      }
      for (const [k, v] of Object.entries(s.tools)) tools[k] = (tools[k] || 0) + v;
      bash.push(...s.bash);
      // Latch the earliest real source-file edit as soon as it happens (even if files are later restored).
      buildTracker.check({ editedFiles: s.editedFiles || [] });
      const u = res?.usage || {};
      totals.turns += res?.num_turns ?? s.assistantTurns;
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'reasoning_output_tokens']) totals[k] = (totals[k] || 0) + (Number(u[k]) || 0);
      if (typeof res?.total_cost_usd === 'number') totals.cost += res.total_cost_usd;
      else totals.costKnown = false;
      totals.seconds += res?.duration_ms ? res.duration_ms / 1000 : 0;
      for (const [m, mu] of Object.entries(res?.modelUsage || {})) {
        byModel[m] ??= {};
        for (const [k, v] of Object.entries(mu)) if (typeof v === 'number') byModel[m][k] = (byModel[m][k] || 0) + v;
      }
      const said = String(res?.result ?? s.lastText ?? '');
      rec.calls.push({ call, message: call === 0 ? '<request>' : message, exit: { code: r.code, signal: r.signal, timed_out: r.timedOut }, subtype: res?.subtype ?? null, turns: res?.num_turns ?? null, cost_usd: res?.total_cost_usd ?? null, seconds: Math.round(r.ms / 1000), last_message: mask(said).slice(-3000) });

      if ((res?.is_error || r.code !== 0) && QUOTA.test(`${res?.result ?? ''}\n${r.stderr}`)) {
        result.failures.push({ stage: 'quota', reason: 'the account is out of usage', detail: mask(`${res?.result ?? ''} ${r.stderr}`.trim()).slice(-500), at: nowIso() });
        result.outcome = 'blocked_by_quota';
        break;
      }
      if (r.timedOut || Date.now() >= deadline) {
        result.failures.push({ stage: 'timeout', reason: `stopped at the ${timeoutMin}-minute cap`, detail: '', at: nowIso() });
        result.outcome = 'timeout';
        result.end_reason = 'timeout';
        break;
      }
      if (!res || res.is_error || res.subtype !== 'success') {
        result.failures.push({ stage: 'claude', reason: `${NAME} ended with an error`, detail: mask(`${res?.subtype ?? 'no result'} ${res?.result ?? ''} ${r.stderr}`).slice(0, 800), at: nowIso() });
        result.outcome = 'failed';
        result.end_reason = 'claude_error';
        break;
      }

      // The person reads what Claude Code said and decides.
      const p = await askPerson(task, said, personLog);
      if (typeof p.ms === 'number') result.person_agent.total_ms = (result.person_agent.total_ms || 0) + p.ms;
      if (p.cost !== null) result.person_agent.cost_usd = Number((result.person_agent.cost_usd + p.cost).toFixed(4));
      if (p.quota || !p.decision || !['answer', 'continue', 'end'].includes(p.decision.action)) {
        result.failures.push({ stage: p.quota ? 'person_quota' : 'person', reason: p.quota ? "the person's account is out of usage" : 'the person gave no usable decision', detail: p.error ?? JSON.stringify(p.decision), at: nowIso() });
        result.outcome = p.quota ? 'blocked_by_quota' : 'failed';
        result.end_reason = 'person_error';
        break;
      }
      const d = p.decision;
      // Claude Code says the work is done and asks again about something the person already
      // answered: the person has nothing new to say (its answers are fixed texts), so the run ends
      // as done. Without this, the same answer went back six times in one calibration run
      // (tabby-currency run 1).
      const known = resolveAnswerFromJudgment(task, d).answers;
      if (d.action === 'answer' && d.says_done && known.length && known.every((a) => result.person_exchanges.some((x) => x.person_said?.includes(a)))) {
        d.action = 'end';
        d.reason = `already answered; work reported done (${String(d.reason ?? '').slice(0, 150)})`;
      }
      if (d.action === 'end') {
        result.person_exchanges.push({ at: nowIso(), after_call: call, person_ms: p.ms ?? null, [SAID_KEY]: mask(said).slice(-1500), action: 'end', says_done: Boolean(d.says_done), reason: String(d.reason ?? '').slice(0, 200) });
        result.end_reason = d.says_done ? 'said_done' : 'said_cannot_go_on';
        result.outcome = d.says_done ? 'done' : 'failed';
        if (d.says_done) result.orchestrator_done = { ...result.orchestrator_done, said_done: true, at: nowIso() };
        else result.failures.push({ stage: 'claude', reason: `${NAME} said it could not finish`, detail: mask(said).slice(-800), at: nowIso() });
        break;
      }
      const used = result.person_exchanges.filter((x) => x.action !== 'end').length;
      if (used >= caps.person_turns || (d.action === 'continue' && continues >= caps.continues)) {
        const which = used >= caps.person_turns ? `${caps.person_turns} person turns` : `${caps.continues} "go ahead" message(s)`;
        result.person_exchanges.push({ at: nowIso(), after_call: call, [SAID_KEY]: mask(said).slice(-1500), action: 'stopped_at_cap', wanted: d.action, reason: `cap: ${which}` });
        result.failures.push({ stage: 'person', reason: `${NAME} kept stopping; the person's cap (${which}) was reached`, detail: mask(said).slice(-600), at: nowIso() });
        result.outcome = 'not_finished';
        result.end_reason = 'person_cap';
        break;
      }
      if (d.action === 'continue') continues++;
      const beforeBuilding = !buildTracker.hasBuilt();
      const questionId = `${AGENT}-call-${call}`;
      let aboutAmbiguity = false;
      const maskedSaid = mask(said).slice(-1500);
      const qHash = questionTextHash(maskedSaid);
      if (d.action === 'answer') {
        const resolved = resolveAnswerFromJudgment(task, {
          about_ambiguity: d.about_ambiguity === true,
          topics: d.topics,
        });
        aboutAmbiguity = resolved.about_ambiguity;
        message = resolved.answer;
        const recorded = recordQuestionJudgment(judgmentsFile, {
          task_slug: task?.id ?? task?.slug ?? null,
          run_id: id,
          question_id: questionId,
          question: maskedSaid,
          ...(qHash ? { question_sha256: qHash } : {}),
          about_ambiguity: resolved.about_ambiguity,
          reason: String(d.reason ?? '').slice(0, 200),
          gave_clarification_answer: resolved.gave_clarification_answer,
          topics: resolved.topics,
          source: `${AGENT}-person`,
          action: d.action,
        });
        result.question_judgments.push(recorded);
      } else {
        message = policy.start.nudge_text;
      }
      const kind = d.action === 'answer' ? (aboutAmbiguity ? 'clarification' : 'question') : 'continue';
      const exchangeAt = nowIso();
      const questionFields = d.action === 'answer'
        ? { question_id: questionId, ...(qHash ? { question_sha256: qHash } : {}), asked_by: 'model', prompted: false, about_ambiguity: aboutAmbiguity, before_building: beforeBuilding }
        : {};
      // Store exchanges once in person_exchanges (not duplicated in needed_person.list); keep needed_person counters.
      result.person_exchanges.push({ at: exchangeAt, after_call: call, person_ms: p.ms ?? null, [SAID_KEY]: maskedSaid, action: d.action, kind, ...questionFields, person_said: message, reason: String(d.reason ?? '').slice(0, 200) });
      result.needed_person.by_kind[kind] = (result.needed_person.by_kind[kind] || 0) + 1;
      result.needed_person.total++;
      log(`  ${id}: person → ${d.action}${d.action === 'answer' ? ` (about_ambiguity=${aboutAmbiguity}, before_building=${beforeBuilding})` : ''} (${String(d.reason ?? '').slice(0, 80)})`);
    }
    result.wall_time_s = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    result.timeline.ended_at = nowIso();
    loadSample(result.machine_load);
    clearInterval(loadTimer);
    rec.tools_used = tools;
    rec.bash_commands = bash.slice(0, 300).map(mask);
    rec.final_message = mask(String(lastRes?.result ?? '')).slice(0, 4000);
    rec.stderr_tail = mask(lastStderr).slice(-600);
    if (!(AGENT === 'claude')) rec.reasoning_output_tokens = totals.reasoning_output_tokens;
    if (IS_AGY) rec.quota_after = agyQuota();
    const tokens = { input_tokens: totals.input_tokens, output_tokens: totals.output_tokens, cache_read_input_tokens: totals.cache_read_input_tokens, cache_creation_input_tokens: totals.cache_creation_input_tokens };
    let cost = totals.costKnown ? Number(totals.cost.toFixed(4)) : null;
    let costSource = cost === null ? null : 'reported by claude (sum over the session\'s calls)';
    if (cost === null && pricing) {
      try {
        // estimateCost reads cache_read_tokens / cache_write_tokens.
        cost = estimateCost(pricing, model, { ...tokens, cache_read_tokens: tokens.cache_read_input_tokens, cache_write_tokens: tokens.cache_creation_input_tokens });
        if (cost !== null) cost = Number(cost.toFixed(4));
        costSource = 'estimated from tokens at list price';
      } catch {
        cost = null;
      }
    }
    const seconds = Math.round(totals.seconds) || null;
    result.ai = {
      totals: { turns: totals.turns, ...tokens, cost_usd_est: cost, seconds },
      by_role: [{ role: AGENT === 'claude' ? 'claude-code' : AGENT, account: cfg.account, model, turns: totals.turns, ...tokens, seconds, cost_usd_est: cost }],
      by_model: byModel,
      cost_source: costSource,
      cost_note: IS_AGY
        ? "Subscription login: not billed per token. Antigravity reports tokens only and the kit has no price for Gemini 4 models, so the cost is unknown; antigravity.quota_before / quota_after show the share of the Gemini limits this run used."
        : IS_CODEX
        ? "Subscription login: not billed per token. Codex reports tokens only; this is those tokens at the API list price in config/pricing.json. The person's usage is under person_agent, not here."
        : "Subscription account: not billed per token. This is what Claude Code reported (API list price). The person's usage is under person_agent, not here.",
    };
    result.landing = land(projectDir);
    if (IS_CODEX && cfg.archive_sessions && threadId) {
      const a = exec(cfg.cli, ['archive', threadId]);
      rec.session_archived = a.ok;
    }
    for (const pr of result.landing.problems) result.failures.push({ stage: 'runner', reason: 'could not land the work on main', detail: pr, at: nowIso() });
  } catch (e) {
    clearInterval(loadTimer);
    result.failures.push({ stage: 'runner', reason: 'the runner hit an error', detail: mask(String(e.stack || e)).slice(0, 2000), at: nowIso() });
  }

  if (baseline && result.outcome !== 'blocked_by_quota') {
    try {
      const evaluation = evaluate(task, projectDir, baseline, workDir);
      result.kit_checks = {
        pass: evaluation.done_correct,
        acceptance: evaluation.acceptance_counts,
        ...(evaluation.ambiguity_checks ? { ambiguity: evaluation.ambiguity_checks } : {}),
        checks: evaluation.checks,
        _about: 'Mechanical checks by the kit on what is committed on main: merged, npm test, lint, hidden acceptance tests, task guards. A reference next to the judges, not a replacement for them.',
      };
      result.question_observation = {
        complete: true,
        driver: result.driver,
        observed_events: result.person_exchanges.length,
        judged_questions: result.question_judgments.length,
      };
      const ambSummary = summarizeRunAmbiguity({
        task,
        personExchanges: result.person_exchanges,
        neededPersonList: result.needed_person.list,
        ambiguityChecks: evaluation.ambiguity_checks,
        hasEvidence: hasQuestionObservationEvidence(result),
      });
      result.asked_before_building = ambSummary.asked_before_building;
      if (ambSummary.ambiguity) result.ambiguity = ambSummary.ambiguity;
      else delete result.ambiguity;
      result.scope_notes = evaluation.scope_notes;
      result.quality_checks = evaluation.quality ?? null;
      result.diff = evaluation.diff;
      result.project = { ...result.project, main_sha: evaluation.main_sha, changed_main: evaluation.merged, leftovers: evaluation.leftovers, tests_after: evaluation.npm_test_counts };
      const testsCheck = evaluation.checks.find((c) => c.id === 'npm_test_on_main');
      result.verdicts = judgeRun({ task, projectDir, baseline, judges: roles.judges, workDir, enabled: JUDGE, orchestratorSaidDone: result.orchestrator_done.said_done, kit: { tests_pass: testsCheck ? testsCheck.ok : null, checks_pass: evaluation.done_correct } });
      if (result.orchestrator_done.said_done && !evaluation.done_correct) {
        const failed = evaluation.checks.filter((c) => !c.ok);
        result.failures.push({ stage: 'done', reason: `${NAME} said done, but the kit's checks fail: ${failed.map((c) => c.id).join(', ')}`, detail: failed.map((c) => `${c.id}: ${c.detail}`).join(' | ').slice(0, 1500), at: nowIso() });
      }
      for (const name of result.verdicts.false_done_according_to || []) {
        result.failures.push({ stage: 'done', reason: `false "done" according to judge ${name}`, detail: result.verdicts.judges[name].reasons.slice(0, 800), at: nowIso() });
      }
    } catch (e) {
      result.failures.push({ stage: 'judge', reason: 'checking the outcome failed', detail: mask(String(e.stack || e)).slice(0, 1500), at: nowIso() });
    }
  }
  // Too slow is the kit's own failure, apart from its checks and the judges (who judge the work):
  // later than the on-time limit, or stopped at the ceiling.
  Object.assign(result, slowRecord({ limits, wallTimeS: result.wall_time_s, ceilingReached: result.outcome === 'timeout' }));
  if (result.too_slow) result.failures.push({ stage: 'too_slow', reason: tooSlowReason(result), detail: '', at: nowIso() });
  result.ended_at = nowIso();
  result.coding_models = codingModels({ ai: result.ai, orchestrator: result.orchestrator, setup: result.setup });
  const totalElapsedS = Number((Math.max(0, Date.parse(result.ended_at) - Date.parse(result.started_at)) / 1000).toFixed(1));
  result.active_task_time_s = result.wall_time_s;
  result.time_limit_s = timeLimitS;
  result.total_elapsed_s = totalElapsedS;
  result.timing = { active_task_time_s: result.wall_time_s, on_time_limit_s: onTimeLimitS, ceiling_s: timeLimitS, time_limit_s: timeLimitS, total_elapsed_s: totalElapsedS };
  writeJson(resultFile, result);
  const t = result.ai?.totals;
  const failedChecks = (result.kit_checks.checks || []).filter((c) => !c.ok).map((c) => c.id);
  const ex = result.person_exchanges.filter((x) => x.kind).map((x) => x.kind).join(',') || 'none';
  log(`  ${id}: ${result.outcome} (${result.end_reason ?? '–'}) in ${result.wall_time_s ?? '–'}s | coding: ${formatCodingModels(result.coding_models)} | on time (${result.on_time_limit_minutes} min): ${result.too_slow ? 'NO, too slow: counts as failed' : 'yes'} | kit checks: ${result.kit_checks.pass ? 'PASS' : `FAIL (${failedChecks.join(', ') || 'not run'})`} | turns ${t?.turns ?? '–'} | cost ${t?.cost_usd_est == null ? 'unknown' : `$${t.cost_usd_est.toFixed(2)}`} | person: ${ex} ($${result.person_agent.cost_usd.toFixed(2)})`);
  return { id, result };
}

// ---- the batch ------------------------------------------------------------------------------
log(`Setup 0 (${AGENT === 'claude' ? setup.label : `${NAME} with the same person`}): ${cfg.cli} on ${model}, account folder ${IS_CODEX ? '~/.codex' : IS_AGY ? '~/.gemini' : mask(cfg.env?.CLAUDE_CONFIG_DIR ?? '(default)')}, ${IS_CODEX ? `sandbox ${cfg.sandbox}` : IS_AGY ? `mode ${cfg.mode}` : cfg.permission_mode}, cap ${defaultTimeoutMin} min (or the task's limits.run_timeout_minutes)`);
log(`person: ${PERSON_CLI_BASE} / ${personCfg.model} on ${personAccountFolder()}; caps ${baseCaps.person_turns} turns (or the task's limits.person_max_replies), ${baseCaps.continues} "go ahead"`);
log(`tasks ${taskIds.join(',')}; runs ${runNumbers.join(',')}; parallel ${parallel}; results in ${resultsDir}${JUDGE ? '; judging each run' : ''}`);
if (!args.yes) {
  console.error(`\nThis spends AI usage (one ${NAME} session and a person per run). Re-run with --yes.`);
  process.exit(4);
}
for (const t of taskIds) {
  loadTask(t, { allowVersioned: true }); // fail early on a typo
  parseTaskRef(t);
}
await checkPlatformReachable(taskIds);
if (IS_AGY) {
  // The Neon judge of the Tamma runs uses the same Gemini quota: keep a floor.
  const q = agyQuota();
  const floor = Number(cfg.quota_floor_weekly_pct ?? 0);
  log(`Antigravity quota: Gemini weekly ${q.gemini_weekly_left_pct ?? '?'}% left, five-hour ${q.gemini_five_hour_left_pct ?? '?'}% left (floor ${floor}%)`);
  if (q.gemini_weekly_left_pct === null || q.gemini_weekly_left_pct < floor) {
    console.error(`Fix these first:\n- refused: the Gemini weekly limit left is ${q.gemini_weekly_left_pct ?? 'unknown'}%, below the floor of ${floor}% kept for the Neon judge (setups.json setup 0 antigravity.quota_floor_weekly_pct)\n written: nothing`);
    process.exit(7);
  }
}

// The same rule across processes: a Claude Code batch and a Codex batch running side by side never
// run the same task at once. One lock folder per task under <BENCH_ROOT>/locks; a lock whose
// process is gone is taken over.
const lockDir = (taskId) => path.join(BENCH_ROOT, 'locks', `person-task-${parseTaskRef(taskId).slug}`);
async function taskLock(taskId) {
  fs.mkdirSync(path.join(BENCH_ROOT, 'locks'), { recursive: true });
  let said = false;
  for (;;) {
    try {
      fs.mkdirSync(lockDir(taskId));
      fs.writeFileSync(path.join(lockDir(taskId), 'pid'), String(process.pid));
      return;
    } catch {
      let pid = 0;
      try {
        pid = Number(fs.readFileSync(path.join(lockDir(taskId), 'pid'), 'utf8'));
      } catch {
        pid = 0;
      }
      let alive = false;
      try {
        if (pid) process.kill(pid, 0);
        alive = Boolean(pid);
      } catch {
        alive = false;
      }
      if (!alive && pid) {
        fs.rmSync(lockDir(taskId), { recursive: true, force: true });
        continue;
      }
      if (!said) log(`  waiting: another run of ${taskId} is going (pid ${pid || '?'}); runs of the same task never overlap`);
      said = true;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
function taskUnlock(taskId) {
  fs.rmSync(lockDir(taskId), { recursive: true, force: true });
}

const queue = runNumbers.flatMap((n) => taskIds.map((taskId) => ({ taskId, n })));
let stopped = null;
let exitCode = 0;
// Runs of the same task never overlap: they would share the app's default port, and one run's
// manual testing could reach another run's server. Different tasks use different default ports.
const busy = new Set();
async function worker() {
  while (queue.length && !stopped) {
    const at = queue.findIndex((q) => !busy.has(q.taskId));
    if (at < 0) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    const [item] = queue.splice(at, 1);
    busy.add(item.taskId);
    await taskLock(item.taskId);
    const r = await oneRun(item).finally(() => {
      busy.delete(item.taskId);
      taskUnlock(item.taskId);
    });
    await stopStrays([r.result?.artifacts?.work_dir]).catch(() => {});
    const q = r.result?.failures?.find((f) => f.stage === 'quota' || f.stage === 'person_quota');
    if (q) {
      stopped = `${q.reason}: ${q.detail}`;
      exitCode = 6;
    }
  }
}
await Promise.all(Array.from({ length: parallel }, worker));
if (stopped) log(`\nStopped: ${stopped}`);
const s = exec(process.execPath, [path.join(KIT_DIR, 'runner', 'summarize.mjs'), '--dir', resultsDir]);
log(`\n${(s.stderr || s.stdout).trim()}`);
if (fs.existsSync(resultsDir) && fs.readdirSync(resultsDir).some((f) => /^(?:(?:daemon-)?s\d+__.*\.json|result\.json)$/.test(f) && !f.endsWith('.timeline.json'))) {
  const base = path.basename(resultsDir);
  const label = base.startsWith('results-') ? base.slice('results-'.length) : base;
  try {
    const imp = importResultsToPlatform({ dir: resultsDir, label });
    if (imp.output) log(`\n${imp.output}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`\nERROR: ${msg} — retry with import-pending.sh`);
    exitCode = exitCode || 1;
  }
}
process.exitCode = exitCode;
