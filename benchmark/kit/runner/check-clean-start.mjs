#!/usr/bin/env node
// Plants leftover text in the bench app's message box on purpose, in the real app, and checks that
// a new run starts without it. No AI calls. Needs an unlocked screen and the UI driver's permissions.
//   BENCH_APP=<TammaDesktop.app> BENCH_CLI=<tamma> node runner/check-clean-start.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv, resolveApp } from './lib/app.mjs';
import { startDaemon, stopDaemon, DaemonClient } from './lib/daemon.mjs';
import { initUnattended } from './lib/setups.mjs';
import { ensureAxBuilt, startAxToolServer } from './lib/ui/ax-server.mjs';
import { clearAppStorage } from './lib/ui/app-storage.mjs';
import { ensurePlacer, placeAndCheck } from './lib/ui/placement.mjs';
import { COMPOSER_ID, createRequestGate } from './lib/ui/request-gate.mjs';
import { ToolClient } from './lib/ui/tool-client.mjs';
import { stopToolServer } from './lib/ui/xcui-server.mjs';
import { KIT_DIR, readJson, sleep } from './lib/util.mjs';

const ui = readJson(path.join(KIT_DIR, 'config', 'ui-driver.json'));
const app = resolveApp();
const bench = path.join(path.dirname(app.path), 'TammaDesktopBench.app');
// In the home folder and short, like a run's folders: the app opens the project from there.
const base = fs.mkdtempSync(path.join(os.homedir(), '.tamma-bench', 'cc-'));
const derived = path.join(base, 'build');
const project = path.join(base, 'project');
const LEFT = 'Leftover text from another run: this one or all?';
const REQUEST = '# A request\n\nWith two paragraphs.\n- And a list.\n- Of two items.';
let failed = 0;
const check = (what, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !detail ? '' : `: ${detail}`}`);
  if (!ok) failed++;
};
const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} ${args[0]} failed: ${(r.stderr || r.stdout || '').slice(0, 300)}`);
  return r.stdout;
};

let server = null;
let tools = null;
const call = async (cmd, args = {}) => {
  const r = await tools.call(cmd, args, { timeoutMs: 90000 });
  if (!r.ok) throw new Error(`${cmd}: ${r.error}`);
  return r.result;
};
const target = { id: COMPOSER_ID };
const box = async () => {
  const r = await call('value', { target });
  if (!r.found) throw new Error('the message box is not on the screen');
  return r.value;
};
const quit = () => call('terminate', { quit_button: ui.quit_button ?? 'Quit Tamma', confirm: ui.quit_confirm ?? ['Quit'], wait: 30 });
const open = async (placer) => {
  await call('launch', { timeout: 60 });
  const placed = await placeAndCheck({ placer, appPath: bench, call: (c, a) => tools.call(c, a, { timeoutMs: 60000 }) });
  if (!placed.ok) throw new Error(`window placement: ${placed.problem}`);
  // A data folder that has not been set up opens on the welcome steps or the tutorial.
  const skip = { role: 'button', label_contains: 'Back to chat' };
  if ((await call('wait_for', { target: skip, timeout: 4 })).found) await call('click', { target: skip });
  const w = await call('wait_for', { target, timeout: 10 });
  if (!w.found) throw new Error(`no message box; the window shows:\n${(await call('tree', { max_nodes: 200 })).lines}`);
};
try {
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'README.md'), '# Clean start check\n');
  for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Bench', '-c', 'user.email=bench@example.invalid', 'commit', '-q', '-m', 'start']]) sh('git', a, { cwd: project });
  const home = path.join(base, 'h');
  const env = cleanEnv(home);
  const init = initUnattended({ cli: app.cli, home, env, seatKind: null });
  if (!init.ok) throw new Error(`data folder: ${init.problem}`);
  const own = await startDaemon({ tammadBin: app.tammad, home, logFile: path.join(base, 'd.log'), env, allowExisting: true, sandbox: false });
  const client = await DaemonClient.connect(home);
  try {
    sh(app.cli, ['project', 'add', project, '--json', '--no-bootstrap'], { env });
  } finally {
    await stopDaemon(own, client);
  }
  const built = ensureAxBuilt(derived);
  const placer = ensurePlacer(derived);
  server = await startAxToolServer({ bin: built.bin, port: ui.tool_server.port, appPath: bench, launchEnv: env, logFile: path.join(base, 'ax.log') });
  tools = await ToolClient.connect(ui.tool_server.port);

  await clearAppStorage({ keepIn: path.join(base, 'kept-0') });
  await open(placer);
  check('a cleared app starts with an empty message box', (await box()) === '', `${(await box()).length} characters`);
  const lost = await tools.call('type', { text: LEFT }, { timeoutMs: 30000 });
  check('typing with no field in focus is an error, not a success', !lost.ok && (await box()) === '');
  await call('type', { text: LEFT, target });
  check('typed text is read back whole', (await box()) === LEFT);
  await call('key', { key: 'cmd+a' });
  await call('key', { key: 'delete' });
  check('Cmd+A and Delete empty the box', (await box()) === '', `${(await box()).length} characters left`);
  await call('type', { text: LEFT, target });
  await sleep(1500);
  await quit();

  await open(placer);
  check('without clearing, the leftover text is there again (the fault is reproduced)', (await box()) === LEFT);
  const gate = createRequestGate({ request: REQUEST, readComposer: box });
  check('typing the request on top of it is refused', Boolean(await gate.before('type', { text: REQUEST })));
  await call('type', { text: REQUEST, target });
  check('sending it is refused', Boolean(await gate.before('key', { key: 'cmd+return' })));
  await sleep(1500);
  await quit();

  const cleared = await clearAppStorage({ keepIn: path.join(base, 'kept-1') });
  check('the saved window state is put aside', cleared.cleared.includes('WebKit'));
  await open(placer);
  check('after clearing, the box is empty', (await box()) === '');
  // By its place on the screen, then typing into whatever has the focus.
  const [f] = (await call('find', target)).matches;
  await call('click', { target: { x: f.frame[0] + 30, y: f.frame[1] + 10 } });
  await call('type', { text: REQUEST });
  check('the request alone may be sent', (await gate.before('key', { key: 'cmd+return' })) === null && (await box()) === REQUEST, JSON.stringify(await box()));
  await quit();
  await clearAppStorage({ keepIn: path.join(base, 'kept-2') });
} catch (e) {
  check('the check ran to its end', false, String(e.message || e).slice(0, 6000));
} finally {
  if (tools && server?.isRunning()) await quit().catch(() => {});
  if (server) await stopToolServer(server, tools).catch(() => {});
  fs.rmSync(base, { recursive: true, force: true });
}
console.log(failed ? `${failed} FAILED` : 'clean start: all ok');
process.exit(failed ? 1 : 0);
