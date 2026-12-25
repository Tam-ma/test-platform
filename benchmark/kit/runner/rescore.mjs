#!/usr/bin/env node
// Re-scores finished runs with the task versions in BENCH_TASKS_DIR (or tasks/): runs the kit's
// own checks (evaluate) again on each run's project as it was left, and writes the new checks
// next to the old ones. Without --apply the results files are not changed.
//
//   BENCH_TASKS_DIR=<frozen tasks> node runner/rescore.mjs --dir <results folder> [--tasks t1,t2] --out <file.json>
//        [--apply "<reason>"] [--since <ISO time>]
//
// --apply: also replace kit_checks in each results file with the new evaluation, keeping the old
// one under kit_checks_rescored.before with the reason and time. --since: only runs started at or
// after that time.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, writeJson } from './lib/util.mjs';
import { loadTask, testsVersion } from './lib/project.mjs';
import { evaluate } from './lib/evaluate.mjs';
import { isValid } from './lib/limits.mjs';
import { applyTestsEdited } from './lib/tests-edited.mjs';
import {
  hasQuestionObservationEvidence,
  linkJudgmentsToRunLists,
  readQuestionJudgments,
  summarizeRunAmbiguity,
} from './lib/ambiguity.mjs';

const args = parseArgs(process.argv.slice(2));
const dir = path.resolve(String(args.dir));
const only = args.tasks ? new Set(String(args.tasks).split(',')) : null;
const out = path.resolve(String(args.out));
const APPLY = args.apply ? String(args.apply) : null;
const SINCE = args.since ? Date.parse(String(args.since)) : null;
const rows = [];
for (const f of fs.readdirSync(dir).filter((x) => /^s\d+__.*\.json$/.test(x) && !x.endsWith('.timeline.json')).sort()) {
  const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  if (only && !only.has(r.task?.id)) continue;
  if (SINCE && !(Date.parse(r.started_at) >= SINCE)) continue;
  const projectDir = r.artifacts?.project_dir;
  if (!projectDir || !fs.existsSync(projectDir)) {
    rows.push({ file: f, problem: `project folder not found: ${projectDir}` });
    continue;
  }
  const task = loadTask(r.task.id);
  const workDir = path.join(r.artifacts.work_dir, `rescore-${Date.now().toString(36)}`);
  fs.mkdirSync(workDir, { recursive: true });
  const ev = evaluate(task, projectDir, { sha: r.project.baseline_sha }, workDir);
  const acc = ev.checks.find((c) => c.id === 'acceptance_tests');
  const before = r.kit_checks?.checks?.find((c) => c.id === 'acceptance_tests');
  rows.push({ file: f, task: r.task.id, run: r.run_index, tasks_dir: path.dirname(task.dir), pass_before: r.kit_checks?.pass ?? null, acceptance_before: before?.detail ?? null, pass_now: ev.done_correct, acceptance_now: acc?.ok ? acc.detail : (acc?.detail ?? '').slice(0, 600), failing_now: ev.checks.filter((c) => !c.ok).map((c) => c.id) });
  if (APPLY) {
    const savedJudgments = readQuestionJudgments(r.question_judgments ?? r.artifacts?.question_judgments);
    const taskSlug = task?.id ?? task?.slug ?? r.task?.slug ?? r.task?.id ?? null;
    const { neededPersonList: linkedNeededList, personExchanges: linkedExchanges } = linkJudgmentsToRunLists({
      neededPersonList: r.needed_person?.list ?? [],
      personExchanges: r.person_exchanges ?? null,
      judgments: savedJudgments,
      taskSlug,
      runId: r.run_id ?? null,
      workflowId: r.workflow?.id ?? null,
    });
    const fixed = {
      ...r,
      task: { ...r.task, tests_version: testsVersion(task) },
      ...(r.needed_person && Array.isArray(r.needed_person.list) ? { needed_person: { ...r.needed_person, list: linkedNeededList } } : {}),
      ...(Array.isArray(r.person_exchanges) ? { person_exchanges: linkedExchanges } : {}),
      kit_checks: {
        // A run that is not valid never becomes a pass; what the checks say now is kept next to it.
        ...(isValid(r) ? { pass: ev.done_correct } : { pass: false, pass_before_setup_check: ev.done_correct }),
        acceptance: ev.acceptance_counts,
        ...(ev.ambiguity_checks ? { ambiguity: ev.ambiguity_checks } : {}),
        checks: ev.checks,
        _about: r.kit_checks?._about,
      },
      kit_checks_rescored: { reason: APPLY, at: new Date().toISOString(), tasks_dir: path.dirname(task.dir), before: r.kit_checks, tests_version_before: r.task.tests_version ?? null },
    };
    const ambSummary = summarizeRunAmbiguity({
      task,
      personExchanges: linkedExchanges,
      neededPersonList: linkedNeededList,
      ambiguityChecks: ev.ambiguity_checks,
      hasEvidence: hasQuestionObservationEvidence(fixed),
    });
    if (ambSummary.asked_before_building !== null) fixed.asked_before_building = ambSummary.asked_before_building;
    else delete fixed.asked_before_building;
    if (ambSummary.ambiguity) fixed.ambiguity = ambSummary.ambiguity;
    else delete fixed.ambiguity;
    if (r.orchestrator_done?.said_done && ev.done_correct) fixed.failures = (r.failures || []).filter((x) => !(x.stage === 'done' && /kit's checks fail/.test(x.reason)));
    // How the app got there does not change with the task's checks.
    if (r.tests_edited_refusals) applyTestsEdited(fixed, r.tests_edited_refusals);
    writeJson(path.join(dir, f), fixed);
  }
  console.log(`${APPLY ? '[applied] ' : ''}${f}: before ${r.kit_checks?.pass ? 'pass' : 'fail'} (${(before?.detail ?? '').slice(0, 40)}) -> now ${ev.done_correct ? 'pass' : 'fail'} (${(acc?.detail ?? '').slice(0, 80)})`);
}
writeJson(out, { at: new Date().toISOString(), dir, tasks_dir: process.env.BENCH_TASKS_DIR ?? null, rows });
console.log(`written: ${out}`);
