#!/usr/bin/env node
// MCP server (stdio) that gives the person agent its hands: the UI tool server's tools (the AX
// tool server by default: Accessibility actions on the Tamma process only),
// plus a narrow terminal for the one thing a person does outside the app (running the
// `git merge tamma/<branch>` command the app shows), a way to note UI defects, and `finish`.
//
// Every call is written to the run's timeline (JSON lines) with its time, target, the text typed
// and a screenshot taken right after it. Nothing here talks to the Tamma daemon.
//
// Settings: a JSON file named by UI_PERSON_CONFIG (written by runner/lib/ui/person.mjs).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { ToolClient } from './tool-client.mjs';
import { placeAndCheck } from './placement.mjs';
import { createSecretRedactor, NON_AMBIGUITY_DEFAULT_ANSWER, validateAnswerQuestionArgs } from '../ambiguity.mjs';
import { scrubBenchSecrets } from '../util.mjs';
import { createRequirementsReader, REQUIREMENTS_TOOLS } from './requirements-card.mjs';
import { COMPOSER_ID, createRequestGate, REQUEST_MISMATCH, runDeadline } from './request-gate.mjs';

const cfg = JSON.parse(fs.readFileSync(process.env.UI_PERSON_CONFIG, 'utf8'));
fs.mkdirSync(cfg.shots_dir, { recursive: true });
fs.mkdirSync(cfg.trees_dir, { recursive: true });

let client = null;
const getClient = async () => {
  if (!client || client.closed) {
    client = await ToolClient.connect(cfg.port, { timeoutMs: 20000 });
    // Remember what each ref was, so a click by ref can be told apart from a click on Send.
    const call = client.call.bind(client);
    client.call = async (cmd, ...rest) => {
      const r = await call(cmd, ...rest);
      if (cmd === 'tree') for (const m of String(r.result?.lines ?? '').matchAll(/^\s*(e\d+) (.*)$/gm)) refLines.set(m[1], m[2]);
      return r;
    };
  }
  return client;
};
const refLines = new Map();

let n = 0;
let finished = false;
const unnamedSeen = new Set();
const hiddenRedactor = createSecretRedactor();
const requirements = createRequirementsReader({ request: cfg.request ?? '' });
const timeLeft = () => { const s = Math.max(1, Math.ceil((runDeadline(cfg) - Date.now()) / 1000)); return s < 120 ? `${s} s left` : `${Math.floor(s / 60)} min left`; };
const append = (file, obj) => fs.appendFileSync(file, JSON.stringify(hiddenRedactor.redactValue(obj)) + '\n');
const defect = (d) => append(cfg.defects_file, { at: new Date().toISOString(), ...d });

// Until the request has gone out, nothing is sent from a message box that holds anything else.
const gate = createRequestGate({
  request: cfg.request ?? null,
  readComposer: async () => {
    const r = await (await getClient()).call('value', { target: { id: COMPOSER_ID } }, { timeoutMs: 30000 });
    if (!r.ok) throw new Error(`the message box could not be read: ${r.error}`);
    return r.result.found ? r.result.value : null;
  },
  targetText: (t) => refLines.get(t?.ref) ?? '',
  isSent: () => Boolean(cfg.request_sent_file) && fs.existsSync(cfg.request_sent_file),
  // The first time written counts: the time limit starts there.
  noteSent: () => cfg.request_sent_file && !fs.existsSync(cfg.request_sent_file) && fs.writeFileSync(cfg.request_sent_file, new Date().toISOString()),
});

// The status bar's own button, or a run in the Ongoing list that waits for the person: a requirements
// card shows only the second. Other places ("Merge Waiting on you", cards already answered) say
// nearly the same words, so only these two mean the app needs the person now.
const WAITING_BUTTON = /^\s*e\d+ button (?:title=)?"(?:Waiting on you \(\d+\)"|Open .*: Waiting for you")/m;
// How often a wait looks for it: every second here is added to each approval's time.
const LOOK_EVERY_S = 3;

