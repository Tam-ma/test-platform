import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluateBounded } from './lib/post-run.mjs';
import { testsCatchBugs } from './lib/quality.mjs';
import { codingModels, codingModelsFromResult, formatCodingModels, resolvedModelOf, roleFallbacks, stageModels } from './lib/role-fallbacks.mjs';
import { run } from './lib/util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QUALITY_MODULE_URL = pathToFileURL(path.join(HERE, 'lib', 'quality.mjs')).href;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('testsCatchBugs bails out on hanging reference and kills SIGTERM-ignoring grandchildren', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-hang-test-'));
  const pidFile = path.join(tmp, 'grandchild.pid');
  try {
    const taskDir = path.join(tmp, 'task');
    const templateDir = path.join(taskDir, 'template');
    const refDir = path.join(taskDir, 'reference');
    const badDir = path.join(taskDir, 'bad', 'bug1');
    const exportDir = path.join(tmp, 'export');
    const workDir = path.join(tmp, 'work');
    for (const d of [
      path.join(templateDir, 'src'),
      path.join(refDir, 'src'),
      path.join(badDir, 'src'),
      path.join(exportDir, 'src'),
      path.join(exportDir, 'test'),
      workDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const pkg = JSON.stringify({ name: 'mini', type: 'module', scripts: { test: 'node --test' } });
    fs.writeFileSync(path.join(templateDir, 'package.json'), pkg);
    fs.writeFileSync(path.join(exportDir, 'package.json'), pkg);
    // Run's own implementation exports `persist` so its test passes fast.
    fs.writeFileSync(path.join(exportDir, 'src', 'store.js'), 'export const persist = () => Promise.resolve(1);\n');
    // Reference implementation uses a different internal name (`save`), so the test hangs with an active handle
    // AND spawns a grandchild that ignores SIGTERM.
    fs.writeFileSync(path.join(templateDir, 'src', 'store.js'), 'export const save = () => Promise.resolve(1);\n');
    fs.writeFileSync(path.join(refDir, 'src', 'store.js'), 'export const save = () => Promise.resolve(1);\n');
    fs.writeFileSync(path.join(badDir, 'src', 'store.js'), 'export const save = () => Promise.resolve(0);\n');
    fs.writeFileSync(
      path.join(exportDir, 'test', 'api.test.js'),
      `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import * as store from '../src/store.js';

test('works on own persist, hangs on reference with SIGTERM-ignoring grandchild', async () => {
  if (typeof store.persist === 'function') {
    assert.equal(await store.persist(), 1);
    return;
  }
  const gc = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'inherit' });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
  const keepAlive = setInterval(() => {}, 1000);
  await new Promise(() => { void keepAlive; });
});
`,
    );

    const started = Date.now();
    const res = testsCatchBugs({ dir: taskDir }, exportDir, workDir, { timeoutMs: 1200, totalBudgetMs: 10000 });
    const elapsed = Date.now() - started;

    assert.equal(res.own_tests, 1);
    assert.equal(res.timed_out, true);
    assert.equal(res.measurable, false);
    assert.match(res.note, /reference code timed out/i);
    assert.deepEqual(res.variants, [], 'should not run bad/ variants once reference times out');
    assert.ok(elapsed < 8000, `expected quick bailout on hanging reference, took ${elapsed}ms`);
    assert.equal(fs.existsSync(path.join(workDir, 'quality-tests', 'reference')), false, 'reference copy should be cleaned up');

    assert.equal(fs.existsSync(pidFile), true, 'test should have recorded grandchild PID');
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(gcPid > 0, 'grandchild PID must be positive');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(gcPid), false, `SIGTERM-ignoring grandchild pid ${gcPid} must be terminated`);
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('outer evaluateBounded timeout terminates detached npm process group inside testsCatchBugs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outer-timeout-pgid-test-'));
  const pidFile = path.join(tmp, 'outer-gc.pid');
  try {
    const taskDir = path.join(tmp, 'task');
    const templateDir = path.join(taskDir, 'template');
    const refDir = path.join(taskDir, 'reference');
    const badDir = path.join(taskDir, 'bad', 'bug1');
    const exportDir = path.join(tmp, 'export');
    const workDir = path.join(tmp, 'work');
    for (const d of [
      path.join(templateDir, 'src'),
      path.join(refDir, 'src'),
      path.join(badDir, 'src'),
      path.join(exportDir, 'src'),
      path.join(exportDir, 'test'),
      workDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const pkg = JSON.stringify({ name: 'mini', type: 'module', scripts: { test: 'node --test' } });
    fs.writeFileSync(path.join(templateDir, 'package.json'), pkg);
    fs.writeFileSync(path.join(exportDir, 'package.json'), pkg);
    fs.writeFileSync(path.join(exportDir, 'src', 'app.js'), 'export const mode = "own";\n');
    fs.writeFileSync(path.join(templateDir, 'src', 'app.js'), 'export const mode = "ref";\n');
    fs.writeFileSync(path.join(refDir, 'src', 'app.js'), 'export const mode = "ref";\n');
    fs.writeFileSync(path.join(badDir, 'src', 'app.js'), 'export const mode = "bad";\n');
    fs.writeFileSync(
      path.join(exportDir, 'test', 'app.test.js'),
      `import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { mode } from '../src/app.js';

test('hangs on reference with SIGTERM-ignoring grandchild', async () => {
  if (mode === 'own') return;
  const gc = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'inherit' });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
  const t = setInterval(() => {}, 1000);
  await new Promise(() => { void t; });
});
`,
    );

    const worker = path.join(tmp, 'outer-worker.mjs');
    fs.writeFileSync(
      worker,
      `import fs from 'node:fs';
import { testsCatchBugs } from ${JSON.stringify(QUALITY_MODULE_URL)};
const [, , , , partialFile] = process.argv;
fs.writeFileSync(partialFile, JSON.stringify({ evaluation: { done_correct: true, checks: [{ id: 'npm_test_on_main', ok: true }] } }));
// Inner timeout is much longer than the outer evaluateBounded timeout (30s vs 1.2s).
testsCatchBugs({ dir: ${JSON.stringify(taskDir)} }, ${JSON.stringify(exportDir)}, ${JSON.stringify(workDir)}, { timeoutMs: 30000, totalBudgetMs: 60000 });
`,
    );

    const started = Date.now();
    const ev = await evaluateBounded({
      task: { id: 'dummy' },
      projectDir: tmp,
      baseline: { sha: '0'.repeat(40) },
      workDir,
      timeoutMs: 1200,
      workerPath: worker,
    });
    const elapsed = Date.now() - started;

    assert.equal(ev.ok, true);
    assert.equal(ev.qualityTimedOut, true);
    assert.equal(ev.evaluation.done_correct, true);
    assert.ok(elapsed < 8000, `outer timeout took ${elapsed}ms`);

    assert.equal(fs.existsSync(pidFile), true, 'detached npm test should have spawned grandchild before outer timeout');
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(gcPid), false, `detached grandchild pid ${gcPid} must not be orphaned after outer timeout`);
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('testsCatchBugs does not credit timed-out variants as caught and marks incomplete runs unmeasurable for summarize.mjs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-budget-test-'));
  try {
    const taskDir = path.join(tmp, 'task');
    const templateDir = path.join(taskDir, 'template');
    const refDir = path.join(taskDir, 'reference');
    const exportDir = path.join(tmp, 'export');
    const workDir = path.join(tmp, 'work');
    for (const d of [
      path.join(templateDir, 'src'),
      path.join(refDir, 'src'),
      path.join(taskDir, 'bad', 'bug1', 'src'),
      path.join(taskDir, 'bad', 'bug2', 'src'),
      path.join(taskDir, 'bad', 'bug3', 'src'),
      path.join(exportDir, 'src'),
      path.join(exportDir, 'test'),
      workDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const pkg = JSON.stringify({ name: 'mini', type: 'module', scripts: { test: 'node --test' } });
    fs.writeFileSync(path.join(templateDir, 'package.json'), pkg);
    fs.writeFileSync(path.join(exportDir, 'package.json'), pkg);
    fs.writeFileSync(path.join(exportDir, 'src', 'app.js'), 'export const val = () => Promise.resolve(1);\n');
    fs.writeFileSync(path.join(templateDir, 'src', 'app.js'), 'export const val = () => Promise.resolve(1);\n');
    fs.writeFileSync(path.join(refDir, 'src', 'app.js'), 'export const val = () => Promise.resolve(1);\n');
    // Each bad variant stalls with an active handle, while reference passes immediately.
    for (const b of ['bug1', 'bug2', 'bug3']) {
      fs.writeFileSync(path.join(taskDir, 'bad', b, 'src', 'app.js'), 'export const val = () => { const t = setInterval(() => {}, 1000); return new Promise(() => { void t; }); };\n');
    }
    fs.writeFileSync(
      path.join(exportDir, 'test', 'app.test.js'),
      `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { val } from '../src/app.js';
test('val returns 1', async () => { assert.equal(await val(), 1); });
`,
    );

    const started = Date.now();
    const res = testsCatchBugs({ dir: taskDir }, exportDir, workDir, { timeoutMs: 1100, totalBudgetMs: 2200 });
    const elapsed = Date.now() - started;

    assert.equal(res.own_tests, 1);
    assert.equal(res.usable_tests, 1);
    assert.equal(res.timed_out, true);
    assert.equal(res.measurable, false, 'incomplete / timed-out variants must be marked unmeasurable');
    assert.equal(res.caught, 0, 'timed-out variant without explicit test failure must NOT get caught credit');
    assert.ok(res.variants.length >= 1 && res.variants.length < 3, `expected budget cutoff after 1..2 variants, ran ${res.variants.length}`);
    assert.equal(res.variants[0].caught, false);
    assert.equal(res.variants[0].timed_out, true);
    assert.equal(res.variants[0].inconclusive, true);
    assert.match(res.note, /quality tests budget/);
    assert.ok(elapsed < 8000, `expected bounded budget exit, took ${elapsed}ms`);

    // Verify summarize.mjs treats this incomplete result as unmeasured (null), not 0/3.
    const resDir = path.join(tmp, 'results');
    fs.mkdirSync(resDir, { recursive: true });
    fs.writeFileSync(
      path.join(resDir, 's1__orch-opus__task-demo__run-1.json'),
      JSON.stringify({
        schema: 'tamma-benchmark-run/2',
        run_id: 's1__orch-opus__task-demo__run-1',
        dry_run: false,
        setup: { id: 1, label: 'local', tamma_ai: 'off', jev: false },
        orchestrator: { account: 'claude', model: 'opus' },
        task: { id: 'demo' },
        run_index: 1,
        outcome: 'done',
        orchestrator_done: { said_done: true },
        kit_checks: { pass: true, checks: [] },
        quality_checks: { headings: {}, tests_catch_bugs: res },
        wall_time_s: 120,
        too_slow: false,
        ai: { totals: { turns: 5 }, by_role: [{ role: 'developer', account: 'claude', model: 'opus', turns: 2 }] },
        needed_person: { total: 0 },
        failures: [],
      }),
    );
    const sum = run(process.execPath, [path.join(HERE, 'summarize.mjs'), '--dir', resDir]);
    assert.equal(sum.ok, true, sum.out);
    const sumJson = JSON.parse(fs.readFileSync(path.join(resDir, 'summary.json'), 'utf8'));
    assert.equal(sumJson.quality_per_run[0].checks.tests, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluateBounded validates partial checkpoints (valid pass, valid fail, malformed JSON, invalid shape)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'post-run-partial-test-'));
  try {
    const runCase = async (name, fileContent) => {
      const worker = path.join(tmp, `${name}.mjs`);
      fs.writeFileSync(
        worker,
        `import fs from 'node:fs';
const [, , , , partialFile] = process.argv;
fs.writeFileSync(partialFile, ${JSON.stringify(fileContent)});
setInterval(() => {}, 1000);
`,
      );
      return evaluateBounded({
        task: { id: 'dummy' },
        projectDir: tmp,
        baseline: { sha: '0'.repeat(40) },
        workDir: tmp,
        timeoutMs: 350,
        workerPath: worker,
      });
    };

    // 1) Valid passing checkpoint -> recovered with ok: true, done_correct: true
    const passEv = await runCase(
      'pass',
      JSON.stringify({
        evaluation: {
          done_correct: true,
          checks: [{ id: 'acceptance_tests', ok: true, detail: '35/35 pass' }],
          acceptance_counts: { passed: 35, total: 35, failed: 0, observed: 35, incomplete: false },
        },
      }),
    );
    assert.equal(passEv.ok, true);
    assert.equal(passEv.timedOut, false);
    assert.equal(passEv.qualityTimedOut, true);
    assert.equal(passEv.evaluation.done_correct, true);
    assert.equal(passEv.evaluation.quality.timed_out, true);

    // 2) Valid failing checkpoint -> recovered with ok: true, done_correct: false
    const failEv = await runCase(
      'fail',
      JSON.stringify({
        evaluation: {
          done_correct: false,
          checks: [{ id: 'acceptance_tests', ok: false, detail: '30/35 pass' }],
        },
      }),
    );
    assert.equal(failEv.ok, true);
    assert.equal(failEv.qualityTimedOut, true);
    assert.equal(failEv.evaluation.done_correct, false);

    // 3) Malformed JSON -> treated as timeout failure
    const badJsonEv = await runCase('bad-json', '{not json');
    assert.equal(badJsonEv.ok, false);
    assert.equal(badJsonEv.timedOut, true);
    assert.equal(badJsonEv.evaluation, null);

    // 4) Valid JSON with invalid evaluation shape (missing checks array / boolean done_correct) -> rejected
    const badShapeEv = await runCase('bad-shape', JSON.stringify({ evaluation: { done_correct: 'yes' } }));
    assert.equal(badShapeEv.ok, false);
    assert.equal(badShapeEv.timedOut, true);
    assert.equal(badShapeEv.evaluation, null);

    const leftovers = fs.readdirSync(tmp).filter((f) => f.startsWith('.eval-'));
    assert.deepEqual(leftovers, [], 'temp eval worker files including partial and pgids should be cleaned up');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stageModels and roleFallbacks read actualModel/resolvedModel without undefined', () => {
  const events = [
    {
      seq: 1,
      type: 'PROVIDER_RUN.ROLE.RESOLVED',
      recorded_at: '2026-12-22T12:00:00.000Z',
      payload: { role: 'orchestrator', accountId: 'claude-3', actualModel: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', rankPosition: 0, fellBack: false },
    },
    {
      seq: 2,
      type: 'PROVIDER_RUN.ROLE.RESOLVED',
      recorded_at: '2026-12-22T12:01:00.000Z',
      payload: { role: 'developer', accountId: 'antigravity', actualModel: 'gemini-4-neon-medium', resolvedModel: 'gemini-4-neon-medium', rankPosition: 0, fellBack: false },
    },
    {
      seq: 3,
      type: 'PROVIDER_RUN.ROLE.RESOLVED',
      recorded_at: '2026-12-22T12:02:00.000Z',
      payload: { role: 'developer', accountId: 'antigravity', launchedModel: 'gemini-4-neon-medium', rankPosition: 0, fellBack: false },
    },
  ];

  assert.equal(resolvedModelOf(events[0].payload), 'claude-opus-5-5');
  assert.deepEqual(stageModels(events), {
    orchestrator: { 'claude-3/claude-opus-5-5': 1 },
    developer: { 'antigravity/gemini-4-neon-medium': 2 },
  });

  const rf = roleFallbacks(events, { account: 'claude-3', model: 'claude-opus-5-5' });
  assert.equal(rf.roles_resolved, 3);
  assert.equal(rf.all_on_chosen, false);
  assert.equal(rf.fallbacks.length, 1);
  assert.equal(rf.fallbacks[0].role, 'developer');
  assert.equal(rf.fallbacks[0].ran_on, 'antigravity/gemini-4-neon-medium');
  assert.equal(rf.fallbacks[0].times, 2);
  assert.match(rf.fallbacks[0].reason, /antigravity\/gemini-4-neon-medium/);

  const rfChosen = roleFallbacks([events[0]], { account: 'claude-3', model: 'claude-opus-5-5' });
  assert.equal(rfChosen.all_on_chosen, true);
  assert.deepEqual(rfChosen.fallbacks, []);
});

test('codingModels handles mixed roles, multi-model ambiguity, failed-only attempts, and legacy stage fallback', () => {
  // 1) Opus orchestrator, Antigravity developer (all_roles_model: false)
  const mixed = codingModels({
    orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
    setup: { id: 1 },
    stageModels: { developer: { 'antigravity/gemini-4-neon-medium': 4 } },
    ai: {
      by_role: [
        { role: 'orchestrator', account: 'claude-3', model: 'claude-opus-5-5', turns: 7, seconds: 118.7 },
        { role: 'developer', account: 'antigravity', model: 'gemini-4-neon-medium', turns: 4, seconds: 870.3 },
      ],
    },
  });
  assert.equal(mixed.same_as_orchestrator, false);
  assert.equal(mixed.summary, 'antigravity/gemini-4-neon-medium (4t)');
  assert.equal(formatCodingModels(mixed), 'antigravity/gemini-4-neon-medium (4t)');

  // 2) Astra all-roles run
  const unified = codingModels({
    orchestrator: { account: 'codex', model: 'gpt-6.2-astra' },
    setup: { id: 1 },
    ai: {
      by_role: [{ role: 'developer', account: 'codex', model: 'gpt-6.2-astra', turns: 16, seconds: 890.8 }],
    },
  });
  assert.equal(unified.same_as_orchestrator, true);
  assert.equal(unified.summary, 'codex/gpt-6.2-astra (16t)');

  // 3) Enriches "(account default)" only when stage_models has a single unambiguous model for that account
  const enriched = codingModels({
    orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
    setup: { id: 1 },
    stageModels: { developer: { 'antigravity/gemini-4-neon-medium': 3 } },
    ai: {
      by_role: [{ role: 'developer', account: 'antigravity', model: '(account default)', turns: 3, seconds: 120 }],
    },
  });
  assert.equal(enriched.models[0].model, 'gemini-4-neon-medium');

  // 4) Multiple models on one account in stage_models -> preserve ambiguity, never attribute all turns to first model
  const ambiguous = codingModels({
    orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
    setup: { id: 1 },
    stageModels: { developer: { 'a/m1': 1, 'a/m2': 3 } },
    ai: {
      by_role: [{ role: 'developer', account: 'a', model: '(account default)', turns: 4, seconds: 100 }],
    },
  });
  assert.equal(ambiguous.models[0].model, '(account default)');
  assert.equal(ambiguous.summary, 'a/(account default) (4t)');

  // 5) Failed-only coding attempts (turns: 0, failed_turns: 2) must NOT fall through to stage_models
  const failedOnly = codingModels({
    orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
    setup: { id: 1 },
    stageModels: { developer: { 'antigravity/gemini-4-neon-medium': 2 } },
    ai: {
      by_role: [
        { role: 'orchestrator', account: 'claude-3', model: 'claude-opus-5-5', turns: 2, seconds: 15 },
        { role: 'developer', account: 'antigravity', model: 'gemini-4-neon-medium', turns: 0, failed_turns: 2, seconds: 0 },
      ],
    },
  });
  assert.deepEqual(failedOnly.models, []);
  assert.equal(failedOnly.summary, 'none');
  assert.equal(failedOnly.source, 'none');

  // 6) Legacy fallback when ai.by_role is absent keeps resolution counts separate from turns
  const legacyStageOnly = codingModels({
    orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
    setup: { id: 1 },
    stageModels: { developer: { 'antigravity/gemini-4-neon-medium': 3 } },
    ai: null,
  });
  assert.equal(legacyStageOnly.source, 'stage_models');
  assert.equal(legacyStageOnly.models[0].turns, null);
  assert.equal(legacyStageOnly.models[0].resolutions, 3);
  assert.equal(legacyStageOnly.summary, 'antigravity/gemini-4-neon-medium (3x)');

  // 7) Setup 0 single-agent run
  const s0 = codingModelsFromResult({
    setup: { id: 0 },
    orchestrator: { account: 'claude', model: 'claude-opus-5-5' },
    ai: { totals: { turns: 12, ai_seconds: 400 } },
  });
  assert.equal(s0.source, 'setup_0');
  assert.equal(s0.same_as_orchestrator, true);
  assert.equal(s0.summary, 'claude/claude-opus-5-5 (12t)');
});

test('summarize.mjs and compare.mjs output Coding model and compare.mjs recomputes legacy /undefined role_fallbacks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'summarize-compare-coding-model-'));
  try {
    const eventsFile = path.join(tmp, 'events.json');
    fs.writeFileSync(
      eventsFile,
      JSON.stringify([
        {
          seq: 1,
          type: 'PROVIDER_RUN.ROLE.RESOLVED',
          recorded_at: '2026-12-22T12:00:00.000Z',
          payload: { role: 'orchestrator', accountId: 'claude-3', actualModel: 'claude-opus-5-5', rankPosition: 0, fellBack: false },
        },
        {
          seq: 2,
          type: 'PROVIDER_RUN.ROLE.RESOLVED',
          recorded_at: '2026-12-22T12:01:00.000Z',
          payload: { role: 'developer', accountId: 'antigravity', actualModel: 'gemini-4-neon-medium', rankPosition: 0, fellBack: false },
        },
      ]),
    );
    const sample = {
      schema: 'tamma-benchmark-run/2',
      run_id: 's1__orch-claude-opus-5-5__task-roombook-move__run-1',
      dry_run: false,
      setup: { id: 1, label: 'local', tamma_ai: 'off', jev: false },
      orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
      task: { id: 'roombook-move' },
      run_index: 1,
      outcome: 'done',
      orchestrator_done: { said_done: true },
      kit_checks: { pass: true, checks: [] },
      wall_time_s: 1564.6,
      on_time_limit_minutes: 7.7,
      too_slow: true,
      role_fallbacks: {
        chosen: 'claude-3/claude-opus-5-5',
        roles_resolved: 2,
        all_on_chosen: false,
        fallbacks: [{ role: 'developer', ran_on: 'antigravity/undefined', times: 1, reason: 'legacy' }],
      },
      artifacts: { events: eventsFile },
      ai: {
        totals: { turns: 23, input_tokens: 1000, output_tokens: 500, cost_usd_est: 2.5 },
        by_role: [
          { role: 'orchestrator', account: 'claude-3', model: 'claude-opus-5-5', turns: 7, seconds: 118.7 },
          { role: 'developer', account: 'antigravity', model: 'gemini-4-neon-medium', turns: 4, seconds: 870.3 },
        ],
      },
      needed_person: { total: 2 },
      failures: [],
    };
    fs.writeFileSync(path.join(tmp, `${sample.run_id}.json`), JSON.stringify(sample));

    const r = run(process.execPath, [path.join(HERE, 'summarize.mjs'), '--dir', tmp]);
    assert.equal(r.ok, true, r.out);

    const md = fs.readFileSync(path.join(tmp, 'summary.md'), 'utf8');
    const csv = fs.readFileSync(path.join(tmp, 'summary.csv'), 'utf8');
    const json = JSON.parse(fs.readFileSync(path.join(tmp, 'summary.json'), 'utf8'));

    assert.match(md, /\| Orchestrator \| Coding model \|/);
    assert.match(md, /antigravity\/gemini-4-neon-medium/);
    assert.match(csv.split('\n')[0], /orchestrator_model,coding_model,/);
    assert.match(csv.split('\n')[1], /antigravity\/gemini-4-neon-medium \(4t\)/);
    assert.equal(json.by_setup[0].coding_model, 'antigravity/gemini-4-neon-medium');
    assert.equal(json.roles_per_run[0].coding_model, 'antigravity/gemini-4-neon-medium (4t)');

    const compareJsonFile = path.join(tmp, 'compare.json');
    const cmp = run(process.execPath, [path.join(HERE, 'compare.mjs'), '--dirs', tmp, '--tasks', 'roombook-move', '--json', compareJsonFile]);
    assert.equal(cmp.ok, true, cmp.out);
    assert.match(cmp.stdout, /\| Tool \| Model \| Coding model \|/);
    assert.match(cmp.stdout, /antigravity\/gemini-4-neon-medium \(4t\)/);
    assert.doesNotMatch(cmp.stdout, /antigravity\/undefined/, 'compare.mjs should recompute legacy /undefined role_fallbacks from events.json');
    const cmpJson = JSON.parse(fs.readFileSync(compareJsonFile, 'utf8'));
    assert.equal(cmpJson.rows[0].coding_model, 'antigravity/gemini-4-neon-medium (4t)');
    assert.equal(cmpJson.rows[0].role_fallbacks.fallbacks[0].ran_on, 'antigravity/gemini-4-neon-medium');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
