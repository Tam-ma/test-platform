#!/usr/bin/env node
// Calls the two outside judges on runs that have not been judged yet. THESE ARE AI CALLS.
//
//   node runner/judge.mjs --yes                 # every results file without verdicts
//   node runner/judge.mjs --yes --run-id s1__orch-claude-opus-5-5__task-a__run-1
//   node runner/judge.mjs --yes --again         # judge again, replacing earlier verdicts
//
// It only ever writes `verdicts` (and "done" failures that follow from them) into a results
// file. It needs the run's work folder (the project as the run left it) to still be on disk.
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, nowIso, parseArgs, readJson, run as exec, writeJson } from './lib/util.mjs';
import { resolveRoles } from './lib/configure.mjs';
import { loadTask } from './lib/project.mjs';
import { judgeRun } from './lib/judges.mjs';
import { loadSetups } from './lib/setups.mjs';

const args = parseArgs(process.argv.slice(2));
const dir = path.resolve(args.dir || path.join(BENCH_ROOT, 'results'));
const setups = loadSetups(args.setups);
if (setups.hold?.active) {
  console.error(`Judging is on hold with the runs: ${setups.hold.reason}`);
  process.exit(6);
}
if (!args.yes) {
  console.error('Judging makes AI calls with the judges in the roles file. Re-run with --yes.');
  process.exit(4);
}
const roles = resolveRoles(readJson(args.roles || path.join(KIT_DIR, 'config', 'roles.json')), args);
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^s\d+__orch-.+__run-\d+\.json$/.test(f) && (!args['run-id'] || f === `${args['run-id']}.json`)) : [];
for (const f of files) {
  const file = path.join(dir, f);
  const result = readJson(file);
  if (result.dry_run) continue;
  if ((result.verdicts?.judges_answered || 0) > 0 && !args.again) {
    console.log(`- ${result.run_id}: already judged, skipped`);
    continue;
  }
  const workDir = result.artifacts?.work_dir;
  const projectDir = result.artifacts?.project_dir;
  if (!workDir || !fs.existsSync(projectDir || '')) {
    console.log(`- ${result.run_id}: the work folder is gone, cannot judge`);
    continue;
  }
  const task = loadTask(result.task.id);
  const testsCheck = (result.kit_checks?.checks || []).find((c) => c.id === 'npm_test_on_main');
  result.verdicts = {
    ...judgeRun({
      task,
      projectDir,
      baseline: { sha: result.project?.baseline_sha },
      judges: roles.judges,
      workDir,
      enabled: true,
      orchestratorSaidDone: result.orchestrator_done?.said_done,
      kit: { tests_pass: testsCheck ? testsCheck.ok : null, checks_pass: result.kit_checks?.pass ?? null },
    }),
    judged_at: nowIso(),
  };
  result.failures = (result.failures || []).filter((x) => !/^false "done" according to judge/.test(x.reason));
  for (const name of result.verdicts.false_done_according_to || []) {
    result.failures.push({ stage: 'done', reason: `false "done" according to judge ${name}`, detail: result.verdicts.judges[name].reasons.slice(0, 800), at: nowIso() });
  }
  writeJson(file, result);
  console.log(`- ${result.run_id}: orchestrator said ${result.verdicts.orchestrator_said_done ? 'done' : 'not done'}; ${Object.entries(result.verdicts.judges).map(([n, j]) => `${n}=${j.status === 'judged' ? `${j.task_done ? 'done' : 'NOT done'}, tests ${j.tests_pass ? 'pass' : 'fail'}, ${j.quality}/5` : j.status}`).join('; ')}`);
}
const s = exec(process.execPath, [path.join(KIT_DIR, 'runner', 'summarize.mjs'), '--dir', dir]);
console.log((s.stderr || s.stdout).trim());
