// Builds and starts the AX tool server (kit/ui-driver/ax/AXToolServer.swift), the default UI
// driver. It speaks the same JSON-lines protocol and command names as the XCUITest server, but it
// uses the Accessibility API on the launched Tamma Desktop process only: no XCUITest, no macOS
// Automation Mode (no "automation is running" banner), no global mouse or key events. Window
// images come from ScreenCaptureKit for the Tamma window only.
//
// It needs Accessibility and Screen Recording for the app macOS holds responsible for the runner
// (for example "T3 Code (Beta)"). It prints "UIDRIVER READY port=<n> kind=ax" once it listens.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { KIT_DIR, run, scrubBenchSecrets, sleep } from '../util.mjs';

export const AX_SRC = path.join(KIT_DIR, 'ui-driver', 'ax', 'AXToolServer.swift');
export const AX_VIDEO_METHOD = 'ax-window-frames';
export const AX_FRAMES_ROOT = path.join(KIT_DIR, 'state', 'ax-frames');

/** Remove frame folders a crashed run left behind (older than 6 h; a run never lasts that long). */
function sweepFrameLeftovers(logFile) {
  fs.mkdirSync(AX_FRAMES_ROOT, { recursive: true });
  for (const d of fs.readdirSync(AX_FRAMES_ROOT)) {
    if (!d.startsWith('tamma-ax-frames-')) continue;
    const p = path.join(AX_FRAMES_ROOT, d);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs < 6 * 3600 * 1000) continue;
      fs.rmSync(p, { recursive: true, force: true });
      fs.appendFileSync(logFile, `removed leftover frame folder ${d}\n`);
    } catch { /* leave it */ }
  }
}

/** Build the AX tool server when missing or older than its source. */
export function ensureAxBuilt(derivedData) {
  const bin = path.join(derivedData, 'tools', 'ax-tool-server');
  if (fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(AX_SRC).mtimeMs) return { bin, built: false };
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const r = run('swiftc', ['-O', '-o', bin, AX_SRC], { timeoutMs: 600000 });
  if (!r.ok) throw new Error(`building the AX tool server failed: ${r.out.split('\n').filter((l) => /error:/.test(l)).slice(0, 10).join('\n') || r.out.slice(-800)}`);
  return { bin, built: true };
}

/** Start the AX tool server. Resolves once it listens; rejects with `permission` when macOS refused. */
export async function startAxToolServer({ bin, port, appPath, launchEnv, logFile, readyTimeoutMs = 60000 }) {
  const env = {
    ...scrubBenchSecrets(process.env),
    UIDRIVER_PORT: String(port),
    UIDRIVER_APP: appPath,
    UIDRIVER_LAUNCH_ENV: JSON.stringify(launchEnv),
    // Frames go inside the kit (not the system temp folder), where leftovers can be cleaned up.
    UIDRIVER_FRAMES_ROOT: AX_FRAMES_ROOT,
  };
  sweepFrameLeftovers(logFile);
  // A tool server left behind by an earlier run whose runner died (parent is launchd) keeps the
  // port and makes this start fail with EADDRINUSE. Only orphans of this same binary are stopped.
  const ps = run('ps', ['-axo', 'pid=,ppid=,command=']);
  for (const line of (ps.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && m[2] === '1' && m[3].trim() === bin) {
      try { process.kill(Number(m[1]), 'SIGTERM'); fs.appendFileSync(logFile, `stopped orphaned tool server pid ${m[1]}\n`); } catch {}
    }
  }
  await sleep(500);
  const out = fs.openSync(logFile, 'a');
  const child = spawn(bin, [], { env, stdio: ['ignore', out, out] });
  let exited = null;
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });
  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    const text = fs.readFileSync(logFile, 'utf8');
    if (/UIDRIVER READY/.test(text)) return { child, isRunning: () => exited === null, logFile, kind: 'ax' };
    if (exited) {
      const failed = /UIDRIVER FAILED (.*)/.exec(text)?.[1] ?? null;
      const err = new Error(`the AX tool server exited before it was ready (${JSON.stringify(exited)}${failed ? `: ${failed}` : ''}); see ${logFile}`);
      if (/not_trusted/.test(failed ?? '')) err.permission = { what: 'accessibility', message: 'macOS refused Accessibility to the AX tool server. Allow Accessibility for the app that runs the runner (System Settings > Privacy & Security > Accessibility).' };
      throw err;
    }
    await sleep(250);
  }
  child.kill('SIGTERM');
  throw new Error(`the AX tool server was not ready after ${Math.round(readyTimeoutMs / 1000)}s; see ${logFile}`);
}
