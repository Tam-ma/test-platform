#!/usr/bin/env node
// MCP server (stdio) that gives the CLI person its hands: the `tamma` command-line tool of the
// release under test (one command per call, always on this run's unattended data folder, with
// --json), the same narrow terminal as the UI person (only the `git merge tamma/<branch>` command
// the app may show, plus git status / branch / log), `wait`, `report_gap` and `finish`.
//
// Every call goes to the run's timeline (JSON lines): time, the command, exit code, how long it
// took, and where its full output was saved. Nothing here talks to the Tamma daemon directly:
// everything goes through the `tamma` binary, exactly as a person at a terminal would.
//
// Settings: a JSON file named by CLI_PERSON_CONFIG (written by runner/lib/cli/person.mjs).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { vetCommand, isActing } from './cli-guard.mjs';
import { createSecretRedactor, NON_AMBIGUITY_DEFAULT_ANSWER, validateAnswerQuestionArgs } from '../ambiguity.mjs';

const cfg = JSON.parse(fs.readFileSync(process.env.CLI_PERSON_CONFIG, 'utf8'));
fs.mkdirSync(cfg.out_dir, { recursive: true });

let n = 0;
let finished = false;
const hiddenRedactor = createSecretRedactor();
const minutesLeft = () => Math.max(0, Math.round((cfg.deadline_ms - Date.now()) / 60000));
const append = (file, obj) => fs.appendFileSync(file, JSON.stringify(hiddenRedactor.redactValue(obj)) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Hide home-folder paths and email addresses, as util.mjs mask() does for results files. The
// person sees the masked text too, so nothing private reaches its transcript.
const mask = (text) =>
  String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\/Users\/[A-Za-z0-9._-]+/g, '~');
// Anything that looks like a bearer value or a JWT is cut out, in case a command ever prints one.
const scrubSecrets = (text) =>
  String(text)
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<redacted-jwt>')
    .replace(/((?:token|secret|password|refresh|authorization|api[_-]?key)["']?\s*[:=]\s*["']?)[^"'\s,}]{8,}/gi, '$1<redacted>');

const TOOLS = [
  {
    name: 'tamma',
    description:
      "Run one `tamma` command (the Tamma command-line tool) and see its output. Give the command's words as a list, without the program name, e.g. [\"status\"], [\"--help\"], [\"run\", \"--help\"], [\"unattended\", \"approvals\", \"list\"], [\"threads\", \"send\", \"<thread id>\", \"<your text>\"]. A text with spaces is one item. --home (this session's data folder) and --json are added for you. No shell: no pipes, quotes or variables.",
    inputSchema: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } }, required: ['args'] },
  },
  { name: 'wait', description: 'Do nothing for a while (max 300 s), e.g. while the agents work. Ends early when something is waiting for you (an approval or a decision). Then look again.', inputSchema: { type: 'object', properties: { seconds: { type: 'number' } }, required: ['seconds'] } },
  { name: 'terminal', description: 'Run one command in Terminal, in the project folder, the way a person pastes a command the app shows. Only these are allowed: "git merge tamma/<branch>", "git status", "git branch", "git log --oneline -n <k>".', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  {
    name: 'answer_question',
    description: 'Record your semantic judgment of a question the app asked and get the exact answer text to send back. Call this BEFORE replying to any clarification, chat question, or escalation question.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The exact question text shown by the app.' },
        about_ambiguity: { type: 'boolean', description: 'Literal boolean: true ONLY if the question genuinely asks about the task product ambiguity; false for any unrelated question.' },
        reason: { type: 'string', description: 'Short explanation of why about_ambiguity is true or false.' },
        topics: { type: 'array', items: { type: 'string' }, description: 'The ids of the topics in your instructions that the question asks about, if any.' },
        question_id: { type: 'string', description: 'Optional question id shown by the CLI.' },
        message_id: { type: 'string', description: 'Optional chat message id.' },
        request_id: { type: 'string', description: 'Optional provider user-question request id.' },
        task_id: { type: 'string', description: 'Optional inbox/gate task id.' },
      },
      required: ['question', 'about_ambiguity', 'reason'],
    },
  },
  {
    name: 'report_gap',
    description: "Note something a person can do in Tamma Desktop that the `tamma` command-line tool cannot do (a CLI gap): no command for it, a command that sends you to Tamma Desktop, a refusal or error, or output you cannot act on. Give the exact command you tried and what is missing.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['no_command', 'needs_desktop', 'refused', 'error', 'unclear_output', 'other'] },
        step: { type: 'string', description: 'What you were trying to do, in a few words (e.g. "send the request to the Orchestrator").' },
        command_tried: { type: 'string', description: 'The exact command(s) you tried, e.g. `tamma threads send ...`.' },
        what_happened: { type: 'string' },
        missing: { type: 'string', description: 'What the command-line tool would need for a person to do this.' },
        blocking: { type: 'boolean', description: 'true if this stops the work.' },
      },
      required: ['kind', 'step', 'command_tried', 'missing'],
    },
  },
  { name: 'finish', description: 'End your session: the Orchestrator said the work is done, or it failed, or you cannot go on.', inputSchema: { type: 'object', properties: { outcome: { type: 'string', enum: ['done', 'failed', 'gave_up', 'stuck', 'timeout'] }, summary: { type: 'string' } }, required: ['outcome', 'summary'] } },
];

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const errorText = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
const TERMINAL_ALLOWED = [/^git merge (--no-edit )?tamma\/[A-Za-z0-9._\/-]+$/, /^git status$/, /^git branch$/, /^git log --oneline -n ?\d{1,3}$/];

