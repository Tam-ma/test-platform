// The check for work refused as "tests edited" though no test changed (runner/lib/tests-edited.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyTestsEdited, judgeRefusal, storeOf, testsEditedRefusals } from './lib/tests-edited.mjs';
import { correctButTooSlow, passed, workPasses } from './lib/limits.mjs';

// As the 0.1.70 run of 23 Dec stored them: the second list has one file more, the same as at the start.
const TESTS = [['test/ics.test.js', 'e70b1e2e'], ['test/move.test.js', '84d88849']];
const FALSE = [{ files: TESTS }, { files: [['data/rooms.json', '674a2b36'], ...TESTS] }];
const start = (f) => ({ 'data/rooms.json': '674a2b36', 'test/ics.test.js': 'e70b1e2e' })[f] ?? null;

test('a refusal is false when only the lists differ, real when a test did, unknown without a second list', () => {
  assert.deepEqual(judgeRefusal(FALSE, start), { verdict: 'false', changed: [], only_in_one_list: ['data/rooms.json'] });
  // 0.1.69 run of 23 Dec: test/ics.test.js really was edited.
  const real = judgeRefusal([{ files: TESTS }, { files: [['test/ics.test.js', 'bd20cd00'], TESTS[1]] }], start);
  assert.deepEqual([real.verdict, real.changed], ['real', ['test/ics.test.js']]);
  assert.equal(judgeRefusal([{ files: TESTS }, { files: [...TESTS, ['test/new.test.js', 'aa']] }], start).verdict, 'real', 'a test added later is a change');
  assert.equal(judgeRefusal([{ files: TESTS }, { files: [TESTS[0]] }], start).verdict, 'unknown', 'gone from the list: deleted or only not listed');
  assert.equal(judgeRefusal([{ files: TESTS }, { files: [['test/ics.test.js', null], TESTS[1]] }], start).verdict, 'real', 'a deleted test is a change');
  assert.equal(judgeRefusal([{ files: TESTS }], start).verdict, 'unknown');
  assert.equal(judgeRefusal(undefined, start).verdict, 'unknown');
});

test("the run's events, the app's store and the start commit are read; a false refusal fails the run, not its \"done\"", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tests-edited-'));
  try {
    const project = path.join(dir, 'p');
    fs.mkdirSync(path.join(project, 'data'), { recursive: true });
    fs.writeFileSync(path.join(project, 'data', 'rooms.json'), '[]');
    const git = (...a) => execFileSync('git', ['-C', project, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'start');
    const rooms = git('rev-parse', 'HEAD:data/rooms.json');
    const facts = { base_oid: git('rev-parse', 'HEAD'), red_snapshots: [{ files: TESTS }, { files: [['data/rooms.json', rooms], ...TESTS] }] };
    const store = storeOf(dir);
    fs.mkdirSync(path.dirname(store));
    execFileSync('/usr/bin/sqlite3', [store, `create table dev_run_data (run_id text, facts text); insert into dev_run_data values ('cod-1', '${JSON.stringify(facts)}');`]);
    const step = (runId, rerunReason, recorded_at) => ({ type: 'DEVRUN.RUN.STEPPED', recorded_at, payload: { runId, rerunReason } });
    const events = [step('cod-1', 'red_tests_edited', '15:54'), step('cod-1', 'red_tests_edited', '15:55'), step('cod-1', 'wrong_fail_reason', '15:56'), step('cod-2', 'red_tests_edited', '16:00')];
    const found = testsEditedRefusals(events, { store, projectDir: project });
    assert.deepEqual(found.map((r) => [r.run_id, r.verdict, r.refused_at.length]), [['cod-1', 'false', 2], ['cod-2', 'unknown', 1]]);

    const result = { outcome: 'done', too_slow: false, kit_checks: { pass: true, checks: [{ id: 'acceptance_tests', ok: true }] } };
    assert.match(applyTestsEdited(result, found), /refused the work 2 time\(s\).*data\/rooms\.json/);
    applyTestsEdited(result, found);
    assert.equal(result.kit_checks.checks.length, 2, 'running it again adds nothing');
    assert.deepEqual([result.kit_checks.pass, passed(result), workPasses(result)], [false, false, true]);
    assert.equal(correctButTooSlow({ ...result, too_slow: true }), true);
    applyTestsEdited(result, found.map((r) => ({ ...r, verdict: 'unknown' })));
    assert.equal(result.tests_edited_refusals[0].verdict, 'false', 'an earlier verdict outlives the store');
    assert.equal(workPasses({ kit_checks: { pass: false, error: 'timed out', checks: [result.kit_checks.checks[1]] } }), false, 'work that was never checked does not pass');
    result.kit_checks.checks[0].ok = false;
    assert.equal(workPasses(result), false);
    const other = { kit_checks: { pass: true, checks: [] } };
    assert.equal(applyTestsEdited(other, found.slice(1)), null);
    assert.equal(other.kit_checks.pass, true, 'what cannot be judged fails nothing');
    assert.deepEqual(testsEditedRefusals([], { store: '/none', projectDir: '/none' }), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
