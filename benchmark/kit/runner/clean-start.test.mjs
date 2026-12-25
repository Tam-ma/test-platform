// A run starts with an empty window state, sends exactly the task's request, and does not start on
// a build that cannot load its prompts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { appStorageDirs, clearAppStorage } from './lib/ui/app-storage.mjs';
import { applyRequirementsFaults, createRequirementsReader } from './lib/ui/requirements-card.mjs';
import { createSecretRedactor, NON_AMBIGUITY_DEFAULT_ANSWER } from './lib/ambiguity.mjs';
import { createRequestGate, markRequestMismatch, runDeadline, sendKind, sameRequest, submittedMismatch } from './lib/ui/request-gate.mjs';
import { passed } from './lib/limits.mjs';
import { loadRecord, loadSample } from './lib/machine-load.mjs';
import { promptProblems, savedIndex, waitForPrompts } from './lib/prompt-check.mjs';
import { KIT_DIR } from './lib/util.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'clean-start-'));
const REQUEST = '# Move a booking\n\nPeople cancel and book again.\n- Keep the history.\n';
const LEFTOVER = 'SECRET-LEFTOVER ask this one or all';

test("app storage: a planted draft is moved out of the bench app's folders; the person's app is not touched", async () => {
  const library = tmp();
  const keepIn = path.join(tmp(), 'before');
  const draft = path.join(library, 'WebKit', 'dev.tamma.desktop.bench', 'WebsiteData', 'LocalStorage', 'localstorage.sqlite3');
  const owner = path.join(library, 'WebKit', 'dev.tamma.desktop', 'localstorage.sqlite3');
  for (const f of [draft, owner]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, LEFTOVER);
  }
  const r = await clearAppStorage({ library, keepIn, isRunning: () => false, settleMs: 1 });
  assert.deepEqual(r.cleared, ['WebKit']);
  assert.ok(appStorageDirs({ library }).every((d) => !fs.existsSync(d)));
  assert.equal(fs.readFileSync(owner, 'utf8'), LEFTOVER);
  assert.equal(fs.readFileSync(path.join(keepIn, 'WebKit-0', 'WebsiteData', 'LocalStorage', 'localstorage.sqlite3'), 'utf8'), LEFTOVER);
  assert.deepEqual((await clearAppStorage({ library, keepIn, isRunning: () => false, settleMs: 1 })).cleared, []);
});

test('app storage: refused while the app runs, for another app, and when it keeps coming back', async () => {
  const library = tmp();
  await assert.rejects(clearAppStorage({ library, keepIn: tmp(), isRunning: () => true, quitWaitMs: 10 }), /still running/);
  assert.throws(() => appStorageDirs({ bundleId: 'dev.tamma.desktop', library }), /refusing/);
  const dir = path.join(library, 'WebKit', 'dev.tamma.desktop.bench');
  fs.mkdirSync(dir, { recursive: true });
  const again = setInterval(() => fs.mkdirSync(dir, { recursive: true }), 2);
  try {
    await assert.rejects(clearAppStorage({ library, keepIn: tmp(), isRunning: () => false, settleMs: 40 }), /came back/);
  } finally {
    clearInterval(again);
  }
});

test('gate: only the exact request passes; the difference never holds the text', async () => {
  const at = (text) => createRequestGate({ request: REQUEST, readComposer: async () => text, wait: async () => {} });
  const send = ['key', { key: 'cmd+return' }];
  assert.equal(await at(REQUEST).before(...send), null);
  assert.equal(await at(REQUEST.trimEnd()).before('click', { target: { label: 'Send' } }), null);
  assert.equal(await at('').before(...send), null);
  assert.equal(await at(null).before(...send), null);
  for (const bad of [LEFTOVER + REQUEST, `${REQUEST}x`, REQUEST.slice(0, -4), REQUEST.replace('People', 'people')]) {
    for (const act of [send, ['key', { key: 'enter' }], ['click', { target: { x: 1, y: 2 } }]]) {
      const stop = await at(bad).before(...act);
      assert.ok(stop, JSON.stringify([bad, act]));
      assert.equal(stop.stop, act[1].key === 'cmd+return', 'only an action that surely sends ends the run');
      assert.ok(!JSON.stringify(stop).includes('SECRET'));
    }
  }
  assert.deepEqual((await at(LEFTOVER + REQUEST).before(...send)).difference.extra_before, LEFTOVER.length);
  assert.equal(await at(REQUEST.slice(0, 9)).before('type', { text: REQUEST.slice(9) }), null, 'typing in parts never sends');
  assert.equal(await at(REQUEST.slice(0, 9)).before('click', { target: { id: 'workflow-composer' } }), null, 'the box itself may be clicked');
  assert.equal(await at(LEFTOVER).before('key', { key: 'cmd+a' }), null, 'selecting to clear is allowed');
  let reads = 0;
  const unreadable = createRequestGate({ request: REQUEST, readComposer: async () => { reads++; throw new Error('unreadable'); }, wait: async () => {} });
  assert.deepEqual(await unreadable.before(...send), { stop: true, reason: 'unreadable', difference: null });
  assert.equal(reads, 3);
});

