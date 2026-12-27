import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { agyReadSettings, buildJudgePrompt, commandFor, judgeRun, judgeRunAsync, RUBRIC_VERSION } from './lib/judges.mjs';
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
    const expectedAllow = [...new Set([fs.realpathSync(copy), path.resolve(copy)])].map((p) => `read_file(${p})`);
    const parsed = JSON.parse(agyReadSettings(copy));
    assert.deepEqual(parsed, { permissions: { allow: expectedAllow } });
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
    const expectedAllow = [...new Set([fs.realpathSync(copy), path.resolve(copy)])].map((p) => `read_file(${p})`);

    const agySpec = commandFor({ name: 'neon', cli: 'agy', model: 'gemini-4-neon-high' }, 'judge prompt', { cwd: copy });
    assert.ok(!agySpec.args.includes('--dangerously-skip-permissions'));
    const idx = agySpec.args.indexOf('--settings');
    assert.ok(idx >= 0, 'agy must receive --settings');
    const settings = JSON.parse(agySpec.args[idx + 1]);
    assert.deepEqual(settings.permissions.allow, expectedAllow);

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
      const judgeDir = fs.readdirSync(workDir).find((d) => d.startsWith('judge-neon-'));
      assert.ok(judgeDir, 'expected judge-neon-* copy in workDir');
      const logicalCopy = path.resolve(path.join(workDir, judgeDir, 'repo'));
      const realCopy = fs.realpathSync(logicalCopy);
      assert.equal(fs.realpathSync(seen.cwd), realCopy, 'judge must run in its own cloned copy');
      assert.notEqual(realCopy, fs.realpathSync(repo), 'judge must run in its own copy, not projectDir');
      const expectedAllow = [...new Set([realCopy, logicalCopy])].map((p) => `read_file(${p})`);
      assert.deepEqual(settings.permissions.allow, expectedAllow);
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
    assert.equal(asyncOut.rubric_version, 'rubric-v2');
    assert.equal(asyncOut.judges.neon.rubric_version, 'rubric-v2');
    assert.equal(asyncOut.judges.neon.attempts.length, 1);
    assert.equal(asyncOut.judges.neon.attempts[0].status, 'judged');
    assert.ok(asyncOut.judges.neon.raw_response.includes('No changes on main.'));
    checkArgs(asyncWork);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rubric-v2 buildJudgePrompt includes product_answers and clarification_answer and enforces blinding', () => {
  assert.equal(RUBRIC_VERSION, 'rubric-v2');
  const prompt = buildJudgePrompt({
    task: {
      request: 'Move bookings across rooms.',
      clarification_answer: 'Keep the same wall-clock time in Europe/Berlin.',
      product_answers: {
        topics: [{ id: 'timezone', answer: 'Recurring edits apply to this and following occurrences.' }],
      },
    },
    baselineSha: 'abc1234',
  });
  assert.match(prompt, /Product answers/);
  assert.match(prompt, /Recurring edits apply to this and following occurrences/);
  assert.match(prompt, /Keep the same wall-clock time in Europe\/Berlin/);
  assert.match(prompt, /do not know which model or tool/);
});
