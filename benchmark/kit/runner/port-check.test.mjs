import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildClaudeSandboxSettings } from './lib/isolation.mjs';
import { checkLocalPort, readPortCheck } from './lib/port-check.mjs';

test('plain Claude Code may open local ports, and nothing else about its sandbox is looser', () => {
  const { sandbox } = buildClaudeSandboxSettings({ kitDir: os.tmpdir(), env: {} });
  assert.deepEqual(sandbox.network, { allowLocalBinding: true });
  assert.equal(sandbox.enabled, true);
  assert.equal(sandbox.allowUnsandboxedCommands, false);
});

test('the check passes only when both ways of opening a port work', () => {
  assert.equal(readPortCheck('PORT-CHECK any:hi 127.0.0.1:hi\n').ok, true);
  assert.match(readPortCheck('PORT-CHECK any:EPERM 127.0.0.1:EPERM').reason, /EPERM/);
  assert.equal(readPortCheck('PORT-CHECK any:EPERM 127.0.0.1:hi').ok, false);
  assert.match(readPortCheck('').reason, /did not run/);
});

test('a CLI that cannot start is a failed check, not a crash', async () => {
  const r = await checkLocalPort({ cli: '/nonexistent/claude', settingsFile: '/nonexistent.json' });
  assert.equal(r.ok, false);
});

const cli = (() => { try { return process.platform === 'darwin' && execFileSync('which', ['claude'], { encoding: 'utf8' }).trim(); } catch { return null; } })();
test('real CLI: the old settings fail the check, the new ones pass', { skip: cli ? false : 'needs Claude Code on macOS' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'port-check-test-'));
  try {
    const now = buildClaudeSandboxSettings({ kitDir: dir, env: {} });
    const { network, ...rest } = now.sandbox;
    const file = (name, v) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(v)); return f; };
    const [before, after] = await Promise.all([
      checkLocalPort({ cli, settingsFile: file('old.json', { ...now, sandbox: rest }) }),
      checkLocalPort({ cli, settingsFile: file('new.json', now) }),
    ]);
    assert.match(before.reason, /EPERM/);
    assert.equal(after.ok, true, after.reason);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