test('gate: which clicks send', () => {
  const click = (target, line) => sendKind('click', { target }, line);
  assert.equal(click({ label: 'Send' }), 'send');
  assert.equal(click({ ref: 'e148' }, 'button "Send" @1595,1041 33x33'), 'send');
  assert.equal(click({ ref: 'e42' }, 'textView "Message Tamma" id=workflow-composer @793,997 835x45'), null);
  assert.equal(click({ ref: 'e1' }, 'button "Projects"'), 'maybe');
  assert.equal(click({ x: 1, y: 2 }), 'maybe');
  assert.equal(sendKind('key', { key: 'shift+return' }), null);
  assert.equal(sendKind('type', { text: 'a' }), null);
});

test('gate: off after the request has gone out, not before', async () => {
  let text = REQUEST;
  const g = createRequestGate({ request: REQUEST, readComposer: async () => text, wait: async () => {} });
  await g.before('click', {});
  await g.after(); // a click that did not send
  assert.equal(g.sent, false);
  await g.before('key', { key: 'cmd+return' });
  text = '';
  await g.after();
  assert.equal(g.sent, true);
  text = 'a later message';
  assert.equal(await g.before('key', { key: 'cmd+return' }), null);
});

test('gate: the run remembers the request went out when the person session starts again', async () => {
  let out = false;
  let text = REQUEST;
  const make = () => createRequestGate({ request: REQUEST, readComposer: async () => text, isSent: () => out, noteSent: () => { out = true; }, wait: async () => {} });
  const first = make();
  await first.before('key', { key: 'cmd+return' });
  text = null;
  await first.after();
  assert.equal(out, false, 'a box that is off screen proves nothing');
  await first.before('click', { target: { label: 'Send' } });
  text = REQUEST;
  await first.before('key', { key: 'cmd+return' });
  text = '';
  await first.after();
  assert.equal(out, true);
  text = 'any news?';
  assert.equal(await make().before('key', { key: 'cmd+return' }), null);
});

test('the message the app received decides: leftover text makes the run invalid, never a pass', () => {
  const ev = (text) => [{ type: 'ORC.MESSAGE.SUBMITTED', recorded_at: '2026-12-23T13:59:55Z', payload: { author: 'user', text } }, { type: 'ORC.MESSAGE.SUBMITTED', payload: { author: 'user', text: 'later' } }];
  assert.equal(submittedMismatch(ev(REQUEST.trim()), REQUEST), null);
  assert.equal(submittedMismatch([], REQUEST), null);
  const r = { outcome: 'done', end_reason: 'completed', kit_checks: { pass: true } };
  assert.equal(markRequestMismatch(r, { events: ev(REQUEST), request: REQUEST }), false);
  assert.equal(r.outcome, 'done');
  assert.equal(markRequestMismatch(r, { events: ev(LEFTOVER + REQUEST), request: REQUEST }), true);
  assert.equal(r.outcome, 'setup_problem');
  assert.equal(r.outcome_before_setup_check, 'done');
  assert.deepEqual([r.kit_checks.pass, r.kit_checks.pass_before_setup_check], [false, true]);
  assert.match(r.end_reason, /^invalid: /);
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.ok(sameRequest('a\r\nb ', 'a\nb'));
});