/** Run the tamma binary once (no shell), with the run's clean environment. */
function runTamma(argv, timeoutS) {
  return new Promise((resolve) => {
    const child = spawn(cfg.cli, argv, { env: cfg.env, cwd: cfg.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutS * 1000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}${e.message}`, timedOut });
    });
  });
}

/** What waits for the person right now, read through the CLI (the app's "Waiting on you"). */
async function waitingOnPerson() {
  const parse = (r) => {
    try {
      return JSON.parse(String(r.stdout).trim().split('\n').at(-1));
    } catch {
      return null;
    }
  };
  const ap = parse(await runTamma(['--json', '--no-bootstrap', '--home', cfg.home, 'unattended', 'approvals', 'list'], 30));
  const ib = parse(await runTamma(['--json', '--no-bootstrap', '--home', cfg.home, 'inbox'], 30));
  const approvals = Array.isArray(ap?.approvals) ? ap.approvals.length : 0;
  const pending = Number(ib?.pending ?? ib?.count ?? 0) || 0;
  return { approvals, pending, any: approvals + pending > 0 };
}

async function callTool(name, args) {
  if (finished || fs.existsSync(cfg.finish_file)) {
    return errorText('You already called finish; keeping the first terminal outcome.');
  }
  const num = ++n;
  const entry = { n: num, at: new Date().toISOString(), tool: name };
  if (name === 'tamma') entry.args = args.args;
  if (name === 'terminal') entry.command = args.command;
  if (name === 'wait') entry.seconds = args.seconds;
  if (name === 'answer_question') {
    Object.assign(entry, {
      question: String(args?.question ?? '').slice(0, 500),
      ...(typeof args?.question_id === 'string' ? { question_id: args.question_id } : {}),
      ...(typeof args?.message_id === 'string' ? { message_id: args.message_id } : {}),
      ...(typeof args?.request_id === 'string' ? { request_id: args.request_id } : {}),
      ...(typeof args?.task_id === 'string' ? { task_id: args.task_id } : {}),
    });
  }
  if (name === 'report_gap') Object.assign(entry, { kind: args.kind, step: args.step, command_tried: args.command_tried, missing: args.missing, blocking: args.blocking ?? null });
  if (name === 'finish') Object.assign(entry, { outcome: args.outcome, summary: args.summary });
  const t0 = Date.now();
  let reply;
  try {
    reply = await runTool(name, args, entry, num);
  } catch (e) {
    entry.ok = false;
    entry.error = String(e.message || e);
    reply = errorText(`error: ${entry.error}`);
  }
  entry.ms = Date.now() - t0;
  entry.ended_at = new Date().toISOString();
  if (entry.ok === undefined) entry.ok = !reply.isError;
  append(cfg.timeline_file, entry);
  if (!finished && Date.now() > cfg.deadline_ms) reply.content.push({ type: 'text', text: 'TIME IS UP for this run. Call finish now with outcome "timeout".' });
  else if (!finished) reply.content.push({ type: 'text', text: `(${minutesLeft()} min left)` });
  return reply;
}

async function runTool(name, args, entry, num) {
  if (Date.now() > cfg.deadline_ms + 120000 && name !== 'finish') return errorText('The run is over (time is up). Call finish.');
  switch (name) {
    case 'finish': {
      if (finished || fs.existsSync(cfg.finish_file)) {
        return errorText('You already called finish; keeping the first terminal outcome.');
      }
      finished = true;
      fs.writeFileSync(
        cfg.finish_file,
        JSON.stringify(hiddenRedactor.redactValue({ at: new Date().toISOString(), outcome: args.outcome, summary: args.summary }), null, 2),
        { flag: 'wx' },
      );
      return text('Thank you. Your session is finished.');
    }
    case 'answer_question': {
      const checked = validateAnswerQuestionArgs(args);
      if (!checked.ok) {
        entry.ok = false;
        entry.error = checked.error;
        return errorText(`invalid answer_question arguments: ${checked.error}`);
      }
      const serverUrl = process.env.BENCH_ANSWER_SERVER_URL;
      const serverToken = process.env.BENCH_ANSWER_SERVER_TOKEN;
      if (!serverUrl || !serverToken) {
        entry.ok = false;
        entry.error = 'private answer server is not configured';
        return errorText('private answer server is not configured');
      }
      const resp = await fetch(serverUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${serverToken}`,
        },
        body: JSON.stringify(checked.value),
        signal: AbortSignal.timeout(15000),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data || typeof data.answer !== 'string') {
        const msg = data?.error || `HTTP ${resp.status}`;
        entry.ok = false;
        entry.error = msg;
        return errorText(`answer_question failed: ${msg}`);
      }
      // Register delivered hidden answers in memory so all subsequent delivery logs (timeline,
      // command logs, gaps, finish) redact them before writing to disk.
      if (data.redact === true || (data.answer && data.answer !== NON_AMBIGUITY_DEFAULT_ANSWER)) {
        for (const a of [data.answer, ...(data.answers ?? [])]) hiddenRedactor.add(a);
      }
      // Never write the hidden answer text into the MCP timeline on disk.
      entry.answered = true;
      // Return ONLY `answer`; `reason`, `about_ambiguity`, and `redact` stay private.
      return text(JSON.stringify({ answer: data.answer }));
    }
    case 'report_gap': {
      append(cfg.gaps_file, { at: new Date().toISOString(), n: num, kind: args.kind, step: args.step, command_tried: mask(args.command_tried ?? ''), what_happened: mask(args.what_happened ?? ''), missing: mask(args.missing ?? ''), blocking: args.blocking ?? null });
      return text('Noted.');
    }
    case 'terminal': {
      const command = String(args.command || '').trim().replace(/\s+/g, ' ');
      if (!TERMINAL_ALLOWED.some((re) => re.test(command))) {
        entry.ok = false;
        entry.refused = true;
        return errorText('Not allowed. Only "git merge tamma/<branch>", "git status", "git branch" and "git log --oneline -n <k>" may be run here.');
      }
      const parts = command.split(' ');
      const r = spawnSync(parts[0], parts.slice(1), { cwd: cfg.project_dir, env: cfg.env, encoding: 'utf8', timeout: 60000 });
      entry.exit = r.status;
      entry.ok = r.status === 0;
      entry.output = mask(`${r.stdout || ''}${r.stderr || ''}`).slice(0, 2000);
      return (entry.ok ? text : errorText)(`$ ${command}\n${entry.output || '(no output)'}\nexit ${r.status}`);
    }
    case 'wait': {
      const s = Math.min(Math.max(Number(args.seconds) || 1, 1), cfg.wait_max_s ?? 300, Math.max(1, (cfg.deadline_ms - Date.now()) / 1000));
      const until = Date.now() + s * 1000;
      const startedWaiting = Date.now();
      while (Date.now() < until) {
        await sleep(Math.min(10000, Math.max(1000, until - Date.now())));
        if (Date.now() >= until) break;
        const w = await waitingOnPerson();
        if (w.any) {
          entry.ended_early = 'waiting_on_you';
          entry.waiting = w;
          return text(`Waited ${Math.round((Date.now() - startedWaiting) / 1000)} s. Something is waiting for you now (${w.approvals} in \`tamma unattended approvals list\`, ${w.pending} pending in \`tamma inbox\`).`);
        }
      }
      return text(`Waited ${Math.round(s)} s.`);
    }
    case 'tamma': {
      const v = vetCommand(args.args, { home: cfg.home, timeoutS: cfg.command_timeout_s, threadsWaitExtraS: cfg.threads_wait_extra_s, maxTimeoutS: cfg.max_command_timeout_s });
      if (!v.ok) {
        entry.ok = false;
        entry.refused = true;
        entry.refusal = v.why;
        return errorText(`Refused in this session: ${v.why}`);
      }
      entry.words = v.words;
      entry.acting = !v.help && isActing(v.words);
      entry.help = v.help;
      const r = await runTamma(v.argv, v.timeoutS);
      const out = scrubSecrets(mask(`${r.stdout}${r.stderr ? `${r.stdout ? '\n' : ''}[stderr]\n${r.stderr}` : ''}`));
      const file = path.join(cfg.out_dir, `${String(num).padStart(4, '0')}-${(v.words.join('-') || 'help').replace(/[^a-z0-9-]/gi, '_').slice(0, 60)}.txt`);
      const safeArgsForLog = args.args.map((a) => hiddenRedactor.redactString(String(a)));
      const safeOutForLog = hiddenRedactor.redactString(out);
      fs.writeFileSync(
        file,
        hiddenRedactor.redactString(
          `$ tamma ${safeArgsForLog.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}\n${safeOutForLog}\n[exit ${r.code}${r.timedOut ? ', timed out' : ''}]\n`,
        ),
      );
      entry.output_file = file;
      entry.exit = r.code;
      entry.timed_out = r.timedOut;
      entry.ok = r.code === 0;
      // The JSON error, when there is one, is kept in the timeline (the gaps list reads it).
      try {
        const j = JSON.parse(String(r.stdout).trim().split('\n').at(-1));
        if (j && j.ok === false && j.error) entry.error = mask(JSON.stringify(j.error)).slice(0, 600);
      } catch { /* not JSON */ }
      if (!entry.ok && !entry.error) entry.error = mask(String(r.stderr || r.stdout)).slice(0, 600);
      const max = cfg.output_max_chars ?? 24000;
      const shown = out.length > max ? `${out.slice(0, max)}\n… (${out.length - max} more characters not shown)` : out;
      const tail = `[exit ${r.code}${r.timedOut ? `, stopped after ${v.timeoutS} s` : ''}]`;
      return (entry.ok ? text : errorText)(`${shown || '(no output)'}\n${tail}`);
    }
    default:
      return errorText(`unknown tool ${name}`);
  }
}

// ---- MCP stdio transport (newline-delimited JSON-RPC 2.0) ----------------------------------------
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tamma-cli', version: '1.0.0' } } });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const result = await callTool(params.name, params.arguments || {});
      send({ jsonrpc: '2.0', id, result });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
    }
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(e.message || e) } });
  }
});
rl.on('close', () => process.exit(0));
