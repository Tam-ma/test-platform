import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScoringBudget, evaluateBounded, PostRunTimeoutError, runAsync, SCORING_BUDGET_MS, SCORING_EVAL_MAX_MS, withStepTimeout } from './lib/post-run.mjs';
import { judgeRunAsync } from './lib/judges.mjs';
import { run } from './lib/util.mjs';

test('withStepTimeout resolves fast promises and rejects stalled promises', async () => {
  const ok = await withStepTimeout(async () => 42, 5000, 'fast');
  assert.equal(ok, 42);

  await assert.rejects(
    () => withStepTimeout(() => new Promise(() => {}), 80, 'stalled'),
    (err) => err instanceof PostRunTimeoutError && err.code === 'POST_RUN_TIMEOUT' && /stalled/.test(err.message),
  );
});

test('runAsync terminates stalled child and grandchild holding stdout open', async () => {
  // Spawn a child that spawns a grandchild keeping stdout open, then sleeps forever.
  const script = `
    const { spawn } = require('node:child_process');
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    console.log('grandchild=' + gc.pid);
    setInterval(() => {}, 1000);
  `;
  const started = Date.now();
  const r = await runAsync(process.execPath, ['-e', script], { timeoutMs: 250, killGraceMs: 500 });
  const elapsed = Date.now() - started;
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.ok(elapsed < 4000, `runAsync should return quickly after timeout, took ${elapsed}ms`);

  const m = /grandchild=(\d+)/.exec(r.stdout);
  if (m) {
    const gcPid = Number(m[1]);
    await new Promise((res) => setTimeout(res, 150));
    let alive = false;
    try { process.kill(gcPid, 0); alive = true; } catch { alive = false; }
    assert.equal(alive, false, `grandchild pid ${gcPid} should be terminated with process group`);
  }
});

test('evaluateBounded terminates a hung worker at timeoutMs and cleans temp files', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'post-run-eval-test-'));
  const hungWorker = path.join(tmp, 'hung-worker.mjs');
  fs.writeFileSync(hungWorker, 'setInterval(() => {}, 1000);\n');
  try {
    const started = Date.now();
    const ev = await evaluateBounded({
      task: { id: 'dummy' },
      projectDir: tmp,
      baseline: { sha: '0'.repeat(40) },
      workDir: tmp,
      timeoutMs: 250,
      workerPath: hungWorker,
    });
    const elapsed = Date.now() - started;
    assert.equal(ev.ok, false);
    assert.equal(ev.timedOut, true);
    assert.match(ev.error, /timed out/);
    assert.ok(elapsed < 4000, `evaluateBounded took ${elapsed}ms`);
    const leftovers = fs.readdirSync(tmp).filter((f) => f.startsWith('.eval-'));
    assert.deepEqual(leftovers, [], 'temp eval worker files should be cleaned up');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('judgeRunAsync skips judges when post-run cap is reached and kills a hung judge', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'post-run-judge-test-'));
  const repo = path.join(tmp, 'repo');
  const workDir = path.join(tmp, 'work');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  run('git', ['init', '--quiet', '--initial-branch=main'], { cwd: repo });
  run('git', ['config', 'user.name', 'Test'], { cwd: repo });
  run('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
  run('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
  run('git', ['add', '-A'], { cwd: repo });
  run('git', ['commit', '--quiet', '-m', 'init'], { cwd: repo });
  const sha = run('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  // A fake judge binary that hangs forever.
  const hangBin = path.join(tmp, 'hang-judge.sh');
  fs.writeFileSync(hangBin, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });

  try {
    // 1) Already past deadline -> skipped immediately without spawning
    const skipped = await judgeRunAsync({
      task: { id: 'dummy', request: 'do something' },
      projectDir: repo,
      baseline: { sha },
      judges: [{ name: 'fable', cli: 'claude', model: 'test', bin: hangBin }],
      workDir,
      enabled: true,
      orchestratorSaidDone: false,
      kit: { tests_pass: false, checks_pass: false },
      deadlineMs: Date.now() - 1000,
    });
    assert.equal(skipped.judges.fable.status, 'timeout');
    assert.match(skipped.judges.fable.why, /time cap reached/);

    // 2) Active judge that hangs -> terminated cleanly at deadlineMs
    const started = Date.now();
    const timedOut = await judgeRunAsync({
      task: { id: 'dummy', request: 'do something' },
      projectDir: repo,
      baseline: { sha },
      judges: [{ name: 'fable', cli: 'claude', model: 'test', bin: hangBin, timeout_ms: 60000 }],
      workDir,
      enabled: true,
      orchestratorSaidDone: false,
      kit: { tests_pass: false, checks_pass: false },
      deadlineMs: Date.now() + 5300,
    });
    const elapsed = Date.now() - started;
    assert.equal(timedOut.judges.fable.status, 'timeout');
    assert.match(timedOut.judges.fable.why, /timed out/);
    assert.ok(elapsed < 10000, `hung judge took ${elapsed}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createScoringBudget grants a separate 15-min budget independent of run timeout', () => {
  assert.equal(SCORING_BUDGET_MS, 15 * 60_000);
  assert.equal(SCORING_EVAL_MAX_MS, 5 * 60_000);
  const start = 1_700_000_000_000;
  const budget = createScoringBudget(start);
  assert.equal(budget.budgetMs, 900_000);
  assert.equal(budget.deadlineMs, start + 900_000);
  // At scoring start, eval gets at most 5 min so UI quality and judges retain at least 10 min.
  assert.equal(budget.evalTimeoutMs(start), 300_000);
  assert.equal(budget.remainingMs(start + 120_000), 780_000);
  // Once 12 min of scoring have elapsed, eval/remaining clamp to the remaining 3 min.
  assert.equal(budget.evalTimeoutMs(start + 720_000), 180_000);
  assert.equal(budget.remainingMs(start + 950_000), 0);
});
