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
const start = (f) => ({ 'data/rooms.json': '674a2b36', 'test/ics.test.js': 'e70b1e2e' })[f] ?? null;

const ROOMS = ['data/rooms.json', '674a2b36'];
const EDITED = ['test/ics.test.js', 'bd20cd00'];
/** The app's facts: the lists get the names s0, s1, ... as their hashes. */
const facts = (lists, more = {}) => ({ red_tests_sha256: 's0', red_snapshots: lists.map((files, i) => ({ sha256: `s${i}`, files })), ...more });
const verdict = (...a) => judgeRefusal(facts(...a), start).verdict;

test('a refusal is false when only the lists differ, real when a test did, unknown without a second list', () => {
  assert.deepEqual(judgeRefusal(facts([TESTS, [ROOMS, ...TESTS]]), start), { verdict: 'false', changed: [], only_in_one_list: ['data/rooms.json'] });
  assert.deepEqual(judgeRefusal(facts([TESTS, [EDITED, TESTS[1]]]), start), { verdict: 'real', changed: ['test/ics.test.js'], only_in_one_list: [] });
  assert.equal(verdict([TESTS, [...TESTS, ['test/new.test.js', 'aa']]]), 'real', 'a test added later is a change');
  assert.equal(verdict([TESTS, [TESTS[0]]]), 'unknown', 'gone from the list: deleted or only not listed');
  assert.equal(verdict([TESTS, [['test/ics.test.js', null], TESTS[1]]]), 'real', 'a deleted test is a change');
  assert.equal(verdict([TESTS]), 'unknown');
  assert.equal(verdict([TESTS, TESTS]), 'unknown', 'same lists, another hash: a symlink may have changed');
  assert.equal(judgeRefusal(undefined, start).verdict, 'unknown');
});

test('a refusal is false only when that holds for every record it may have been refused against', () => {
  assert.equal(verdict([TESTS, [EDITED, TESTS[1]], [ROOMS, ...TESTS]]), 'false', 'a real refusal does not hide a false one');
  // As 0.1.69 on 23 Dec: the edit was approved, and is the record now.
  const approved = { red_tests_sha256: 's1', approved_red_changes: [{ sha256: 's1' }] };
  assert.equal(verdict([TESTS, [EDITED, TESTS[1]]], approved), 'real');
  assert.equal(verdict([TESTS, [EDITED, TESTS[1]], [ROOMS, EDITED, TESTS[1]]], approved), 'unknown', 'after the approval it is false, before it real');
  assert.equal(verdict([TESTS, [ROOMS, ...TESTS]], { approved_red_changes: [{ sha256: 'pruned' }] }), 'unknown', 'an approved list that is gone may have been the record');
  assert.equal(verdict([TESTS, [EDITED, TESTS[1]], [ROOMS, ...TESTS]], approved), 'unknown', 'the approved edit was taken back, or was not approved yet');
  // Red could not be recorded again: the first entry is the record of an earlier red.
  assert.equal(verdict([TESTS, [ROOMS, ...TESTS]], { red_tests_sha256: 'newer' }), 'unknown');
});

test('a symlinked test beside the lists may be what changed', () => {
  const kept = facts([TESTS, [ROOMS, ...TESTS]]);
  kept.red_snapshots[1].symlinks = [];
  assert.equal(judgeRefusal(kept, start).verdict, 'false');
  kept.red_snapshots[1].symlinks = ['test/link.test.js'];
  assert.equal(judgeRefusal(kept, start).verdict, 'unknown');
  kept.red_snapshots[1].files = [EDITED, TESTS[1]];
  assert.equal(judgeRefusal(kept, start).verdict, 'real');
});

