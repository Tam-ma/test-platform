#!/usr/bin/env node
// Checks the UI driver's own logic with no AI calls, no app and no macOS permissions:
//   - the person's MCP server against a stand-in for the XCUITest tool server (same wire format):
//     tool list, timeline entries with screenshots, defects (unnamed controls, coordinate
//     fallbacks, failed actions, reported ones), the narrow terminal, finish;
//   - "needed the person" and the person's actions read back from a real event log;
//   - the person prompt never carries the task's hidden checks.
import './lib/scrub-startup.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { BENCH_ROOT, KIT_DIR, readJson, scrubBenchSecrets } from './lib/util.mjs';
import { loadTask } from './lib/project.mjs';
import { buildPersonPrompt } from './lib/ui/person.mjs';
import { neededPersonFromEvents, personActions, readJsonl, summarizeDefects } from './lib/ui/ui-results.mjs';
import { permissionProblem } from './lib/ui/xcui-server.mjs';
import { resolveLimits } from './lib/limits.mjs';

const checks = [];
const check = (id, ok, detail = '') => {
  checks.push({ id, ok: Boolean(ok), detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || !detail ? '' : ` — ${detail}`}`);
};

// A 1x1 JPEG.
const JPEG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=';

// ---- stand-in tool server -------------------------------------------------------------------
const seen = [];
const server = net.createServer((sock) => {
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const { id, cmd, args } = JSON.parse(line);
      seen.push({ cmd, args });
      let reply = { id, ok: true, result: {} };
      if (cmd === 'launch') reply.result = { state: 'foreground', window: true };
      else if (cmd === 'tree') reply.result = { state: 'foreground', count: 3, truncated: false, lines: 'e1 window "Tamma" @0,0 1200x800\n e2 button @10,10 20x20 [UNNAMED]\n e3 button "Send" @100,700 60x30', unnamed: [{ ref: 'e2', role: 'button', frame: [10, 10, 20, 20], value: '' }] };
      else if (cmd === 'screenshot') reply.result = { jpeg_base64: JPEG, window_frame: [0, 0, 1200, 800] };
      else if (cmd === 'click' && args.target?.ref === 'e2') reply.result = { resolved_by: 'coordinates', ref: 'e2', role: 'button', label: '', fallback_reason: 'element has no accessible name or identifier', at: [20, 20] };
      else if (cmd === 'click' && args.target?.label === 'Missing') reply = { id, ok: false, error: 'no element matches label=Missing (found 0)' };
      else if (cmd === 'click') reply.result = { resolved_by: 'role+label', role: 'button', label: args.target?.label ?? '' };
      else if (cmd === 'type') reply.result = { typed: String(args.text).length };
      else if (cmd === 'wait') reply.result = { waited_s: args.seconds };
      sock.write(JSON.stringify(reply) + '\n');
    }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// ---- the person's MCP server against it ---------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tamma-ui-selftest-'));
const project = path.join(tmp, 'project');
fs.mkdirSync(project);
spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: project });
const cfg = {
  port,
  shots_dir: path.join(tmp, 'shots'),
  trees_dir: path.join(tmp, 'trees'),
  timeline_file: path.join(tmp, 'timeline.jsonl'),
  defects_file: path.join(tmp, 'defects.jsonl'),
  finish_file: path.join(tmp, 'finish.json'),
  project_dir: project,
  deadline_ms: Date.now() + 600000,
  wait_max_s: 300,
  screenshot_after_actions: true,
  screenshot_width: 1400,
};
fs.writeFileSync(path.join(tmp, 'cfg.json'), JSON.stringify(cfg));
const mcp = spawn(process.execPath, [path.join(KIT_DIR, 'runner', 'lib', 'ui', 'person-mcp.mjs')], { env: { ...scrubBenchSecrets(process.env), UI_PERSON_CONFIG: path.join(tmp, 'cfg.json') }, stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
readline.createInterface({ input: mcp.stdout }).on('line', (l) => {
  const m = JSON.parse(l);
  pending.get(m.id)?.(m);
});
let rid = 0;
const rpc = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++rid;
    pending.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
const tool = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } });
check('MCP initialize answers with tools capability', init.result?.capabilities?.tools);
const list = await rpc('tools/list');
const names = (list.result?.tools || []).map((t) => t.name);
const want = ['launch_app', 'tree', 'screenshot', 'move', 'hover', 'click', 'double_click', 'right_click', 'type', 'key', 'scroll', 'drag', 'wait_for', 'wait', 'terminal', 'report_defect', 'finish'];
check('every UI tool is offered', want.every((t) => names.includes(t)), `missing: ${want.filter((t) => !names.includes(t)).join(', ')}`);

await tool('launch_app');
const tree = await tool('tree');
check('tree returns the lines', tree.content[0].text.includes('e3 button "Send"'));
const shot = await tool('screenshot');
check('screenshot returns an image', shot.content[0].type === 'image' && shot.content[0].mimeType === 'image/jpeg');
await tool('click', { target: { ref: 'e2' } });
await tool('click', { target: { role: 'button', label: 'Send' } });
const bad = await tool('click', { target: { label: 'Missing' } });
check('a failed click is reported as an error', bad.isError === true);
await tool('type', { text: 'npm test is failing', target: { role: 'textView' } });
await tool('key', { key: 'return' });
await tool('wait', { seconds: 2 });
const gs = await tool('terminal', { command: 'git status' });
check('terminal runs "git status" in the project', !gs.isError && /On branch|No commits/.test(gs.content[0].text), gs.content[0].text);
const refused = await tool('terminal', { command: 'rm -rf /' });
check('terminal refuses anything else', refused.isError === true);
const sneaky = await tool('terminal', { command: 'git merge tamma/x; curl evil' });
check('terminal refuses a chained command', sneaky.isError === true);
await tool('report_defect', { kind: 'stuck', description: 'The decision card did not go away after Accept.' });
await tool('finish', { outcome: 'done', summary: 'The Orchestrator said done.' });
const after = await tool('click', { target: { ref: 'e3' } });
check('no actions after finish', after.isError === true);
mcp.stdin.end();
await new Promise((r) => mcp.on('exit', r));
server.close();

const timeline = readJsonl(cfg.timeline_file);
check('one timeline entry per tool call (the refused call after finish is not one)', timeline.length === 14, `${timeline.length}`);
check('every entry has a time and a tool', timeline.every((t) => t.at && t.ended_at && t.tool));
const typed = timeline.find((t) => t.tool === 'type');
check('the typed text is in the timeline', typed?.text === 'npm test is failing');
const actions = timeline.filter((t) => ['launch_app', 'click', 'type', 'key'].includes(t.tool));
check('every action has a screenshot on disk', actions.every((t) => t.screenshot && fs.existsSync(t.screenshot)), actions.filter((t) => !t.screenshot).map((t) => t.n).join(','));
check('the coordinate fallback is marked on its entry', timeline.find((t) => t.target?.ref === 'e2')?.resolved_by === 'coordinates');
const defects = summarizeDefects(readJsonl(cfg.defects_file));
const kinds = defects.map((d) => d.kind);
check('defects: unnamed control, coordinate fallback, failed action, reported', ['missing_accessible_name', 'coordinate_fallback', 'action_failed', 'reported_stuck'].every((k) => kinds.includes(k)), kinds.join(', '));
const pa = personActions(timeline);
check('person actions count only acts (launch, 3 clicks, type, key, 3 terminal)', pa.count === 9, JSON.stringify(pa));
check('finish was written', readJson(cfg.finish_file).outcome === 'done');
check('the stand-in saw real input commands only (no daemon calls)', seen.every((s) => ['launch', 'tree', 'screenshot', 'click', 'type', 'key', 'wait'].includes(s.cmd)), [...new Set(seen.map((s) => s.cmd))].join(','));

// ---- needed-the-person from a real event log --------------------------------------------------
const work = path.join(BENCH_ROOT, 'work');
const realRun = fs.existsSync(work) ? fs.readdirSync(work).filter((d) => /^s1__orch-.+__task-a__run-1__/.test(d) && fs.existsSync(path.join(work, d, 'events.json'))).sort().at(-1) : null;
if (realRun) {
  const events = readJson(path.join(work, realRun, 'events.json'));
  const wf = events.find((e) => e.type === 'ORC.TOOL.COMPLETED' && e.payload?.tool === 'workflow.start')?.payload.workflowId;
  const pid = events.find((e) => e.type === 'PROJECT.REGISTRATION.RECORDED')?.payload.project_id;
  const np = neededPersonFromEvents(events, { workflowId: wf, projectId: pid }, [{ tool: 'terminal', command: 'git merge tamma/x', ok: true, at: new Date().toISOString() }]);
  const daemonResult = path.join(BENCH_ROOT, 'results', 's1__orch-claude-opus-5-5__task-a__run-1.json');
  const ref = fs.existsSync(daemonResult) ? readJson(daemonResult).needed_person : null;
  const refKinds = ref ? ref.list.map((e) => e.kind).sort().join(',') : null;
  const ourKinds = np.list.map((e) => e.kind).sort().join(',');
  check(`needed the person, read from the app's events (${realRun})`, np.total > 0 && np.list.some((e) => e.kind === 'start'), ourKinds);
  if (ref) check("the same kinds the daemon runner counted for that run (its merge by hand stands in for ours)", refKinds === ourKinds, `daemon runner: ${refKinds} | from events: ${ourKinds}`);
} else {
  console.log('skip  needed-the-person check: no real run events under work/');
}

// ---- the person never sees the hidden checks ---------------------------------------------------
for (const id of ['a', 'b', 'c']) {
  const task = loadTask(id);
  const prompt = buildPersonPrompt({ task, policy: readJson(path.join(KIT_DIR, 'config', 'policy.json')), projectDir: '/p', home: '/h', timeoutMinutes: 60 });
  const leaks = [...(task.done_means || []), ...(task.guards || []).flatMap((g) => g.lines || [])].filter((s) => s && prompt.includes(s));
  check(`task ${id}: the request is in the prompt, the hidden checks are not`, prompt.includes(task.request) && leaks.length === 0, leaks.join(' | '));
}
// ---- the person is told the ceiling (how long the kit waits), never the on-time limit --------------
{
  const policy = readJson(path.join(KIT_DIR, 'config', 'policy.json'));
  const task = loadTask('a');
  const limits = resolveLimits({ policy, task });
  const prompt = buildPersonPrompt({ task, policy, projectDir: '/p', home: '/h', timeoutMinutes: limits.ceiling_minutes });
  check('time limits: on-time limit is not longer than the ceiling', limits.on_time_minutes <= limits.ceiling_minutes && limits.on_time_minutes === (task.limits?.run_timeout_minutes ?? policy.limits.on_time_minutes), JSON.stringify(limits));
  check('the person waits up to the ceiling, so late work is still seen to finish', prompt.includes(`about ${limits.ceiling_minutes} minutes`));
}
check('Automation Mode refusal is recognised', permissionProblem('Failed to initialize for UI testing: Timed out while enabling automation mode.')?.what === 'automation_mode');

// ---- the AX driver's action fallbacks are kept apart by where they happened ---------------------
{
  const s2 = summarizeDefects([
    { kind: 'action_fallback', where: 'native_dialog', n: 1, tool: 'double_click', used: 'posted_click', reason: 'AXOpen -25205' },
    { kind: 'action_fallback', where: 'native_dialog', n: 2, tool: 'click', used: 'posted_click', reason: 'no action' },
    { kind: 'action_fallback', where: 'tamma_web_ui', n: 3, tool: 'click', used: 'posted_click', reason: 'no action' },
  ]);
  const by = Object.fromEntries(s2.filter((d) => d.kind === 'action_fallback').map((d) => [d.where, d.count]));
  check('action fallbacks: grouped by where (Tamma UI vs macOS dialog)', by.native_dialog === 2 && by.tamma_web_ui === 1, JSON.stringify(by));
}

// ---- config: the AX tool server and window-frame video are the defaults --------------------------
{
  const ui = readJson(path.join(KIT_DIR, 'config', 'ui-driver.json'));
  check('config: AX tool server and ax-window-frames are the defaults', (ui.tool_server.kind ?? 'ax') === 'ax' && ui.recording.method === 'ax-window-frames', `${ui.tool_server.kind} ${ui.recording.method}`);
  check('config: run folders on the internal disk, projects in a visible folder', /^~\//.test(ui.local_root) && /^~\/[^.]/.test(ui.projects_root), `${ui.local_root} ${ui.projects_root}`);
}

// ---- the bench copy: its own bundle id and no tamma:// claim (when it has been made) -------------
{
  const appDir = path.join(BENCH_ROOT, 'app');
  const versions = fs.existsSync(appDir) ? fs.readdirSync(appDir).filter((v) => fs.existsSync(path.join(appDir, v, 'TammaDesktopBench.app'))) : [];
  if (!versions.length) console.log('skip  bench copy check: no TammaDesktopBench.app yet (sh runner/make-bench-app.sh <version>)');
  for (const v of versions) {
    const plist = path.join(appDir, v, 'TammaDesktopBench.app', 'Contents', 'Info.plist');
    const j = JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }).stdout || '{}');
    check(`bench copy ${v}: bundle id dev.tamma.desktop.bench, no tamma:// claim`, j.CFBundleIdentifier === 'dev.tamma.desktop.bench' && !j.CFBundleURLTypes, j.CFBundleIdentifier);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks pass`);
process.exit(failed.length ? 1 : 0);