/** The person's real MCP server against a stand-in app whose message box starts with `leftover`. */
async function session(leftover, steps, more = {}) {
  let box = leftover;
  let sent = null;
  const statusLine = { text: 'e9 button title="Merge Waiting on you" @1,1 9x9' };
  const app = net.createServer((sock) => readline.createInterface({ input: sock }).on('line', (l) => {
    const { id, cmd, args } = JSON.parse(l);
    const result = {};
    if (cmd === 'value') Object.assign(result, { found: true, value: box });
    if (cmd === 'type') box += args.text;
    if (cmd === 'key' && args.key === 'cmd+return') [sent, box] = [box, ''];
    if (cmd === 'tree') result.lines = statusLine.text;
    if (cmd === 'find') result.matches = [{ label: args.id === 'ok' || args.label_contains === 'requirements' ? 'Approve requirements' : 'Approve plan' }];
    sock.write(`${JSON.stringify({ id, ok: true, result })}\n`);
  }));
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const dir = tmp();
  const cfg = { port: app.address().port, shots_dir: path.join(dir, 's'), trees_dir: path.join(dir, 't'), timeline_file: path.join(dir, 'tl'), defects_file: path.join(dir, 'd'), requirements_file: path.join(dir, 'req'), finish_file: path.join(dir, 'finish.json'), project_dir: dir, deadline_ms: Date.now() + 60000, screenshot_after_actions: false, request: REQUEST, request_sent_file: path.join(dir, 'request-sent'), ...more };
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify(cfg));
  const mcp = spawn(process.execPath, [path.join(KIT_DIR, 'runner/lib/ui/person-mcp.mjs')], { env: { PATH: process.env.PATH, UI_PERSON_CONFIG: path.join(dir, 'cfg.json') }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = readline.createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  const replies = [];
  for (const [i, [name, args, line]] of steps.entries()) {
    if (line) statusLine.text = line;
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: args } })}\n`);
    replies.push(JSON.parse((await lines.next()).value).result);
  }
  mcp.stdin.end();
  await new Promise((r) => mcp.on('exit', r));
  app.close();
  return { sent, replies, dir, finish: fs.existsSync(cfg.finish_file) ? JSON.parse(fs.readFileSync(cfg.finish_file, 'utf8')) : null };
}

test('person tools: text left in the box stops the run before anything is sent', async () => {
  const s = await session(LEFTOVER, [['type', { text: REQUEST }], ['key', { key: 'cmd+return' }]]);
  assert.equal(s.sent, null);
  assert.ok(s.finish.request_mismatch);
  assert.deepEqual(s.replies.map((r) => Boolean(r.isError)), [false, true]);
  assert.ok(!fs.readdirSync(s.dir).some((f) => fs.statSync(path.join(s.dir, f)).isFile() && fs.readFileSync(path.join(s.dir, f), 'utf8').includes('SECRET')));
  const r = { outcome: 'failed', kit_checks: null };
  markRequestMismatch(r, { finish: s.finish, request: REQUEST });
  assert.equal(r.outcome, 'setup_problem');
});

test('person tools: with an empty box the request goes out as it is, and later messages are free', async () => {
  const s = await session('', [['type', { text: REQUEST }], ['key', { key: 'cmd+return' }], ['type', { text: 'any news?' }], ['key', { key: 'cmd+return' }]]);
  assert.equal(s.finish, null);
  assert.equal(s.sent, 'any news?');
  assert.ok(s.replies.every((r) => !r.isError));
});

test('time limit: it counts from the request, and the person cannot give up before it is over', async () => {
  const stop = ['finish', { outcome: 'timeout', summary: 'x' }];
  const send = [['type', { text: REQUEST }], ['key', { key: 'cmd+return' }]];
  // The start-of-session limit is already over, yet the request has just gone out: the full limit is left.
  const early = await session('', [...send, stop], { deadline_ms: Date.now() + 200, limit_ms: 600000 });
  assert.equal(early.finish, null);
  assert.match(early.replies[2].content[0].text, /time is not up: 6\d\d|time is not up: 5\d\d/);
  const over = await session('', [...send, ['wait', { seconds: 2 }], stop], { limit_ms: 1000 });
  assert.match(over.replies[2].content.at(-1).text, /TIME IS UP/);
  assert.equal(over.finish.outcome, 'timeout');
  assert.equal(runDeadline({ deadline_ms: 5, limit_ms: 9, request_sent_file: '/nowhere' }), 5);
});

test('person tools: the status bar button with its count, or an ongoing run waiting for you, ends a wait early', async () => {
  const s = await session('', [['wait', { seconds: 2 }], ['wait', { seconds: 12 }, '   e353 button title="Waiting on you (1)" @1,1 9x9']]);
  assert.match(s.replies[0].content[0].text, /^Waited 2 s\.$/);
  assert.match(s.replies[1].content[0].text, /waiting on you/);
  const lines = ['   e11 button "Open Gathering requirements (Move a booking) in roombook: Waiting for you" @1,1 9x9',
    '   e11 button "Open Gathering requirements (Move a booking) in roombook: Writing" @1,1 9x9\n   e12 button title="Work brief Waiting on you" @1,1 9x9\n   e13 text value="Waiting for you" @1,1 9x9'];
  const [card, other] = await Promise.all(lines.map((l) => session('', [['wait', { seconds: 5 }, l]])));
  assert.match(card.replies[0].content[0].text, /waiting on you/);
  assert.match(other.replies[0].content[0].text, /^Waited 5 s\.$/);
});

test('person tools: a requirements document is read before it is approved, and an objection must quote both sides', async () => {
  const doc = '   e99 text value="Assumptions: past meetings are not changed. ⏎ Keep the \\"history\\"." @1,1 9x9\n   e105 button title="Approve requirements" @1,1 9x9';
  const approve = ['click', { target: { label: 'Approve requirements' } }];
  const s = await session('', [
    [...approve, doc], ['read_requirements', {}],
    ['object_to_requirements', { document_says: 'past meetings are not changed', source: 'request', said: 'you should also cover holidays' }],
    ['object_to_requirements', { document_says: 'the document never said this', source: 'request', said: 'Keep the history.' }],
    ['object_to_requirements', { document_says: 'past meetings are not changed', source: 'my_answer', said: 'Keep the history.' }],
    ['object_to_requirements', { document_says: 'past meetings are not changed', source: 'request', said: 'Keep the history.' }],
    approve, ['read_requirements', {}], approve,
  ]);
  assert.deepEqual(s.replies.map((r) => Boolean(r.isError)), [true, false, true, true, true, false, true, false, false]);
  assert.match(s.replies[1].content[0].text, /^Assumptions: past meetings are not changed\.\nKeep/);
  assert.match(s.replies[5].content[0].text, /contradicts my request/);
  const kept = JSON.parse(fs.readFileSync(path.join(s.dir, 'req'), 'utf8'));
  assert.deepEqual([kept.source, kept.document_says, kept.times], ['request', 'past meetings are not changed', 1]);
});

test('person tools: an approval by id or part of its label is held back too, another button is not', async () => {
  const s = await session('', [{ label_contains: 'requirements' }, { id: 'ok' }, { label_contains: 'Approve' }].map((target) => ['click', { target }]));
  assert.deepEqual(s.replies.map((r) => Boolean(r.isError)), [true, true, false]);
});

test('requirements: a cut or quoted part of a hidden answer is removed from the logs', () => {
  const r = createSecretRedactor(['Every later meeting in the series moves by the same amount, and none is left behind.']);
  const cut = r.redactString('my answer: "Every later meeting in the series moves by the same amo…" @1,1');
  assert.equal(cut, 'my answer: "[REDACTED_CLARIFICATION_ANSWER] amo…" @1,1');
  assert.equal(r.redactString('Every later meeting in the series stays'), 'Every later meeting in the series stays');
  const line = r.redactString(JSON.stringify({ t: 'x\nEvery later meeting in the\nseries moves by the same\namount, including ones' }));
  assert.equal(JSON.parse(line).t, 'x\n[REDACTED_CLARIFICATION_ANSWER], including ones');
});

test('requirements: an answer is quoted whole, is never written to the record, and is objected to twice at most', () => {
  const r = createRequirementsReader({ request: REQUEST });
  const line = 'e1 text value="Meetings already past are not changed." @1,1 9x9';
  const answer = 'Every later meeting moves, and they stay in the series.';
  r.answered('Which meetings move?', answer);
  r.answered('Colour?', NON_AMBIGUITY_DEFAULT_ANSWER);
  const object = (said) => { r.read(line); return r.object({ document_says: 'already past are not changed', source: 'my_answer', said }); };
  const first = object('every later  meeting MOVES');
  assert.ok(first.message.includes(answer));
  assert.ok(!JSON.stringify(first.record).includes('later meeting'));
  assert.equal(first.record.question, 'Which meetings move?');
  assert.equal(object(NON_AMBIGUITY_DEFAULT_ANSWER).ok, false);
  assert.equal(object('Every later meeting moves').record.times, 2);
  assert.match(object('Every later meeting moves').error, /often enough/);
  r.read('e1 text value="A second, different mistake." @1,1 9x9');
  assert.equal(r.object({ document_says: 'second, different mistake', source: 'my_answer', said: 'Every later meeting moves' }).record.times, 1);
  // Requoted, it is the same contradiction; a new one is still recorded when no objection is left.
  const quote = (document_says, text = document_says) => { r.read(`e1 text value="${text}" @1,1 9x9`); return r.object({ document_says, source: 'my_answer', said: 'Every later meeting moves' }); };
  assert.equal(quote('A second, different mistake.').record.times, 2);
  assert.match(quote('second, different').error, /often enough/);
  const last = quote('a third mistake, never sent');
  assert.deepEqual([last.ok, last.record.times], [false, 1]);
  const result = { failures: [] };
  applyRequirementsFaults(result, [{ ...first.record, at: 'x' }, { ...first.record, times: 2, at: 'y' }]);
  applyRequirementsFaults(result, []);
  assert.deepEqual([result.requirements_faults.length, result.failures.map((f) => f.stage)], [2, ['requirements_fault']]);
});

test('prompt check: an index the app cannot read is a problem; a full store is none', () => {
  const stages = [{ stage: 'plan', role: 'architect', action: 'plan-system-design' }];
  const all = ['architect/plan-system-design', 'developer/implement-fix'];
  assert.deepEqual(promptProblems({ stages, prompts: all.map((key) => ({ key })) }, all), []);
  assert.equal(promptProblems({ stages, prompts: [] }, all).length, 3);
  assert.match(promptProblems({ stages, prompts: [{ key: all[1] }] }, all)[0], /architect\/plan-system-design/);
  assert.deepEqual(promptProblems({ stages: [{ role: 'planner', action: 'x' }], wire_roles: [{ role: 'planner', wire_role: 'architect' }], prompts: [{ role: 'architect', action: 'x' }] }), []);
});

test('person tools: a harmless click with half the request typed is refused, and the run goes on', async () => {
  const half = REQUEST.slice(0, 12);
  const s = await session('', [['type', { text: half }], ['click', { target: { label: 'Projects' } }], ['type', { text: REQUEST.slice(12) }], ['key', { key: 'cmd+return' }]]);
  assert.deepEqual(s.replies.map((r) => Boolean(r.isError)), [false, true, false, false]);
  assert.equal(s.finish, null);
  assert.equal(s.sent, REQUEST);
  assert.ok(fs.existsSync(path.join(s.dir, 'request-sent')));
});

test('a run that is not valid is in no pass count', () => {
  const r = { outcome: 'setup_problem', kit_checks: { pass: true }, too_slow: false };
  assert.equal(passed(r), false);
  assert.equal(passed({ ...r, outcome: 'done' }), true);
});

test('prompt check: the prompts the app has taken are its saved copies with the listed hash', () => {
  const home = tmp();
  assert.deepEqual(savedIndex(home).keys, []);
  const dir = path.join(home, 'flows', 'abc');
  const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const prompts = { 'architect/plan': { sha256: sha('plan') }, 'developer/fix': { sha256: sha('fix') }, 'tester/write': { sha256: sha('write') } };
  fs.mkdirSync(path.join(dir, 'prompts', 'architect'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'prompts', 'developer'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ payload: Buffer.from(JSON.stringify({ seq: 113, prompts })).toString('base64') }));
  fs.writeFileSync(path.join(dir, 'prompts', 'architect', 'plan.md'), 'plan');
  fs.writeFileSync(path.join(dir, 'prompts', 'developer', 'fix.md'), 'half');
  assert.deepEqual(savedIndex(home), { seq: 113, keys: Object.keys(prompts), taken: ['architect/plan'] });
});

test('prompt check: 0.1.71 names keys roles/..., lists refused prompts, leaves some roles out, and answers in pages', async () => {
  const stages = [{ role: 'architect', action: 'plan' }];
  const index = ['architect/plan', 'tester/write', 'orchestrator/ask'];
  const prompts = [{ key: 'roles/architect/plan' }, { key: 'roles/tester/write' }];
  assert.deepEqual(promptProblems({ stages, prompts }, index, index), []);
  assert.match(promptProblems({ stages, prompts }, index, index.slice(0, 2)).join(), /did not take 1 of the 3/, 'neither listed nor saved');
  assert.match(promptProblems({ stages, prompts: [{ ...prompts[0], fallback: 'refused' }, prompts[1]] }, index, index)[0], /1 of 1 steps have no prompt/);
  assert.equal(promptProblems({ stages, prompts, refused: ['architect/plan'] }, index, index).length, 2, 'refused: the step has no prompt, though it is listed and saved');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-pages-'));
  const dir = path.join(home, 'flows', 'abc', 'prompts');
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const file = (k) => (k.startsWith('orch') ? `${k}/${sha(k)}.md` : `${k}.md`); // the index may name a file by its hash
  for (const k of index) { fs.mkdirSync(path.dirname(path.join(dir, file(k))), { recursive: true }); fs.writeFileSync(path.join(dir, file(k)), k); }
  fs.writeFileSync(path.join(home, 'flows', 'abc', 'index.json'), JSON.stringify({ payload: Buffer.from(JSON.stringify({ seq: 2, prompts: Object.fromEntries(index.map((k) => [k, { sha256: sha(k), ...(k.startsWith('orch') ? { path: `prompts/${file(k)}` } : {}) }])) })).toString('base64') }));
  const page = (p, next_after, seq = 2) => ({ ok: true, result: { source: 'r2_store', seq, stages, prompts: [p], next_after } });
  const asked = [];
  // The store changes after the first page: the list starts again.
  const client = { tryCall: async (_m, { after }) => { asked.push(after ?? 'start'); return after ? page(prompts[1], null) : page(prompts[0], 'roles/architect/plan', asked.length === 1 ? 1 : 2); } };
  const r = await waitForPrompts({ client, home, everyMs: 1, stalledMs: 5 });
  assert.deepEqual([r.ok, r.prompts, r.listed], [true, 2, 3]);
  assert.deepEqual(asked, ['start', 'roles/architect/plan', 'start', 'roles/architect/plan']);
  const stuck = { tryCall: async () => page(prompts[0], 'roles/architect/plan') };
  assert.equal((await waitForPrompts({ client: stuck, home, everyMs: 1 })).ok, false, 'a list that never ends');
  fs.rmSync(home, { recursive: true, force: true });
});

test('prompt wait: goes on until every listed prompt is there, also when the list is too large to answer', async () => {
  const home = tmp();
  const dir = path.join(home, 'flows', 'abc', 'prompts', 'architect');
  const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, 'flows', 'abc', 'index.json'), JSON.stringify({ payload: Buffer.from(JSON.stringify({ seq: 1, prompts: { 'architect/plan': { sha256: sha('plan') }, 'architect/adr': { sha256: sha('adr') } } })).toString('base64') }));
  let n = 0;
  const client = { tryCall: async () => {
    n++;
    if (n === 1) return { ok: true, result: { source: 'r2_store', prompts: [], downloading: ['architect/plan'], stages: [{ role: 'architect', action: 'plan' }] } };
    if (n === 2) fs.writeFileSync(path.join(dir, 'plan.md'), 'plan');
    if (n === 4) fs.writeFileSync(path.join(dir, 'adr.md'), 'adr');
    return { ok: false, error: 'result exceeds the 1 MiB frame ceiling' };
  } };
  const r = await waitForPrompts({ client, home, everyMs: 1 });
  assert.deepEqual([r.ok, r.prompts, r.listed, n], [true, 2, 2, 4]);
  n = 10;
  fs.rmSync(path.join(dir, 'adr.md'));
  assert.equal((await waitForPrompts({ client, home, everyMs: 1, stalledMs: 5 })).ok, false);
});

test('machine load: start, mean, highest and end', () => {
  const r = loadRecord(4);
  loadSample(r, 10);
  loadSample(r, 7);
  assert.deepEqual([r.start, r.mean, r.max, r.end, r.samples], [4, 7, 10, 7, 3]);
});
