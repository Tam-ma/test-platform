import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertExplicitEffort,
  assertFrozenToolVersion,
  assertTaskVersionCurrent,
  buildOpenCodeArgs,
  checkModelRunCap,
  collectSavedModelRuns,
  extractEffort,
  loadTaskVersions,
  markExtraRuns,
  modelAloneRunKey,
  normalizeAgent,
  recordInDevArchive,
  resolveChecksVersion,
  resolveRunKind,
  resolveTestVersion,
  validateTaskVersions,
} from './lib/run-governance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('config/task-versions.json is valid and resolves roombook-move v3 (Sonnet) vs v4 (Neon)', () => {
  const doc = loadTaskVersions();
  assert.deepEqual(validateTaskVersions(doc), []);
  const v3 = assertTaskVersionCurrent({
    taskId: 'roombook-move',
    starterSha256: '23ce8c43431b0000',
    requestSha256: '2d84a0a231dd0000',
    answersVersion: 'roombook-move/2',
    personModel: 'claude-sonnet-5-5',
  });
  const v4 = assertTaskVersionCurrent({
    taskId: 'roombook-move',
    starterSha256: '23ce8c43431b0000',
    requestSha256: '2d84a0a231dd0000',
    answersVersion: 'roombook-move/2',
    personModel: 'gemini-4-neon-medium',
  });
  assert.equal(v3.version, 'v3');
  assert.equal(v4.version, 'v4');
});

test('assertTaskVersionCurrent refuses to start when inputs change without bumping version', () => {
  assert.throws(
    () => assertTaskVersionCurrent({
      taskId: 'roombook-move',
      starterSha256: '23ce8c43431b',
      requestText: 'modified task request that has no registered version',
      answersVersion: 'roombook-move/2',
      personModel: 'gemini-4-neon-medium',
    }),
    /Refused to start: roombook-move inputs changed without a new version/,
  );
});

test('resolveRunKind locks official Tamma runs until explicitly released', () => {
  assert.equal(resolveRunKind({ setupId: 0 }).kind, 'official');
  assert.equal(resolveRunKind({ kindArg: 'development', setupId: 1, allowOfficialTamma: false }).isDevelopment, true);
  assert.throws(
    () => resolveRunKind({ kindArg: 'official', setupId: 1, allowOfficialTamma: false }),
    /official Tamma runs are locked/,
  );
  assert.equal(resolveRunKind({ kindArg: 'official', setupId: 1, allowOfficialTamma: true }).kind, 'official');
});

test('checkModelRunCap refuses after 3 valid runs and ignores setup_problem crashes', () => {
  const make = (outcome, started_at) => ({
    task: { id: 'roombook-move', starter_sha256: '23ce8c43431b', answers_version: 'roombook-move/2' },
    test_version: 'v4',
    setup: { id: 0, agent: 'claude' },
    orchestrator: { model: 'claude-opus-5-5' },
    person_agent: { model: 'gemini-4-neon-medium' },
    outcome,
    started_at,
  });
  const key = modelAloneRunKey(make('done', '2026-12-26T18:00:00Z'));
  const twoValidPlusCrash = [
    make('done', '2026-12-26T18:00:00Z'),
    make('setup_problem', '2026-12-26T18:10:00Z'),
    make('done', '2026-12-26T18:20:00Z'),
  ];
  const cap2 = checkModelRunCap({ key, existingRuns: twoValidPlusCrash, requestedRuns: 3 });
  assert.equal(cap2.existingValid, 2);
  assert.equal(cap2.allowed, 1);

  const threeValid = [...twoValidPlusCrash, make('done', '2026-12-26T18:30:00Z')];
  const cap3 = checkModelRunCap({ key, existingRuns: threeValid, requestedRuns: 1 });
  assert.equal(cap3.allowed, 0);
  assert.match(cap3.reason, /Refused to start: 3 valid run/);

  const marked = markExtraRuns([...threeValid, make('done', '2026-12-26T18:40:00Z')]);
  assert.equal(marked.filter((r) => r.is_extra).length, 1);
  assert.equal(marked.at(-1).is_extra, true);
});