const TARGET = {
  type: 'object',
  description:
    'Which element. Best: {"ref": "e12"} from the latest tree, or {"id": "..."} (accessibility identifier), or {"role": "button", "label": "Send"} (add "index" when several match), or {"label_contains": "...", "role": "..."}. Last resort: {"x": 100, "y": 200} in screen points inside the Tamma window (recorded as a fallback).',
  properties: {
    ref: { type: 'string' },
    id: { type: 'string' },
    role: { type: 'string' },
    label: { type: 'string' },
    label_contains: { type: 'string' },
    index: { type: 'integer' },
    x: { type: 'number' },
    y: { type: 'number' },
  },
};

const TOOLS = [
  { name: 'launch_app', description: 'Open Tamma Desktop (on this run\'s own data folder). Do this first.', inputSchema: { type: 'object', properties: {} } },
  { name: 'tree', description: 'The accessibility tree of the Tamma window: one line per element with a ref (e12), role, label, id, value and frame. Use it to find what to click. [UNNAMED] marks controls with no accessible name.', inputSchema: { type: 'object', properties: { max_nodes: { type: 'integer', description: 'default 600' } } } },
  { name: 'find', description: 'List elements matching role / label / label_contains / id, with their frames.', inputSchema: { type: 'object', properties: { role: { type: 'string' }, label: { type: 'string' }, label_contains: { type: 'string' }, id: { type: 'string' } } } },
  { name: 'screenshot', description: 'A picture of the Tamma window (only the window; there is no whole-screen picture).', inputSchema: { type: 'object', properties: {} } },
  { name: 'move', description: 'Move the mouse to a point inside the Tamma window (screen points, as in the tree). Points outside the window are refused.', inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] } },
  { name: 'hover', description: 'Move the mouse over an element.', inputSchema: { type: 'object', properties: { target: TARGET }, required: ['target'] } },
  { name: 'click', description: 'Click an element.', inputSchema: { type: 'object', properties: { target: TARGET }, required: ['target'] } },
  { name: 'double_click', description: 'Double-click an element.', inputSchema: { type: 'object', properties: { target: TARGET }, required: ['target'] } },
  { name: 'right_click', description: 'Right-click an element.', inputSchema: { type: 'object', properties: { target: TARGET }, required: ['target'] } },
  { name: 'type', description: 'Type text into the focused field (with a target, focus it first). "\\n" presses Return.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, target: TARGET }, required: ['text'] } },
  { name: 'key', description: 'Press a key or shortcut, e.g. "return", "escape", "tab", "cmd+n", "cmd+shift+g", "down".', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'scroll', description: 'Scroll inside an element (or the window). Negative dy scrolls down... try both if unsure.', inputSchema: { type: 'object', properties: { target: TARGET, dx: { type: 'number' }, dy: { type: 'number' } }, required: ['dy'] } },
  { name: 'drag', description: 'Drag from one element or point to another.', inputSchema: { type: 'object', properties: { from: TARGET, to: TARGET }, required: ['from', 'to'] } },
  { name: 'wait_for', description: 'Wait until an element appears (or, with gone=true, disappears). Up to timeout_s seconds (max 900).', inputSchema: { type: 'object', properties: { target: TARGET, timeout_s: { type: 'number' }, gone: { type: 'boolean' } }, required: ['target'] } },
  { name: 'wait', description: 'Do nothing for a while (max 300 s), e.g. while the agents work. Then look again.', inputSchema: { type: 'object', properties: { seconds: { type: 'number' } }, required: ['seconds'] } },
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
        question_id: { type: 'string', description: 'Optional question id shown by the app.' },
        message_id: { type: 'string', description: 'Optional chat message id.' },
        request_id: { type: 'string', description: 'Optional provider user-question request id.' },
        task_id: { type: 'string', description: 'Optional inbox/gate task id.' },
      },
      required: ['question', 'about_ambiguity', 'reason'],
    },
  },
  ...REQUIREMENTS_TOOLS,
  { name: 'report_defect', description: 'Note a problem with the app\'s interface: a control with no name, a stuck or confusing card, something you could not find or that did not respond.', inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['missing_name', 'stuck', 'confusing', 'not_responding', 'not_found', 'other'] }, description: { type: 'string' }, target: TARGET }, required: ['kind', 'description'] } },
  { name: 'finish', description: 'End your session: the Orchestrator said the work is done, or it failed, or you cannot go on.', inputSchema: { type: 'object', properties: { outcome: { type: 'string', enum: ['done', 'failed', 'gave_up', 'stuck', 'timeout'] }, summary: { type: 'string' } }, required: ['outcome', 'summary'] } },
];

