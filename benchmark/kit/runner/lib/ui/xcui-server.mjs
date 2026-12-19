// Builds and starts the XCUITest tool server (kit/ui-driver) with `xcodebuild`.
//
// The server is one long-running UI test. Its settings reach the test runner as TEST_RUNNER_*
// variables (xcodebuild strips the prefix). It prints "UIDRIVER READY port=<n>" once it listens.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { KIT_DIR, run, scrubBenchSecrets, sleep } from '../util.mjs';

export const DRIVER_DIR = path.join(KIT_DIR, 'ui-driver');

/** Newest modification time of the tool server's sources. */
function sourcesMtime() {
  let newest = 0;
  for (const f of ['project.yml', 'UITests/ToolServer.swift', 'Host/main.swift', 'UITests/UIDriverTests.entitlements']) {
    const p = path.join(DRIVER_DIR, f);
    if (fs.existsSync(p)) newest = Math.max(newest, fs.statSync(p).mtimeMs);
  }
  return newest;
}

/** The .xctestrun file of the last build, or null. */
export function findXctestrun(derivedData) {
  const dir = path.join(derivedData, 'Build', 'Products');
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find((x) => x.startsWith('UIDriver') && x.endsWith('.xctestrun'));
  return f ? path.join(dir, f) : null;
}

/** Build the UI-test bundle when it is missing or older than its sources. */
export function ensureBuilt({ derivedData, log = () => {} }) {
  const existing = findXctestrun(derivedData);
  if (existing && fs.statSync(existing).mtimeMs >= sourcesMtime()) return { xctestrun: existing, built: false };
  const proj = path.join(DRIVER_DIR, 'UIDriver.xcodeproj', 'project.pbxproj');
  if (!fs.existsSync(proj) || fs.statSync(proj).mtimeMs < fs.statSync(path.join(DRIVER_DIR, 'project.yml')).mtimeMs) {
    const gen = run('xcodegen', ['generate', '--spec', path.join(DRIVER_DIR, 'project.yml')], { cwd: DRIVER_DIR });
    if (!gen.ok) throw new Error(`xcodegen failed: ${gen.out.slice(-800)}`);
  }
  log('  building the UI tool server (xcodebuild build-for-testing)...');
  const b = run('xcodebuild', ['build-for-testing', '-project', path.join(DRIVER_DIR, 'UIDriver.xcodeproj'), '-scheme', 'UIDriver', '-destination', 'platform=macOS', '-derivedDataPath', derivedData], { cwd: DRIVER_DIR, timeoutMs: 600000 });
  const xctestrun = findXctestrun(derivedData);
  if (!b.ok || !xctestrun) throw new Error(`building the UI tool server failed: ${b.out.split('\n').filter((l) => /error|FAILED/.test(l)).slice(0, 10).join('\n') || b.out.slice(-800)}`);
  fs.utimesSync(xctestrun, new Date(), new Date());
  return { xctestrun, built: true };
}

/**
 * A copy of the built .xctestrun for one run, next to the original (Xcode resolves __TESTROOT__
 * from the file's folder). It turns Xcode's own screen capture OFF: with the attachment
 * lifetimes at keepNever, testmanagerd never starts a screen recording session (Xcode's capture
 * is of the whole main display). The run's only recording is window frames from the tool server.
 */
export function prepareXctestrun(xctestrun, name) {
  const copy = path.join(path.dirname(xctestrun), `${name.replace(/[^A-Za-z0-9._-]/g, '_')}.xctestrun`);
  fs.copyFileSync(xctestrun, copy);
  const target = 'UIDriverTests';
  for (const [key, value] of [
    ['SystemAttachmentLifetime', 'keepNever'],
    ['UserAttachmentLifetime', 'keepNever'],
  ]) {
    const r = run('/usr/bin/plutil', ['-replace', `${target}.${key}`, '-string', value, copy]);
    if (!r.ok) throw new Error(`could not set ${key} in ${copy}: ${r.out.trim()}`);
  }
  return copy;
}

/**
 * Start the tool server. Resolves once it listens, or rejects with a `permission` field when
 * macOS refused UI automation (Automation Mode not enabled / not approved).
 */
export async function startToolServer({ xctestrun, port, appPath, launchEnv, logFile, readyTimeoutMs = 180000, resultBundlePath = null }) {
  const env = {
    ...scrubBenchSecrets(process.env),
    TEST_RUNNER_UIDRIVER_PORT: String(port),
    TEST_RUNNER_UIDRIVER_APP: appPath,
    TEST_RUNNER_UIDRIVER_LAUNCH_ENV: JSON.stringify(launchEnv),
  };
  const out = fs.openSync(logFile, 'a');
  const xcArgs = ['test-without-building', '-xctestrun', xctestrun, '-destination', 'platform=macOS', '-only-testing:UIDriverTests/ToolServer/testServe'];
  // The result bundle holds the test's log only (Xcode's screen capture is off).
  if (resultBundlePath) xcArgs.push('-resultBundlePath', resultBundlePath);
  const child = spawn('xcodebuild', xcArgs, { env, stdio: ['ignore', out, out] });
  let exited = null;
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });
  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    const text = fs.readFileSync(logFile, 'utf8');
    if (/UIDRIVER READY/.test(text)) return { child, isRunning: () => exited === null, logFile };
    const permission = permissionProblem(text);
    if (permission || exited) {
      if (!exited) child.kill('SIGTERM');
      const failed = /UIDRIVER FAILED (.*)/.exec(text)?.[1] ?? /UIDRIVER ISSUE (.*)/.exec(text)?.[1] ?? null;
      const err = new Error(permission ? permission.message : `the UI tool server exited before it was ready (${JSON.stringify(exited)}${failed ? `: ${failed}` : ''}); see ${logFile}`);
      err.permission = permission;
      throw err;
    }
    await sleep(1000);
  }
  child.kill('SIGTERM');
  throw new Error(`the UI tool server was not ready after ${Math.round(readyTimeoutMs / 1000)}s; see ${logFile}`);
}

/** What macOS refused, from the xcodebuild log, or null. */
export function permissionProblem(text) {
  if (/enabling automation mode|Automation Mode/i.test(text)) {
    return {
      what: 'automation_mode',
      message:
        'macOS did not turn on Automation Mode for the UI test runner ("Timed out while enabling automation mode"). ' +
        'XCUITest needs it to move the mouse and type. Either approve the password prompt that appears when the run starts, ' +
        'or run once in Terminal, as an admin: sudo automationmodetool enable-automationmode-without-authentication ' +
        '(check with: automationmodetool).',
    };
  }
  if (/not authorized for accessibility|kAXErrorAPIDisabled|accessibility permission/i.test(text)) {
    return { what: 'accessibility', message: 'macOS refused Accessibility access to the UI test runner. Allow it in System Settings > Privacy & Security > Accessibility.' };
  }
  return null;
}

export async function stopToolServer(server, client) {
  if (!server) return;
  if (client && !client.closed) {
    await client.call('quit', {}, { timeoutMs: 15000 });
    client.close();
  }
  const deadline = Date.now() + 60000;
  while (server.isRunning() && Date.now() < deadline) await sleep(250);
  if (server.isRunning()) server.child.kill('SIGTERM');
}
