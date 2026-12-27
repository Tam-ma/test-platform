import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertTaskVersionCurrent,
  checkModelRunCap,
  loadTaskVersions,
  markExtraRuns,
  modelAloneRunKey,
  recordInDevArchive,
  resolveChecksVersion,
  resolveRunKind,
  resolveTestVersion,
  validateTaskVersions,
} from './lib/run-governance.mjs';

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