const ACTIONS = new Set(['launch_app', 'move', 'hover', 'click', 'double_click', 'right_click', 'type', 'key', 'scroll', 'drag']);
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const errorText = (t) => ({ content: [{ type: 'text', text: t }], isError: true });

const TERMINAL_ALLOWED = [/^git merge (--no-edit )?tamma\/[A-Za-z0-9._\/-]+$/, /^git status$/, /^git branch$/, /^git log --oneline -n ?\d{1,3}$/];

async function saveShot(num, tool, scope = 'window') {
  const c = await getClient();
  const r = await c.call('screenshot', { scope, width: cfg.screenshot_width ?? 1400 }, { timeoutMs: 60000 });
  if (!r.ok || !r.result?.jpeg_base64) return { file: null, error: r.error ?? 'no image' };
  const file = path.join(cfg.shots_dir, `${String(num).padStart(4, '0')}-${tool}.jpg`);
  fs.writeFileSync(file, Buffer.from(r.result.jpeg_base64, 'base64'));
  return { file, base64: r.result.jpeg_base64, window_frame: r.result.window_frame };
}

function noteFallbacks(entry, result, tool) {
  if (result?.resolved_by === 'coordinates') {
    defect({ kind: 'coordinate_fallback', tool, n: entry.n, reason: result.fallback_reason ?? null, element: { role: result.role ?? null, label: result.label ?? null, id: result.id ?? null }, at_point: result.at ?? null, screenshot: entry.screenshot ?? null });
  } else if (result?.action_fallback) {
    // The AX server used something other than the element's own press action (AXConfirm, AXPick,
    // or a click posted to the app): the element does not behave like an accessible control.
    defect({ kind: 'action_fallback', tool, n: entry.n, where: result.where ?? null, used: result.action_fallback, reason: result.fallback_reason ?? null, element: { role: result.role ?? null, label: result.label ?? null, id: result.id ?? null }, screenshot: entry.screenshot ?? null });
  }
}

async function callTool(name, args) {
  if (finished || fs.existsSync(cfg.finish_file)) {
    return errorText('You already called finish; keeping the first terminal outcome.');
  }
  const num = ++n;
  const entry = { n: num, at: new Date().toISOString(), tool: name };
  if (args.target) entry.target = args.target;
  if (args.from) entry.from = args.from;
  if (args.to) entry.to = args.to;
  if (name === 'type') entry.text = args.text;
  if (name === 'key') entry.key = args.key;
  if (name === 'move') entry.point = [args.x, args.y];
  if (name === 'scroll') entry.delta = [args.dx ?? 0, args.dy];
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
  if (name === 'report_defect' || name === 'finish') Object.assign(entry, { kind: args.kind, outcome: args.outcome, description: args.description, summary: args.summary });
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
  if (!finished && Date.now() >= runDeadline(cfg)) {
    reply.content.push({ type: 'text', text: 'TIME IS UP for this run. Call finish now with outcome "timeout".' });
  } else if (!finished) {
    reply.content.push({ type: 'text', text: `(${timeLeft()})` });
  }
  return reply;
}

