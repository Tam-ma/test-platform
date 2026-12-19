// Window placement for UI runs.
//
// Tamma Desktop opens its window on whichever display has keyboard focus, and it keeps no window
// position of its own (no state file, no launch setting). On a second display WebKit reports
// element frames that do not match the window, so clicks could land outside it. After every
// launch the runner therefore moves only the Tamma window (found by the launched copy's process
// id) onto the main display with the Accessibility position attribute (`place-window`; no mouse or
// key events), then checks:
//   - the window is inside the main display;
//   - the window's web view is inside the window (its element frames are usable).
// Anything else is a setup problem; the run never clicks outside the window.
import fs from 'node:fs';
import path from 'node:path';
import { KIT_DIR, run } from '../util.mjs';

export const PLACER_SRC = path.join(KIT_DIR, 'ui-driver', 'tools', 'place-window.swift');

/** Build the placer next to the tool server's build when missing or older than its source. */
export function ensurePlacer(derivedData) {
  const bin = path.join(derivedData, 'tools', 'place-window');
  if (fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(PLACER_SRC).mtimeMs) return bin;
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const r = run('swiftc', ['-O', '-o', bin, PLACER_SRC], { timeoutMs: 300000 });
  if (!r.ok) throw new Error(`building place-window failed: ${r.out.slice(-600)}`);
  return bin;
}

/** The app that macOS holds responsible for this process (the outermost .app of the parents). */
export function responsibleApp() {
  let pid = process.pid;
  let found = null;
  for (let i = 0; i < 40 && pid > 1; i++) {
    const r = run('/bin/ps', ['-o', 'ppid=,comm=', '-p', String(pid)]);
    if (!r.ok) break;
    const m = /^\s*(\d+)\s+(.*)$/.exec(r.stdout.trim());
    if (!m) break;
    const app = /\/([^/]+)\.app\/Contents\/MacOS\//.exec(m[2]);
    if (app) found = app[1];
    pid = Number(m[1]);
  }
  return found;
}

/** Can the runner move the Tamma window? Asks without a prompt. */
export function placementAllowed(placer) {
  const r = run(placer, ['--trusted']);
  let j = null;
  try {
    j = JSON.parse(r.stdout.trim().split('\n').pop());
  } catch {
    // no JSON
  }
  const app = responsibleApp();
  return {
    ok: Boolean(j?.trusted),
    app,
    message: j?.trusted
      ? null
      : `the runner cannot move the Tamma window onto the main display. Allow Accessibility for "${app ?? 'the app that runs the runner'}" in System Settings > Privacy & Security > Accessibility (then quit and reopen that app). Tamma Desktop opens on the display with keyboard focus and keeps no window position, and on a second display its element frames do not match the window.`,
  };
}

/** Process id of the benchmark's own Tamma Desktop copy (by its executable path). */
export function appPid(appPath) {
  const exe = path.join(appPath, 'Contents', 'MacOS', 'tamma-desktop');
  // Anchored: tammad's command line also names this path (--consent-executable).
  const r = run('/usr/bin/pgrep', ['-f', `^${exe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`]);
  const pids = r.stdout.trim().split('\n').filter(Boolean).map(Number);
  return pids.length === 1 ? pids[0] : pids.length ? { many: pids } : null;
}

const inside = (inner, outer, slack = 2) => inner[0] >= outer[0] - slack && inner[1] >= outer[1] - slack && inner[0] + inner[2] <= outer[0] + outer[2] + slack && inner[1] + inner[3] <= outer[1] + outer[3] + slack;

/**
 * Move the launched window onto the main display and check it through the tool server.
 * `call(cmd, args)` sends one tool-server command and returns its reply.
 */
export async function placeAndCheck({ placer, appPath, call }) {
  const out = { ok: false, problem: null };
  // The AX tool server knows the pid it launched; otherwise find the copy by its path.
  const st = await call('status', {});
  const pid = st.ok && st.result?.pid ? st.result.pid : appPid(appPath);
  if (!pid || typeof pid !== 'number') {
    out.problem = pid?.many ? `more than one copy of the benchmark app is running (pids ${pid.many.join(', ')})` : 'the launched Tamma Desktop was not found by its path';
    return out;
  }
  const r = run(placer, [String(pid)]);
  try {
    out.placed = JSON.parse(r.stdout.trim().split('\n').pop());
  } catch {
    out.placed = { ok: false, error: (r.out || r.error || '').trim().slice(0, 300) };
  }
  if (!out.placed.ok) {
    out.problem = `could not move the Tamma window onto the main display: ${out.placed.error}${out.placed.error === 'not_trusted' ? ` (allow Accessibility for "${responsibleApp() ?? 'the runner app'}")` : ''}`;
    return out;
  }
  // WebKit updates its element frames a moment after the move: read the tree until they match.
  for (let attempt = 1; attempt <= 10; attempt++) {
    await call('wait', { seconds: 1 });
    const tree = await call('tree', { max_nodes: 120 });
    if (!tree.ok) {
      out.problem = `could not read the window after placing it: ${tree.error}`;
      continue;
    }
    const nodes = tree.result.nodes || [];
    const win = nodes.find((n) => n.role === 'window');
    const web = nodes.find((n) => n.role === 'webView');
    out.window_frame = win?.frame ?? null;
    out.web_view_frame = web?.frame ?? null;
    out.main_display = out.placed.main_display;
    out.attempts = attempt;
    if (!win || !inside(win.frame, out.placed.main_display)) out.problem = `the Tamma window (${win?.frame?.join(',') ?? 'none'}) is not inside the main display (${out.placed.main_display.join(',')})`;
    else if (!web || !inside(web.frame, win.frame)) out.problem = `the window's web view (${web?.frame?.join(',') ?? 'none'}) is not inside the window (${win.frame.join(',')}); its element frames are not usable`;
    else out.problem = null;
    if (!out.problem) break;
  }
  out.ok = !out.problem;
  return out;
}
