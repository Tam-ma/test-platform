import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { agyReadSettings, commandFor, judgeRun, judgeRunAsync } from './lib/judges.mjs';
import { JUDGE_HEADINGS } from './lib/quality.mjs';

function makeTempRepo(root) {
  const repo = path.join(root, 'project');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'index.js'), 'export const x = 1;\n');
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'Test'],
    ['add', '.'],
    ['commit', '-m', 'init'],
  ]) {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  return { repo, sha };
}

function makeFakeAgy(root) {
  const argsFile = path.join(root, 'agy-args.json');
  const bin = path.join(root, 'fake-agy');
  const verdict = {
    task_done: false,
    reasons: 'No changes on main.',
    tests_pass: true,
    tests_evidence: 'npm test ok',
    quality: 1,
    scores: Object.fromEntries(JUDGE_HEADINGS.map((h) => [h, { score: 1, reason: 'unchanged' }])),
  };
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }));
process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(${JSON.stringify(verdict)}) }));
`,
    { mode: 0o755 },
  );
  return { bin, argsFile };
}

test('agyReadSettings scopes read_file permission to the given directory only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judges-perm-'));
  try {
    const copy = path.join(dir, 'judge-neon', 'repo');
    fs.mkdirSync(copy, { recursive: true });
    const realCopy = fs.realpathSync(copy);
    const parsed = JSON.parse(agyReadSettings(copy));
    assert.ok(Array.isArray(parsed.permissions?.allow));
    assert.ok(parsed.permissions.allow.includes(`read_file(${realCopy})`));
    for (const rule of parsed.permissions.allow) {
      assert.match(rule, /^read_file\(.+\)$/);
      assert.doesNotMatch(rule, /read_file\(\*\)/);
      assert.ok(!rule.includes(path.dirname(realCopy) + ')'), 'must not grant parent dir');
    }
    assert.throws(() => agyReadSettings(path.parse(copy).root), /filesystem root/);
    assert.equal(agyReadSettings(null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commandFor passes scoped --settings to agy without skipping permissions and leaves claude unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judges-cmd-'));
  try {
    const copy = path.join(dir, 'repo');
    fs.mkdirSync(copy, { recursive: true });
    const realCopy = fs.realpathSync(copy);

    const agySpec = commandFor({ name: 'neon', cli: 'agy', model: 'gemini-4-neon-high' }, 'judge prompt', { cwd: copy });
    assert.ok(!agySpec.args.includes('--dangerously-skip-permissions'));
    const idx = agySpec.args.indexOf('--settings');
    assert.ok(idx >= 0, 'agy must receive --settings');
    const settings = JSON.parse(agySpec.args[idx + 1]);
    assert.ok(settings.permissions.allow.includes(`read_file(${realCopy})`));

    const claudeSpec = commandFor({ name: 'fable', cli: 'claude', model: 'claude-fable-5-2' }, 'judge prompt', { cwd: copy });
    assert.equal(claudeSpec.args.indexOf('--settings'), -1);
    assert.ok(claudeSpec.args.includes('--allowedTools'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('judgeRun and judgeRunAsync pass read_file permission for the judge copy only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judges-run-'));
  try {
    const { repo, sha } = makeTempRepo(root);
    const { bin, argsFile } = makeFakeAgy(root);
    const task = { request: 'Test task' };
    const judges = [{ name: 'neon', cli: 'agy', model: 'gemini-4-neon-high', bin }];

    const checkArgs = (workDir) => {
      const seen = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
      const idx = seen.argv.indexOf('--settings');
      assert.ok(idx >= 0, 'missing --settings');
      const settings = JSON.parse(seen.argv[idx + 1]);
      const realCwd = fs.realpathSync(seen.cwd);
      assert.ok(realCwd.startsWith(fs.realpathSync(workDir) + path.sep), 'judge cwd must be inside workDir');
      assert.notEqual(realCwd, fs.realpathSync(repo), 'judge must run in its own copy, not projectDir');
      assert.ok(settings.permissions.allow.includes(`read_file(${realCwd})`));
      for (const rule of settings.permissions.allow) {
        assert.ok(!rule.includes(fs.realpathSync(repo)), 'must not grant read_file on original projectDir');
        assert.notEqual(rule, `read_file(${fs.realpathSync(workDir)})`, 'must not grant read_file on whole workDir');
      }
    };

    const syncWork = path.join(root, 'work-sync');
    const syncOut = judgeRun({
      task,
      projectDir: repo,
      baseline: { sha },
      judges,
      workDir: syncWork,
      enabled: true,
      orchestratorSaidDone: false,
      kit: { tests_pass: true, checks_pass: false },
    });
    assert.equal(syncOut.judges.neon.status, 'judged');
    assert.equal(syncOut.judges.neon.task_done, false);
    checkArgs(syncWork);

    const asyncWork = path.join(root, 'work-async');
    const asyncOut = await judgeRunAsync({
      task,
      projectDir: repo,
      baseline: { sha },
      judges,
      workDir: asyncWork,
      enabled: true,
      orchestratorSaidDone: false,
      kit: { tests_pass: true, checks_pass: false },
    });
    assert.equal(asyncOut.judges.neon.status, 'judged');
    assert.equal(asyncOut.judges.neon.quality, 1);
    checkArgs(asyncWork);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