async function runTool(name, args, entry, num) {
  if (Date.now() > runDeadline(cfg) + 120000 && name !== 'finish') return errorText('The run is over (time is up). Call finish.');
  switch (name) {
    case 'finish': {
      if (finished || fs.existsSync(cfg.finish_file)) {
        return errorText('You already called finish; keeping the first terminal outcome.');
      }
      if (args.outcome === 'timeout' && Date.now() < runDeadline(cfg)) {
        entry.ok = false;
        entry.error = 'finish timeout before the time was up';
        return errorText(`The time is not up: ${Math.ceil((runDeadline(cfg) - Date.now()) / 1000)} seconds are left. Keep waiting and watching the app; call finish with "timeout" only when a tool answer says TIME IS UP.`);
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
      // tree snapshots, defects, finish) redact them before writing to disk.
      if (data.redact === true || (data.answer && data.answer !== NON_AMBIGUITY_DEFAULT_ANSWER)) {
        for (const a of [data.answer, ...(data.answers ?? [])]) hiddenRedactor.add(a);
      }
      // Never write the hidden answer text into the MCP timeline on disk.
      entry.answered = true;
      for (const a of data.answers ?? [data.answer]) requirements.answered(args.question, a);
      // Return ONLY `answer`; `reason`, `about_ambiguity`, and `redact` stay private.
      return text(JSON.stringify({ answer: data.answer }));
    }
    case 'read_requirements': {
      const r = await (await getClient()).call('tree', { max_nodes: 4000, text_limit: 20000 }, { timeoutMs: 120000 });
      if (!r.ok) return errorText(r.error);
      const shown = requirements.read(r.result.lines);
      entry.characters = shown.length;
      entry.truncated = Boolean(r.result.truncated);
      return { content: [{ type: 'text', text: shown || '(no text)' }, { type: 'text', text: requirements.checklist() }] };
    }
    case 'object_to_requirements': {
      const o = requirements.object(args);
      if (o.record && cfg.requirements_file) append(cfg.requirements_file, { at: new Date().toISOString(), ...o.record });
      if (!o.ok) {
        entry.ok = false;
        entry.error = o.error;
        return errorText(o.error);
      }
      return text(JSON.stringify({ message: o.message }));
    }
    case 'report_defect': {
      defect({ kind: `reported:${args.kind}`, n: num, description: args.description, target: args.target ?? null });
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
      const r = spawnSync(parts[0], parts.slice(1), { cwd: cfg.project_dir, env: scrubBenchSecrets(process.env), encoding: 'utf8', timeout: 60000 });
      entry.exit = r.status;
      entry.ok = r.status === 0;
      entry.output = `${r.stdout || ''}${r.stderr || ''}`.slice(0, 2000);
      return (entry.ok ? text : errorText)(`$ ${command}\n${entry.output || '(no output)'}\nexit ${r.status}`);
    }
    case 'wait': {
      const s = Math.min(Math.max(Number(args.seconds) || 1, 1), cfg.wait_max_s ?? 300, Math.max(1, (runDeadline(cfg) - Date.now()) / 1000 + 0.1));
      const c = await getClient();
      // A real person is told when the app needs them (the status bar says "Waiting on you (n)").
      // So a wait ends early when that shows; otherwise the person's own check interval, not the
      // app, would set how long every approval takes.
      const until = Date.now() + s * 1000;
      const startedWaiting = Date.now();
      while (Date.now() < until) {
        const chunk = Math.min(LOOK_EVERY_S, Math.max(1, (until - Date.now()) / 1000));
        const r = await c.call('wait', { seconds: chunk }, { timeoutMs: (chunk + 60) * 1000 });
        if (!r.ok) return errorText(r.error);
        if (Date.now() >= until) break;
        const t = await c.call('tree', { max_nodes: 2000 }, { timeoutMs: 60000 });
        if (t.ok && WAITING_BUTTON.test(t.result.lines ?? '')) {
          entry.ended_early = 'waiting_on_you';
          return text(`Waited ${Math.round((Date.now() - startedWaiting) / 1000)} s. The app now says it is waiting on you.`);
        }
      }
      return text(`Waited ${Math.round(s)} s.`);
    }
    case 'screenshot': {
      const shot = await saveShot(num, 'screenshot', 'window');
      entry.screenshot = shot.file;
      if (!shot.file) return errorText(`screenshot failed: ${shot.error}`);
      return { content: [{ type: 'image', data: shot.base64, mimeType: 'image/jpeg' }, { type: 'text', text: `window frame (screen points): ${JSON.stringify(shot.window_frame)}` }] };
    }
    case 'tree': {
      const c = await getClient();
      const r = await c.call('tree', { max_nodes: args.max_nodes ?? 600 }, { timeoutMs: 120000 });
      if (!r.ok) return errorText(r.error);
      const file = path.join(cfg.trees_dir, `${String(num).padStart(4, '0')}.txt`);
      fs.writeFileSync(file, hiddenRedactor.redactString(r.result.lines ?? ''));
      entry.tree_file = file;
      entry.nodes = r.result.count;
      for (const u of r.result.unnamed || []) {
        const key = `${u.role}@${Math.round(u.frame[0] / 8)},${Math.round(u.frame[1] / 8)},${Math.round(u.frame[2] / 8)},${Math.round(u.frame[3] / 8)}`;
        if (unnamedSeen.has(key)) continue;
        unnamedSeen.add(key);
        defect({ kind: 'missing_accessible_name', n: num, role: u.role, frame: u.frame, value: u.value || null, tree_file: file });
      }
      const head = r.result.state !== 'foreground' ? `(app state: ${r.result.state})\n` : '';
      return text(`${head}${r.result.lines || '(empty)'}${r.result.truncated ? '\n… (truncated; ask for more with max_nodes)' : ''}`);
    }
    case 'find': {
      const c = await getClient();
      const r = await c.call('find', args);
      if (!r.ok) return errorText(r.error);
      return text(JSON.stringify(r.result));
    }
    case 'wait_for': {
      const c = await getClient();
      const t = Math.min(Number(args.timeout_s) || 10, 900);
      // Wait in short pieces. While waiting for one thing, the app may ask for something else
      // (a merge card while the person watches for "Allow once"); a real person would notice.
      const startedAt = Date.now();
      const until = startedAt + t * 1000;
      let r;
      for (;;) {
        const piece = Math.max(1, Math.min(LOOK_EVERY_S, (until - Date.now()) / 1000));
        r = await c.call('wait_for', { target: args.target, timeout: piece, gone: Boolean(args.gone) }, { timeoutMs: (piece + 60) * 1000 });
        if (!r.ok) return errorText(r.error);
        const after = Math.round((Date.now() - startedAt) / 1000);
        if (!r.result.timed_out || Date.now() >= until) {
          entry.found = r.result.found;
          return text(JSON.stringify({ found: r.result.found, gone: r.result.gone ?? false, timed_out: r.result.timed_out ?? false, after_s: after }));
        }
        if (!args.gone) {
          const tr = await c.call('tree', { max_nodes: 2000 }, { timeoutMs: 60000 });
          if (tr.ok && WAITING_BUTTON.test(tr.result.lines ?? '')) {
            entry.found = false;
            entry.ended_early = 'waiting_on_you';
            return text(JSON.stringify({ found: false, timed_out: false, after_s: after, note: 'Not there yet, but the app says it is waiting on you for something else. Look at the screen.' }));
          }
        }
      }
    }
    default:
      break;
  }
  if (!ACTIONS.has(name)) return errorText(`unknown tool ${name}`);
  if (/click$/.test(name)) {
    let label = args.target?.label ?? /^button (?:title=)?"([^"]*)"/.exec(refLines.get(args.target?.ref) ?? '')?.[1];
    if (label == null && (args.target?.label_contains || args.target?.id)) {
      // Named by a part of its label or by its id: look up which element that is.
      const { ref, ...query } = args.target;
      const f = await (await getClient()).call('find', query, { timeoutMs: 60000 });
      label = f.ok ? f.result.matches?.[query.index ?? 0]?.label : null;
    }
    const refusal = requirements.beforeClick(label);
    if (refusal) {
      entry.ok = false;
      entry.error = refusal;
      return errorText(refusal);
    }
  }
  const c = await getClient();
  // Keep the full text of what the person is answering: the approval card's command is often cut
  // off in the picture ("Show every line"), and the app's own events do not hold it.
  if (name === 'click' && /^(Allow once|Deny|Confirm|Accept|Approve|Approve and start)/.test(args.target?.label ?? '')) {
    try {
      const tr = await c.call('tree', { max_nodes: 2000 }, { timeoutMs: 60000 });
      if (tr.ok) {
        const file = path.join(cfg.trees_dir, `${String(num).padStart(4, '0')}-before-click.txt`);
        fs.writeFileSync(file, hiddenRedactor.redactString(tr.result.lines ?? ''));
        entry.card_tree_file = file;
      }
    } catch { /* the click still goes ahead */ }
  }
  const stop = await gate.before(name, args);
  if (stop) {
    entry.ok = false;
    entry.error = `not sent: ${stop.reason}`;
    entry.request_gate = stop;
    if (!stop.stop) return errorText(`Not done: ${stop.reason}. Before the request is sent, only the message box itself can be used while it holds other text. Click the box, press cmd+a, and type the whole request again as one text.`);
    finished = true;
    fs.writeFileSync(cfg.finish_file, JSON.stringify({ at: new Date().toISOString(), outcome: 'failed', summary: `The kit stopped the run before the request was sent: ${stop.reason}.`, [REQUEST_MISMATCH]: stop }, null, 2), { flag: 'wx' });
    return errorText(`Nothing was sent: ${stop.reason}. The run is over. Do nothing more.`);
  }
  const cmd = name === 'launch_app' ? 'launch' : name;
  const r = await c.call(cmd, name === 'launch_app' ? {} : args, { timeoutMs: name === 'launch_app' ? 120000 : 90000 });
  const result = r.result ?? {};
  // After every launch the runner puts the window on the main display and checks it (placement.mjs).
  // If that fails the run cannot go on safely: the app is quit and the person is told to finish.
  if (name === 'launch_app' && r.ok && cfg.placer) {
    const placed = await placeAndCheck({ placer: cfg.placer, appPath: cfg.app_path, call: (cmd2, a2) => c.call(cmd2, a2, { timeoutMs: 60000 }) });
    entry.placement = placed;
    append(cfg.placement_file, { at: new Date().toISOString(), n: num, ...placed });
    if (!placed.ok) {
      await c.call('terminate', { quit_button: 'Quit Tamma', wait: 30 }, { timeoutMs: 90000 });
      entry.ok = false;
      entry.error = `placement: ${placed.problem}`;
      return errorText(`The app could not be shown safely (${placed.problem}). It was closed. This is a setup problem, not yours: call finish with outcome gave_up and say so.`);
    }
  }
  if (result.resolved_by) entry.resolved_by = result.resolved_by;
  if (result.role || result.label || result.id) entry.element = { role: result.role ?? null, label: result.label ?? null, id: result.id ?? null };
  if (result.fallback_reason) entry.fallback_reason = result.fallback_reason;
  if (!r.ok) {
    entry.ok = false;
    entry.error = r.error;
    defect({ kind: 'action_failed', tool: name, n: num, target: args.target ?? null, error: String(r.error).slice(0, 400) });
  }
  if (cfg.screenshot_after_actions !== false) {
    const shot = await saveShot(num, name);
    entry.screenshot = shot.file;
  }
  noteFallbacks(entry, result, name);
  await gate.after(); // also after an error: the click may have worked all the same
  if (!r.ok) return errorText(`failed: ${r.error}`);
  const said = { done: true };
  if (result.resolved_by) said.resolved_by = result.resolved_by;
  if (result.label) said.element = `${result.role ?? ''} "${result.label}"`;
  if (name === 'launch_app') Object.assign(said, { window: result.window, state: result.state });
  return text(JSON.stringify(said));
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
  if (id === undefined || id === null) return; // notifications
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tamma-ui', version: '1.0.0' } } });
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
rl.on('close', () => {
  client?.close();
  process.exit(0);
});
