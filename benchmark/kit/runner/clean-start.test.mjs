// A run starts with an empty window state, sends exactly the task's request, and does not start on
// a build that cannot load its prompts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { appStorageDirs, clearAppStorage } from './lib/ui/app-storage.mjs';
import { createRequestGate, markRequestMismatch, sameRequest, submittedMismatch } from './lib/ui/request-gate.mjs';
import { promptProblems } from './lib/prompt-check.mjs';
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
      assert.ok(!JSON.stringify(stop).includes('SECRET'));
    }
  }
  assert.deepEqual((await at(LEFTOVER + REQUEST).before(...send)).difference.extra_before, LEFTOVER.length);
  assert.ok(await at(LEFTOVER).before('type', { text: REQUEST }), 'typing on top of leftover text');
  assert.equal(await at(LEFTOVER).before('key', { key: 'cmd+a' }), null, 'selecting to clear is allowed');
  await assert.rejects(createRequestGate({ request: REQUEST, readComposer: async () => { throw new Error('unreadable'); } }).before(...send), /unreadable/);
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
async function session(leftover, steps) {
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
    sock.write(`${JSON.stringify({ id, ok: true, result })}\n`);
  }));
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const dir = tmp();
  const cfg = { port: app.address().port, shots_dir: path.join(dir, 's'), trees_dir: path.join(dir, 't'), timeline_file: path.join(dir, 'tl'), defects_file: path.join(dir, 'd'), finish_file: path.join(dir, 'finish.json'), project_dir: dir, deadline_ms: Date.now() + 60000, screenshot_after_actions: false, request: REQUEST };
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
  assert.ok(s.replies.every((r) => r.isError));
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

test('person tools: only the status bar button with its count ends a wait early', async () => {
  const s = await session('', [['wait', { seconds: 2 }], ['wait', { seconds: 12 }, '   e353 button title="Waiting on you (1)" @1,1 9x9']]);
  assert.match(s.replies[0].content[0].text, /^Waited 2 s\.$/);
  assert.match(s.replies[1].content[0].text, /waiting on you/);
});

test('prompt check: an index the app cannot read is a problem; a full store is none', () => {
  const stages = [{ stage: 'plan', role: 'architect', action: 'plan-system-design' }];
  const all = ['architect/plan-system-design', 'developer/implement-fix'];
  assert.deepEqual(promptProblems({ stages, prompts: all.map((key) => ({ key })) }, all), []);
  assert.equal(promptProblems({ stages, prompts: [] }, all).length, 3);
  assert.match(promptProblems({ stages, prompts: [{ key: all[1] }] }, all)[0], /architect\/plan-system-design/);
  assert.deepEqual(promptProblems({ stages: [{ role: 'planner', action: 'x' }], wire_roles: [{ role: 'planner', wire_role: 'architect' }], prompts: [{ role: 'architect', action: 'x' }] }), []);
});
