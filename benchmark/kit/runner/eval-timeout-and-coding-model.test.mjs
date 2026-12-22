import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateBounded } from './lib/post-run.mjs';
import { testsCatchBugs } from './lib/quality.mjs';
import { codingModels, codingModelsFromResult, formatCodingModels, resolvedModelOf, roleFallbacks, stageModels } from './lib/role-fallbacks.mjs';
import { run } from './lib/util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('testsCatchBugs bails out cleanly when reference tests hang and kills grandchildren', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-hang-test-'));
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
    // Reference implementation uses a different internal name (`save`), so the test's hook never fires.
    fs.writeFileSync(path.join(templateDir, 'src', 'store.js'), 'export const save = () => Promise.resolve(1);\n');
    fs.writeFileSync(path.join(refDir, 'src', 'store.js'), 'export const save = () => Promise.resolve(1);\n');
    fs.writeFileSync(path.join(badDir, 'src', 'store.js'), 'export const save = () => Promise.resolve(0);\n');
    fs.writeFileSync(
      path.join(exportDir, 'test', 'api.test.js'),
      `import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../src/store.js';

test('works on own persist, hangs on reference without persist', async () => {
  if (typeof store.persist === 'function') {
    assert.equal(await store.persist(), 1);
    return;
  }
  await new Promise(() => {}); // simulates awaiting an uncalled monkey-patched hook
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
    assert.ok(elapsed < 6000, `expected quick bailout on hanging reference, took ${elapsed}ms`);
    assert.equal(fs.existsSync(path.join(workDir, 'quality-tests', 'reference')), false, 'reference copy should be cleaned up');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('testsCatchBugs stops cleanly when totalBudgetMs is reached across variants', () => {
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
    // Each bad variant stalls forever, while reference passes immediately.
    for (const b of ['bug1', 'bug2', 'bug3']) {
      fs.writeFileSync(path.join(taskDir, 'bad', b, 'src', 'app.js'), 'export const val = () => new Promise(() => {});\n');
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
    const res = testsCatchBugs({ dir: taskDir }, exportDir, workDir, { timeoutMs: 1100, totalBudgetMs: 2000 });
    const elapsed = Date.now() - started;

    assert.equal(res.own_tests, 1);
    assert.equal(res.usable_tests, 1);
    assert.equal(res.measurable, true);
    assert.equal(res.timed_out, true);
    assert.ok(res.variants.length < 3, `expected budget cutoff before all 3 variants, ran ${res.variants.length}`);
    assert.match(res.note, /quality tests budget/);
    assert.ok(elapsed < 6000, `expected bounded budget exit, took ${elapsed}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluateBounded keeps completed pass/fail evaluation when quality checks hang past timeoutMs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'post-run-partial-test-'));
  const partialWorker = path.join(tmp, 'partial-worker.mjs');
  // Worker writes the pass/fail partial checkpoint, then hangs (simulating hung qualityChecks).
  fs.writeFileSync(
    partialWorker,
    `import fs from 'node:fs';
const [, , , , partialFile] = process.argv;
const partial = {
  evaluation: {
    done_correct: true,
    main_sha: 'abc12345',
    baseline_sha: '00000000',
    merged: true,
    checks: [{ id: 'acceptance_tests', ok: true, detail: '35/35 pass' }],
    acceptance_counts: { passed: 35, total: 35, failed: 0, observed: 35, incomplete: false },
    npm_test_counts: { tests: 35, pass: 35, fail: 0 },
    diff: { files: [], commits: 1 },
    scope_notes: {},
    leftovers: {},
  },
};
fs.writeFileSync(partialFile, JSON.stringify(partial));
setInterval(() => {}, 1000);
`,
  );
  try {
    const started = Date.now();
    const ev = await evaluateBounded({
      task: { id: 'dummy' },
      projectDir: tmp,
      baseline: { sha: '0'.repeat(40) },
      workDir: tmp,
      timeoutMs: 400,
      workerPath: partialWorker,
    });
    const elapsed = Date.now() - started;

    assert.equal(ev.ok, true);
    assert.equal(ev.timedOut, false);
    assert.equal(ev.qualityTimedOut, true);
    assert.equal(ev.evaluation.done_correct, true);
    assert.equal(ev.evaluation.acceptance_counts.passed, 35);
    assert.equal(ev.evaluation.quality.timed_out, true);
    assert.match(ev.evaluation.quality.error, /pass\/fail checks completed and were kept/);
    assert.ok(elapsed < 4000, `evaluateBounded took ${elapsed}ms`);
    const leftovers = fs.readdirSync(tmp).filter((f) => f.startsWith('.eval-'));
    assert.deepEqual(leftovers, [], 'temp eval worker files including partial should be cleaned up');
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

  // When every role matches the chosen account/model, all_on_chosen is true.
  const rfChosen = roleFallbacks([events[0]], { account: 'claude-3', model: 'claude-opus-5-5' });
  assert.equal(rfChosen.all_on_chosen, true);
  assert.deepEqual(rfChosen.fallbacks, []);
});

test('codingModels distinguishes orchestrator vs coding model across setups and legacy results', () => {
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

  // 3) Enriches "(account default)" from stage_models
  const enriched = codingModels({
    orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
    setup: { id: 1 },
    stageModels: { developer: { 'antigravity/gemini-4-neon-medium': 3 } },
    ai: {
      by_role: [{ role: 'developer', account: 'antigravity', model: '(account default)', turns: 3, seconds: 120 }],
    },
  });
  assert.equal(enriched.models[0].model, 'gemini-4-neon-medium');

  // 4) Stuck run that never reached coding
  const stuck = codingModels({
    orchestrator: { account: 'claude-3', model: 'claude-opus-5-5' },
    setup: { id: 1 },
    ai: { by_role: [{ role: 'orchestrator', account: 'claude-3', model: 'claude-opus-5-5', turns: 2, seconds: 15 }] },
  });
  assert.equal(stuck.summary, 'none');
  assert.equal(stuck.same_as_orchestrator, null);

  // 5) Setup 0 single-agent run
  const s0 = codingModelsFromResult({
    setup: { id: 0 },
    orchestrator: { account: 'claude', model: 'claude-opus-5-5' },
    ai: { totals: { turns: 12, ai_seconds: 400 } },
  });
  assert.equal(s0.source, 'setup_0');
  assert.equal(s0.same_as_orchestrator, true);
  assert.equal(s0.summary, 'claude/claude-opus-5-5 (12t)');
});

test('summarize.mjs outputs Coding model in summary.md, summary.csv and summary.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'summarize-coding-model-'));
  try {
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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
