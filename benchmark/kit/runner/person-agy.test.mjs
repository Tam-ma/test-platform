import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agyPersonArgs, resolvePersonCfg, writeAgyMcpPlugin } from './lib/ui/person.mjs';
import { readProbe } from './lib/login-probe.mjs';

test('resolvePersonCfg: BENCH_PERSON_* overrides cli, model, account and clears claude env for agy', () => {
  const base = { cli: 'claude', model: 'claude-sonnet-5-5', account: 'claude', env: { CLAUDE_CONFIG_DIR: '/x' }, max_resumes: 2 };
  assert.deepEqual(resolvePersonCfg(base, {}), base);
  const agy = resolvePersonCfg(base, { BENCH_PERSON_CLI: 'agy', BENCH_PERSON_MODEL: 'gemini-4-neon-medium', BENCH_PERSON_ACCOUNT: 'antigravity' });
  assert.equal(agy.cli, 'agy');
  assert.equal(agy.model, 'gemini-4-neon-medium');
  assert.equal(agy.account, 'antigravity');
  assert.deepEqual(agy.env, {});
  assert.equal(agy.max_resumes, 2);
});

test('writeAgyMcpPlugin writes workspace-scoped plugin with only UI_PERSON_CONFIG (no secrets)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'person-agy-test-'));
  try {
    const pluginDir = writeAgyMcpPlugin({ personCwd: tmp, cfgFile: '/tmp/cfg.json', serverPath: '/tmp/person-mcp.mjs' });
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
    const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
    assert.equal(manifest.name, 'tamma-ui');
    assert.deepEqual(mcp.mcpServers['tamma-ui'].args, ['/tmp/person-mcp.mjs']);
    assert.deepEqual(mcp.mcpServers['tamma-ui'].env, { UI_PERSON_CONFIG: '/tmp/cfg.json' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agyPersonArgs uses --no-server, denies shell commands, and switches --new-project to --conversation on resume', () => {
  const first = agyPersonArgs({ model: 'gemini-4-neon-medium', input: 'hi' });
  assert.ok(first.includes('--no-server'));
  assert.ok(first.includes('--new-project'));
  assert.ok(!first.includes('--conversation'));
  assert.ok(first.includes('--dangerously-skip-permissions'));
  assert.equal(first.at(-2), '--print');
  assert.equal(first.at(-1), 'hi');

  const resumed = agyPersonArgs({ model: 'gemini-4-neon-medium', input: 'keep going', conversationId: 'conv-123' });
  assert.ok(!resumed.includes('--new-project'));
  assert.equal(resumed[resumed.indexOf('--conversation') + 1], 'conv-123');
});

test('readProbe recognizes agy JSON success and error responses', () => {
  const ok = readProbe('agy', { status: 0, stdout: JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: 'OK\n' }), stderr: '' });
  assert.equal(ok.ok, true);
  const err = readProbe('agy', { status: 0, stdout: JSON.stringify({ conversation_id: 'c1', status: 'ERROR', error: 'quota exceeded' }), stderr: '' });
  assert.equal(err.ok, false);
  assert.match(err.error, /quota exceeded/);
});