test('recordInDevArchive writes index entry without moving originals and resolveChecksVersion is separate', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-archive-test-'));
  try {
    const res = {
      run_id: 's1__orch-claude-opus-5-5__task-roombook-move__run-1',
      started_at: '2026-12-26T18:03:00Z',
      task: { id: 'roombook-move', starter_sha256: '23ce8c43431b', answers_version: 'roombook-move/2', tests_version: '1930545e7ddc' },
      person_agent: { model: 'gemini-4-neon-medium' },
      app: { version: '0.1.79', local_build: { commit: '660765f83707' } },
      orchestrator: { model: 'claude-opus-5-5' },
      outcome: 'done',
      kit_checks: { pass: true },
    };
    assert.equal(resolveTestVersion(res), 'v4');
    assert.equal(resolveChecksVersion(res), '1930545e7ddc');
    const idx = recordInDevArchive({ result: res, resultFile: path.join(tmp, 'r.json'), archiveDir: tmp });
    const saved = JSON.parse(fs.readFileSync(idx, 'utf8'));
    assert.equal(saved.count, 1);
    assert.equal(saved.runs[0].test_version, 'v4');
    assert.equal(saved.runs[0].checks_version, '1930545e7ddc');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Finding 1: max-3 cap scans all results* folders (including results2026) and refuses when store is unreadable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-store-'));
  try {
    const folderA = path.join(root, 'results-window-a');
    const folderA2 = path.join(root, 'results2026');
    const folderB = path.join(root, 'results-window-b');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderA2, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    for (let i = 1; i <= 3; i++) {
      const r = {
        schema: 'tamma-benchmark-run/2',
        run_id: `s0__orch-claude-opus-5-5__task-roombook-move__run-${i}`,
        driver: 'claude-code-with-person',
        setup: { id: 0, agent: 'claude' },
        orchestrator: { model: 'claude-opus-5-5', provider: 'claude-code' },
        claude_code: { command: 'claude -p <message> --effort medium' },
        task: { id: 'roombook-move', starter_sha256: '23ce8c43431b', answers_version: 'roombook-move/2' },
        person_agent: { model: 'gemini-4-neon-medium' },
        test_version: 'v4',
        outcome: 'done',
        started_at: `2026-12-26T18:0${i}:00Z`,
      };
      const targetDir = i === 3 ? folderA2 : folderA;
      fs.writeFileSync(path.join(targetDir, `${r.run_id}.json`), JSON.stringify(r));
    }
    // Starting in folderB must see the 3 runs in folderA and refuse.
    const saved = collectSavedModelRuns({ resultsRoot: root, extraDirs: [folderB] });
    const key = modelAloneRunKey({
      task: { id: 'roombook-move' },
      test_version: 'v4',
      setup: { id: 0, agent: 'claude' },
      orchestrator: { model: 'claude-opus-5-5' },
      claude_code: { effort: 'medium' },
    });
    const cap = checkModelRunCap({ key, existingRuns: saved, requestedRuns: 1 });
    assert.equal(cap.existingValid, 3);
    assert.equal(cap.allowed, 0);
    assert.match(cap.reason, /Refused to start: 3 valid run/);

    // Missing / unreadable store root must refuse to start.
    assert.throws(
      () => collectSavedModelRuns({ resultsRoot: path.join(root, 'does-not-exist') }),
      /Refused to start: cannot read saved runs store/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Finding 4: summarize.mjs excludes extra runs from averages and shows them in a separate section', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-summarize-extra-'));
  try {
    for (let i = 1; i <= 4; i++) {
      const r = {
        schema: 'tamma-benchmark-run/2',
        run_id: `s0__orch-claude-opus-5-5__task-roombook-move__run-${i}`,
        driver: 'claude-code-with-person',
        setup: { id: 0, agent: 'claude', tamma_ai: 'off', jev: false },
        orchestrator: { model: 'claude-opus-5-5', provider: 'claude-code' },
        claude_code: { effort: 'medium' },
        task: { id: 'roombook-move', starter_sha256: '23ce8c43431b', answers_version: 'roombook-move/2', tests_version: '1930545e7ddc' },
        person_agent: { model: 'gemini-4-neon-medium' },
        test_version: 'v4',
        checks_version: '1930545e7ddc',
        started_at: `2026-12-26T18:0${i}:00Z`,
        outcome: 'done',
        orchestrator_done: { said_done: true },
        kit_checks: { pass: i <= 3, checks: [] },
        wall_time_s: i <= 3 ? 300 : 9999,
        too_slow: false,
        ai: {
          totals: { turns: 10, input_tokens: 1000, output_tokens: 500, cost_usd_est: i <= 3 ? 2 : 99 },
          by_role: [{ role: 'claude-code', account: 'claude-1', provider: 'claude-code', model: 'claude-opus-5-5', turns: i <= 3 ? 10 : 99, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, seconds: 100, cost_usd_est: i <= 3 ? 2 : 99 }],
          by_account: [{ account: 'claude-1', provider: 'claude-code', model: 'claude-opus-5-5', roles: ['claude-code'], turns: i <= 3 ? 10 : 99, failed_turns: 0, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd_est: i <= 3 ? 2 : 99 }],
        },
        needed_person: { total: 1 },
      };
      fs.writeFileSync(path.join(dir, `${r.run_id}.json`), JSON.stringify(r));
    }
    execFileSync(process.execPath, [path.join(HERE, 'summarize.mjs'), '--dir', dir], { stdio: 'pipe' });
    const summaryJson = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
    const summaryMd = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8');
    assert.equal(summaryJson.runs, 4);
    assert.equal(summaryJson.counted_runs, 3);
    assert.equal(summaryJson.extra_runs, 1);
    assert.equal(summaryJson.by_setup[0].runs, 3);
    assert.equal(summaryJson.by_setup[0].kit_checks_pass, 3);
    assert.equal(summaryJson.by_setup[0].cost_usd_est_mean, 2);
    assert.equal(summaryJson.by_task[0].runs, 3);
    assert.equal(summaryJson.by_role[0].runs_in_setup, 3);
    assert.equal(summaryJson.by_role[0].turns_total, 30);
    assert.equal(summaryJson.by_account[0].turns, 30);
    assert.equal(summaryJson.by_account[0].cost_usd_est, 6);
    assert.match(summaryMd, /## Extra runs \(past the first 3 valid\)/);
    // Side-by-side table must report 3 runs and 3/3 passed (excluding extra run 4), with Kind, Test version, Checks version.
    assert.match(summaryMd, /\| official \| roombook-move \| v4 \| 1930545e7ddc \| 0 \(claude-opus-5-5\) \| 3 \| 3\/3 \|/);
    assert.equal(summaryJson.by_setup[0].test_version, 'v4');
    assert.equal(summaryJson.by_setup[0].checks_version, '1930545e7ddc');
    assert.equal(summaryJson.by_setup[0].run_kind, 'official');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding 5: missing fields refuse on start and return "unknown" for ambiguous old runs', () => {
  // Missing person_model when starting must throw.
  assert.throws(
    () => assertTaskVersionCurrent({
      taskId: 'roombook-move',
      starterSha256: '23ce8c43431b',
      requestSha256: '2d84a0a231dd',
      answersVersion: 'roombook-move/2',
      personModel: null,
    }),
    /Refused to start: roombook-move is missing required version field\(s\): person_model/,
  );

  // Saved run with missing person_model matches both v3 and v4 -> must return "unknown", NOT "v3".
  const ambiguous = {
    task: { id: 'roombook-move', starter_sha256: '23ce8c43431b', answers_version: 'roombook-move/2' },
    person_agent: {},
  };
  assert.equal(resolveTestVersion(ambiguous), 'unknown');

  // Saved run with missing answers_version matches both v2 (v0) and v3 (roombook-move/2) -> must return "unknown", NOT "v2".
  const ambiguousAnswers = {
    task: { id: 'roombook-move', starter_sha256: '23ce8c43431b' },
    person_agent: { model: 'claude-sonnet-5-5' },
  };
  assert.equal(resolveTestVersion(ambiguousAnswers), 'unknown');
});

test('Finding 6: legacy driver/provider names and --effort in command produce identical keys', () => {
  assert.equal(normalizeAgent({ driver: 'claude-code-with-person' }), 'claude');
  assert.equal(normalizeAgent({ setup: { agent: 'claude' } }), 'claude');
  assert.equal(normalizeAgent({ orchestrator: { provider: 'claude-code' } }), 'claude');
  assert.equal(normalizeAgent({ driver: 'codex-with-person' }), 'codex');
  assert.equal(normalizeAgent({ driver: 'antigravity-with-person' }), 'antigravity');

  const legacySaved = {
    driver: 'claude-code-with-person',
    setup: { id: 0 },
    orchestrator: { model: 'claude-opus-5-5', provider: 'claude-code' },
    claude_code: { command: 'claude -p <message> --effort medium' },
    task: { id: 'roombook-move', starter_sha256: '23ce8c43431b', answers_version: 'roombook-move/2' },
    person_agent: { model: 'gemini-4-neon-medium' },
  };
  const newRun = {
    setup: { id: 0, agent: 'claude' },
    orchestrator: { model: 'claude-opus-5-5' },
    claude_code: { effort: 'medium' },
    task: { id: 'roombook-move' },
    test_version: 'v4',
  };
  assert.equal(modelAloneRunKey(legacySaved), modelAloneRunKey(newRun));
});

  test('opencode agent normalization, explicit effort enforcement, and frozen tool version guard', () => {
  assert.equal(normalizeAgent({ driver: 'opencode-with-person' }), 'opencode');
  assert.equal(normalizeAgent({ setup: { agent: 'opencode' } }), 'opencode');
  assert.equal(extractEffort({ opencode: { effort: 'normal' } }), 'normal');

  assert.equal(assertExplicitEffort('medium', 'claude/opus'), 'medium');
  assert.equal(assertExplicitEffort('normal', 'opencode/glm'), 'normal');
  assert.throws(() => assertExplicitEffort('default', 'claude/opus'), /"default" is not allowed/);
  assert.throws(() => assertExplicitEffort('', 'claude/opus'), /effort must be set explicitly/);
  assert.throws(() => assertExplicitEffort(null, 'claude/opus'), /effort must be set explicitly/);
  assert.throws(() => assertExplicitEffort(true, 'claude/opus'), /effort must be set explicitly/);
  assert.throws(() => assertExplicitEffort('true', 'claude/opus'), /invalid effort/);

  assert.equal(assertFrozenToolVersion({ cli: 'claude', expectedVersion: '2.1.358', actualVersion: '2.1.358 (Claude Code)' }).ok, true);
  assert.equal(assertFrozenToolVersion({ cli: 'opencode', expectedVersion: '2.6.7', actualVersion: 'opencode v2.6.7' }).ok, true);
  assert.throws(
    () => assertFrozenToolVersion({ cli: 'opencode', expectedVersion: '2.6.7', actualVersion: 'opencode v2.6.70' }),
    /frozen tool version mismatch/,
  );
  assert.throws(
    () => assertFrozenToolVersion({ cli: 'claude', expectedVersion: '2.1.358', actualVersion: '2.1.360 (Claude Code)' }),
    /frozen tool version mismatch/,
  );

  const initial = buildOpenCodeArgs({ model: 'opencode-go/glm-5.4', message: 'hello' });
  assert.deepEqual(initial, ['run', '--standalone', '--format', 'json', '--model', 'opencode-go/glm-5.4', 'hello']);
  const resumed = buildOpenCodeArgs({ model: 'opencode-go/glm-5.4', message: 'reply', sessionId: 'ses_123' });
  assert.deepEqual(resumed, ['run', '--standalone', '--format', 'json', '--model', 'opencode-go/glm-5.4', '--session', 'ses_123', 'reply']);
});