test('a run is no longer failed when a new check takes the false refusal back', () => {
  const run = (kit, ok = true) => ({ failures: [{ stage: 'other' }, { stage: 'false_refusal' }], kit_checks: { pass: false, ...kit, checks: [{ id: 'npm_test', ok }, { id: 'tests_edited_refusal', ok: false }] } });
  const again = (r) => { assert.equal(applyTestsEdited(r, [{ run_id: 'c', refused_at: ['1'], verdict: 'unknown' }]), null); return r; };
  const r = again(run());
  assert.deepEqual([r.kit_checks.pass, r.kit_checks.checks.length, r.failures], [true, 1, [{ stage: 'other' }]]);
  assert.equal(again(run({}, false)).kit_checks.pass, false, 'the work itself fails');
  assert.equal(again(run({ error: 'timed out' })).kit_checks.pass, false);
  const leaked = again(run({ pass_before_leak_check: false })).kit_checks;
  assert.deepEqual([leaked.pass, leaked.pass_before_leak_check], [false, true], 'a leak still fails it');
});

test('a list Tamma cleared itself was refused on Tamma AI only', () => {
  const kept = facts([TESTS, [ROOMS, ...TESTS], [EDITED, TESTS[1]]], { refusal_faults: [{ held_sha256: 's0', step_sha256: 's1' }] });
  assert.equal(judgeRefusal(kept, start, 'local').verdict, 'real', 'only the real edit was refused');
  assert.equal(judgeRefusal(kept, start, 'tamma_ai').verdict, 'false');
  kept.red_snapshots.pop();
  assert.equal(judgeRefusal(kept, start, 'local').verdict, 'unknown', 'no list of what was refused');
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
    const kept = facts([TESTS, [['data/rooms.json', rooms], ...TESTS]], { base_oid: git('rev-parse', 'HEAD') });
    const store = storeOf(dir);
    fs.mkdirSync(path.dirname(store));
    execFileSync('/usr/bin/sqlite3', [store, `create table dev_runs (run_id text, engine text); insert into dev_runs values ('cod-1', 'local'); create table dev_run_data (run_id text, facts text); insert into dev_run_data values ('cod-1', '${JSON.stringify(kept)}'), ('cod-3', '${JSON.stringify({ ...kept, refusal_faults: [{ step_sha256: 's1' }] })}'); insert into dev_runs values ('cod-3', 'local');`]);
    const step = (runId, rerunReason, recorded_at) => ({ type: 'DEVRUN.RUN.STEPPED', recorded_at, payload: { runId, rerunReason } });
    const events = [step('cod-1', 'red_tests_edited', '15:54'), step('cod-1', 'red_tests_edited', '15:55'), step('cod-1', 'wrong_fail_reason', '15:56'), step('cod-2', 'red_tests_edited', '16:00'), step('cod-3', 'red_tests_edited', '16:01')];
    const found = testsEditedRefusals(events, { store, projectDir: project });
    assert.deepEqual(found.map((r) => [r.run_id, r.verdict, r.refused_at.length]), [['cod-1', 'false', 2], ['cod-2', 'unknown', 1], ['cod-3', 'unknown', 1]]);

    const result = { outcome: 'done', too_slow: false, kit_checks: { pass: true, checks: [{ id: 'acceptance_tests', ok: true }] } };
    assert.match(applyTestsEdited(result, found), /refused the work 2 time\(s\).*data\/rooms\.json/);
    applyTestsEdited(result, found);
    assert.equal(result.kit_checks.checks.length, 2, 'running it again adds nothing');
    assert.deepEqual([result.kit_checks.pass, passed(result), workPasses(result)], [false, false, true]);
    assert.equal(correctButTooSlow({ ...result, too_slow: true }), true);
    applyTestsEdited(result, found.map((r) => ({ ...r, verdict: 'unknown', facts_gone: true })));
    assert.equal(result.tests_edited_refusals[0].verdict, 'false', 'an earlier verdict outlives the store');
    assert.equal(testsEditedRefusals(events, { store: '/none', projectDir: project })[0].facts_gone, true);
    assert.equal(workPasses({ kit_checks: { pass: false, error: 'timed out', checks: [result.kit_checks.checks[1]] } }), false, 'work that was never checked does not pass');
    result.kit_checks.checks[0].ok = false;
    assert.equal(workPasses(result), false);
    const other = { kit_checks: { pass: true, checks: [] } };
    assert.equal(applyTestsEdited(other, found.slice(1)), null);
    assert.equal(other.kit_checks.pass, true, 'what cannot be judged fails nothing');
    assert.deepEqual(testsEditedRefusals([], { store: '/none', projectDir: '/none' }), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
