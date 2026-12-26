#!/usr/bin/env node
// Tamma Desktop benchmark — CLI driver (headless: works with the screen locked).
//
//   node runner/run.mjs --driver cli --setup 1 --tasks gridcalc-sort --runs 1 --yes --judge --all-roles-model
//   node runner/run.mjs --driver cli --check --setup 1 --tasks tabby-currency   # setup + CLI plumbing only, NO AI calls
//
// The same person agent as the UI driver (run-ui.mjs): the same model and sign-in, persona, task
// brief, answer policy (config/policy.json), limits, judges (Fable and Neon), results schema and
// results-folder layout. The one difference: the person may use only the `tamma` command-line
// tool of the same release (always with --json, always with --home on this run's unattended data
// folder), never the Tamma Desktop window. No app window, no tool server, no screen recording.
//
// The kit sets the data folder up exactly as for the UI driver (`tamma unattended init`, the
// unattended setup commands, configure()), then starts the release's tammad on it, the way the
// person's background service runs, and hands over to the person (runner/lib/cli/person-mcp.mjs).
// The runner never acts on the daemon during the run: an observer only reads the event log for
// the numbers. Every result says driver "cli" and goes to its own folder (never mixed with UI
// results). Results: <BENCH_ROOT>/results-cli/ (or --results-dir):
//   <run>.json  <run>.timeline.json
import { appVersionCheck } from './lib/app-version.mjs';
import './lib/scrub-startup.mjs';
import { stopStrays } from './lib/strays.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, mask, nowIso, parseArgs, readJson, run as exec, runId, sleep, writeJson } from './lib/util.mjs';
import { cleanEnv, resolveApp } from './lib/app.mjs';
import { appTextLine, checkAppTexts } from './lib/app-text-check.mjs';
import { resolveLimits, slowRecord, tooSlowReason } from './lib/limits.mjs';
import { DaemonClient, replayAll, startDaemon, stopDaemon } from './lib/daemon.mjs';
import { loadTask, prepareProject, reattachMain, testsVersion } from './lib/project.mjs';
import { matchesExpectedTaskVersion, parseTaskRef, pullTaskFromPlatform, resolveVerifiedTaskRef } from './lib/platform.mjs';
import { applyEarlyClassification, classifyCliRun, computeActiveTaskTime, preserveClassificationOnError, recordTerminalOutcome } from './lib/cli/cli-outcome.mjs';
import { configure, rankingId, resolveRoles } from './lib/configure.mjs';
import { applySetup, brainVersion, cliVersion, prepareTestSeat, finishTestSeat, seatKindFor, removeRunJevKey, daemonArgs, findSetup, initUnattended, jevContextRecord, jevPointsProblem, loadThresholds, loadSetups, unattended, unattendedSetup, unmetNeeds, dropOwnerJevKey } from './lib/setups.mjs';
import { collectMetrics, loadPricing } from './lib/metrics.mjs';
import { engineRecord } from './lib/engine.mjs';
import { codingModels, formatCodingModels, roleFallbacks, stageModels } from './lib/role-fallbacks.mjs';
import { evaluate } from './lib/evaluate.mjs';
import {
  answersVersion,
  hasQuestionObservationEvidence,
  readQuestionJudgments,
  startPrivateAnswerServer,
  summarizeRunAmbiguity,
} from './lib/ambiguity.mjs';
import { checkRunIsolation } from './lib/isolation.mjs';
import { judgeRun } from './lib/judges.mjs';
import { Observer } from './lib/ui/observer.mjs';
import { neededPersonFromEvents, readJsonl } from './lib/ui/ui-results.mjs';
import { buildCliPersonPrompt, runPerson, SERVER_NAME } from './lib/cli/person.mjs';
import { vetCommand } from './lib/cli/cli-guard.mjs';
import { buildCliTimeline, cliPersonActions, gapSignals, reportedGaps } from './lib/cli/cli-results.mjs';

const args = parseArgs(process.argv.slice(2));
const log = (...a) => console.log(...a);
const CHECK = Boolean(args.check);
const JUDGE = Boolean(args.judge);
if (args['dry-run']) {
  console.error('--driver cli has no dry run: the stand-in provider cannot stand in for the person. Use --check (no AI calls).');
  process.exit(2);
}
// --tasks-dir: a frozen copy of the task folders (lib/project.mjs reads BENCH_TASKS_DIR).
if (args['tasks-dir']) process.env.BENCH_TASKS_DIR = path.resolve(String(args['tasks-dir']));
// The person and its limits are the UI driver's (same model, sign-in, resumes, wait limits).
const ui = readJson(path.join(KIT_DIR, 'config', 'ui-driver.json'));
const cliCfg = readJson(args['cli-config'] || path.join(KIT_DIR, 'config', 'cli-driver.json'));
const fromRoot = (p) => String(p).replace('{BENCH_ROOT}', BENCH_ROOT);
// Who adds the project: the person, with `tamma project add` (default), or the kit, before the person starts.
const PROJECT_BY = String(args['project-by'] ?? 'person');
if (!['person', 'kit'].includes(PROJECT_BY)) {
  console.error(`--project-by must be "person" or "kit", not "${PROJECT_BY}"`);
  process.exit(2);
}
const setups = loadSetups(args.setups);
const policy = readJson(args.policy || path.join(KIT_DIR, 'config', 'policy.json'));
const POLICY_LIMITS = { on_time_minutes: policy.limits.on_time_minutes, run_timeout_minutes: policy.limits.run_timeout_minutes, beat_minutes: policy.limits.beat_minutes };
const roles = resolveRoles(readJson(args.roles || path.join(KIT_DIR, 'config', 'roles.json')), args);
const rankingFile = args.ranking || path.join(KIT_DIR, 'config', 'ranking.json');
const ranking = readJson(rankingFile);
const setup = findSetup(setups, args.setup ?? 1);
const seatKind = seatKindFor(setup);
const orchestratorModel = roles.orchestrator.model;
const taskIds = String(args.tasks ?? args.task ?? setups.tasks.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
const runNumbers = args.run ? [Number(args.run)] : Array.from({ length: Number(args.runs ?? setups.runs_per_task) }, (_, i) => i + 1);
const resultsDir = args['results-dir'] ? path.resolve(String(args['results-dir'])) : fromRoot(cliCfg.results_dir);
const workRoot = fromRoot(cliCfg.work_root);
const localRoot = fromRoot(cliCfg.local_root);
const projectsRoot = fromRoot(cliCfg.projects_root);

const unmet = unmetNeeds(setups, setup, { driver: 'cli' });
if (unmet.length > 0) {
  console.error(`Setup ${setup.id} (${setup.label}) cannot run yet. Missing:`);
  for (const u of unmet) console.error(`  - ${u.need}: ${u.why}`);
  process.exit(3);
}
const app = resolveApp(args.app);
app.cli_version = cliVersion(app.cli);
const versionCheck = appVersionCheck(app, { pin: args['app-version'] ?? process.env.BENCH_APP_VERSION ?? null, writtenFor: setups.app_version ?? null });
if (!versionCheck.ok) {
  console.error(versionCheck.error);
  process.exit(2);
}
if (versionCheck.note) console.log(`note: ${versionCheck.note}`);
if (setup.jev) {
  const t = loadThresholds({ dry: false });
  const bad = t.ok ? jevPointsProblem(t.data, app.version) : null;
  if (bad) {
    console.error(`Setup ${setup.id} (${setup.label}) cannot start: ${bad}. (${t.file})`);
    process.exit(2);
  }
}
const pricing = loadPricing();

/** Reads only (no session secret), like the UI observer, but a run the person started with
 * `tamma run` (origin "direct") counts as the person's work: there is no Orchestrator start then. */
class CliObserver extends Observer {
  workflowId() {
    const started = this.events.filter((e) => e.type === 'ORC.TOOL.COMPLETED' && e.payload?.tool === 'workflow.start' && e.payload?.workflowId);
    if (started.length) return started.at(-1).payload.workflowId;
    const mine = (e) => {
      const p = e.payload ?? {};
      if (p.dry_run) return false;
      if (p.origin) return p.origin === 'orchestrator' || p.origin === 'direct';
      return !['repo-hygiene', 'git-commit-push'].includes(p.definition_id ?? p.definitionId);
    };
    return this.events.filter((e) => e.type === 'WORKFLOW.RUN.STARTED' && mine(e)).at(-1)?.payload?.workflow_id ?? null;
  }
}

/** A data-folder path short enough for the daemon's socket (macOS: 104 bytes; the kit keeps 100). */
function shortHome(task, n) {
  const stamp = Date.now().toString(36).slice(-6);
  for (const tag of [`c${setup.id}${task.id.slice(0, 6)}${n}-${stamp}`, `c${setup.id}${task.id.slice(0, 2)}${n}-${stamp}`, `c${stamp}`]) {
    const home = path.join(localRoot, tag);
    if (Buffer.byteLength(path.join(home, 'daemon.sock')) <= 100) return home;
  }
  throw new Error(`BENCH_ROOT is too long for a data folder's socket path: ${localRoot}`);
}

/** Run the tamma binary as the person's tool does (for the check). */
function tammaAs(home, words) {
  const v = vetCommand(words, { home });
  if (!v.ok) return { ok: false, refused: v.why };
  const r = exec(app.cli, v.argv, { env: cleanEnv(home), exactEnv: true, timeoutMs: 60000 });
  let json = null;
  try {
    json = JSON.parse(r.stdout.trim().split('\n').at(-1));
  } catch { /* not JSON */ }
  return { ok: r.ok, exit: r.status, json, text: r.out };
}

/** Which commands a person needs exist in this release's `tamma --help` (no daemon needed). */
function cliSurface() {
  const helpOf = (...w) => exec(app.cli, [...w, '--help'], { timeoutMs: 20000 }).out;
  const top = helpOf();
  const has = (out, word) => new RegExp(`^\\s+${word.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}\\s`, 'm').test(out);
  const want = {
    'project add': ['project', 'add'],
    run: [null, 'run'],
    status: [null, 'status'],
    logs: [null, 'logs'],
    timing: [null, 'timing'],
    'inbox approve': ['inbox', 'approve'],
    'inbox reject': ['inbox', 'reject'],
    'inbox respond': ['inbox', 'respond'],
    'threads send': ['threads', 'send'],
    'threads wait': ['threads', 'wait'],
    'threads steer': ['threads', 'steer'],
    'unattended approvals': ['unattended', 'approvals'],
    'unattended approve-start': ['unattended', 'approve-start'],
  };
  const found = {};
  const cache = {};
  for (const [name, [parent, word]] of Object.entries(want)) {
    const out = parent ? (cache[parent] ??= helpOf(parent)) : top;
    found[name] = has(out, word);
  }
  // The project's Orchestrator chat (the Desktop message box, daemon method orc.chat): is there a
  // command for it? Looked for in every top-level command's help.
  const commands = [...top.matchAll(/^ {2}([a-z][a-z-]+)\s{2,}/gm)].map((m) => m[1]);
  const chatHits = commands.filter((c) => /orchestrator/i.test(cache[c] ??= helpOf(c)) && /(chat|message|ask)/i.test(cache[c]));
  return { commands, needed: found, missing: Object.keys(found).filter((k) => !found[k]), orchestrator_chat_command_candidates: chatHits };
}

async function oneRun({ taskId, n }) {
  const localTask = loadTask(taskId, { allowVersioned: true });
  const limits = resolveLimits({ policy: { limits: POLICY_LIMITS }, task: localTask, override: args['timeout-minutes'] });
  policy.limits.run_timeout_minutes = limits.ceiling_minutes;
  const id = runId({ setup: setup.id, orchestratorModel, task: localTask.id, run: n });
  const resultFile = path.join(resultsDir, `${id}.json`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  let expectedRef;
  try {
    expectedRef = parseTaskRef(taskId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-cli' : 'setup-problem-cli'}__${id}__${stamp}.json`);
    writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'cli', run_id: id, task: { id: localTask.id, slug: localTask.slug }, setup_problems: [msg] });
    log('  The run was NOT started (no AI usage was spent). Fix these first:');
    log(`    - ${msg}`);
    log(`  written: ${file}`);
    return { id, setupProblem: [msg], checked: CHECK, result: null };
  }
  if (fs.existsSync(resultFile) && !CHECK) {
    let verifiedRef = expectedRef;
    if (!verifiedRef.expectedSha256) {
      try {
        verifiedRef = await resolveVerifiedTaskRef(taskId);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const file = path.join(BENCH_ROOT, 'logs', `setup-problem-cli__${id}__${stamp}.json`);
        writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'cli', run_id: id, task: { id: localTask.id, slug: localTask.slug, version: expectedRef.version }, setup_problems: [msg] });
        log('  The run was NOT started (no AI usage was spent). Fix these first:');
        log(`    - ${msg}`);
        log(`  written: ${file}`);
        return { id, setupProblem: [msg], checked: CHECK, result: null };
      }
    }
    const existing = readJson(resultFile);
    if (matchesExpectedTaskVersion(existing, verifiedRef)) {
      log(`- ${id}: results file exists for ${verifiedRef.reference}, skipped`);
      return { id, skipped: true, result: existing };
    }
    const gotVer = existing?.task?.version ?? existing?.task_version ?? 'unversioned';
    const gotSha = existing?.starter_sha256 ?? existing?.task?.starter_sha256 ?? 'none';
    const msg = `Refusing to start: existing result ${resultFile} is for task version ${gotVer} (starter ${gotSha}), which does not match requested ${verifiedRef.reference} (starter ${verifiedRef.expectedSha256 ?? 'unknown'}). Use a fresh --results-dir or remove the mismatched result.`;
    const file = path.join(BENCH_ROOT, 'logs', `setup-problem-cli__${id}__${stamp}.json`);
    writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'cli', run_id: id, task: { id: localTask.id, slug: localTask.slug, version: verifiedRef.version }, setup_problems: [msg] });
    log('  The run was NOT started (no AI usage was spent). Fix these first:');
    log(`    - ${msg}`);
    log(`  written: ${file}`);
    return { id, setupProblem: [msg], checked: CHECK, result: null };
  }
  const workDir = path.join(workRoot, `${id}__${stamp}`);
  const home = shortHome(localTask, n);
  const projectDir = path.join(projectsRoot, `${id}__${stamp}`, localTask.project);
  const frozenTaskDirs = [localTask?.dir ? path.dirname(localTask.dir) : null].filter(Boolean);
  const isolation = checkRunIsolation({
    projectDir,
    artifactDir: workDir,
    kitDir: KIT_DIR,
    frozenTaskDirs,
    worktreeDirs: [path.join(home, 'worktrees')],
    extraProtectedDirs: [resultsDir],
  });
  if (!isolation.ok) {
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-cli' : 'setup-problem-cli'}__${id}__${stamp}.json`);
    writeJson(file, {
      schema: 'tamma-benchmark-run/2',
      driver: 'cli',
      run_id: id,
      task: { id: localTask.id, slug: localTask.slug },
      isolation: { ok: false, project_dir: isolation.project_dir, artifact_dir: isolation.artifact_dir },
      setup_problems: isolation.violations,
    });
    log('  The run was NOT started (isolation check failed; no AI usage was spent):');
    for (const v of isolation.violations) log(`    - ${v}`);
    log(`  written: ${file}`);
    return { id, setupProblem: isolation.violations, checked: CHECK, result: null };
  }
  log(`\n=== ${id}  [CLI driver${CHECK ? ', CHECK ONLY, no AI calls' : ''}]`);
  log(`  work folder: ${workDir}`);
  log(`  data folder (--home): ${home}`);

  const pullDir = path.join(workDir, 'platform-pull');
  let pulled;
  try {
    pulled = pullTaskFromPlatform(taskId, pullDir);
    log(`  pulled task: ${pulled.reference} (starter sha256 ${pulled.starter_sha256.slice(0, 12)}…)`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    fs.rmSync(workDir, { recursive: true, force: true });
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-cli' : 'setup-problem-cli'}__${id}__${stamp}.json`);
    writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'cli', run_id: id, task: { id: localTask.id, slug: localTask.slug }, setup_problems: [msg] });
    log('  The run was NOT started (no AI usage was spent). Fix these first:');
    log(`    - ${msg}`);
    log(`  written: ${file}`);
    return { id, setupProblem: [msg], checked: CHECK, result: null };
  }
  const task = { ...localTask, request: pulled.ticket, version: pulled.version, starter_sha256: pulled.starter_sha256, ...(pulled.acceptance_total !== null ? { acceptance_total: pulled.acceptance_total } : {}) };

  const timelineFile = path.join(resultsDir, `${id}.timeline.json`);
  const screenLocked = /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(exec('/usr/sbin/ioreg', ['-n', 'Root', '-d1']).stdout ?? '');
  const timeLimitS = Math.round(limits.ceiling_minutes * 60);
  const onTimeLimitS = Math.round(limits.on_time_minutes * 60);
  const result = {
    schema: 'tamma-benchmark-run/2',
    driver: 'cli',
    run_id: id,
    dry_run: false,
    setup: { id: setup.id, label: setup.label, tamma_ai: setup.tamma_ai, jev: setup.jev, jev_context: jevContextRecord(setup), workflows: setup.workflows },
    orchestrator: { account: roles.orchestrator.account, model: roles.orchestrator.model, provider: ranking.accounts.find((a) => a.account === roles.orchestrator.account)?.driver ?? null },
    ranking: { id: rankingId(ranking), file: path.relative(KIT_DIR, rankingFile), taken_at: ranking.taken_at ?? null, taken_from: ranking.taken_from ?? null, saved_orders: (ranking.chains || []).length, accounts: ranking.accounts.map((a) => a.account) },
    judges: (roles.judges || []).map((j) => ({ name: j.name, model: j.model, tool: j.cli, account_folder: mask(String(j.env?.CLAUDE_CONFIG_DIR ?? '(tool default)')) })),
    automation_level: null,
    task_version: pulled.version,
    starter_sha256: pulled.starter_sha256,
    task: { id: task.id, slug: task.slug, version: pulled.version, starter_sha256: pulled.starter_sha256, answers_version: answersVersion(task), tests_version: testsVersion(task), kind: task.kind, project: task.project, title: task.title, request: task.request },
    run_index: n,
    app: { version: app.version, cli_version: app.cli_version, version_from: versionCheck.from, kit_written_for: setups.app_version ?? null, build: app.build, ...(app.local_build ? { local_build: app.local_build } : {}), path: app.path, tammad_sha256: app.tammad_sha256, cli: mask(app.cli), cli_sha256: app.cli_sha256, driven_through: 'the `tamma` command-line tool only (--json, --home on an unattended data folder), by a person agent; no Tamma Desktop window' },
    policy: { file: path.basename(args.policy || 'config/policy.json'), preset_project_commands: policy.preset_project_commands.enabled, run_timeout_minutes: policy.limits.run_timeout_minutes, on_time_minutes: limits.on_time_minutes, limits_from: limits.source },
    started_at: nowIso(),
    ended_at: null,
    outcome: 'not_started',
    end_reason: null,
    orchestrator_done: { said_done: false, signal: null, at: null, verdict: null },
    verdicts: null,
    kit_checks: { pass: false, acceptance: null, checks: [] },
    wall_time_s: null,
    active_task_time_s: null,
    time_limit_s: timeLimitS,
    total_elapsed_s: null,
    on_time_limit_minutes: limits.on_time_minutes,
    ceiling_minutes: limits.ceiling_minutes,
    timing: {
      active_task_time_s: null,
      on_time_limit_s: onTimeLimitS,
      ceiling_s: timeLimitS,
      time_limit_s: timeLimitS,
      total_elapsed_s: null,
    },
    too_slow: false,
    timeline: null,
    ai: null,
    needed_person: { total: 0, by_kind: {}, list: [] },
    failures: [],
    confounds: [],
    setup_record: null,
    configuration: null,
    project: null,
    scope_notes: {},
    diff: null,
    timeline_file: null,
    person_actions: null,
    cli_gaps: [],
    cli_gap_signals: [],
    started_via: null,
    screen_locked_at_start: screenLocked,
    person_agent: null,
    isolation: { ok: isolation.ok, project_dir: isolation.project_dir, artifact_dir: isolation.artifact_dir },
    artifacts: { work_dir: workDir, data_folder: home, project_dir: projectDir, events: null, daemon_log: path.join(workDir, 'tammad.log'), cli_output_dir: path.join(workDir, 'cli-out') },
  };
  const fail = (stage, reason, detail = '') => {
    result.failures.push({ stage, reason, detail: mask(String(detail)).slice(0, 2000), at: nowIso() });
    log(`  ! ${stage}: ${reason}${detail ? ` — ${mask(String(detail)).slice(0, 300)}` : ''}`);
  };
  const stopBeforeStart = (problems) => {
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-cli' : 'setup-problem-cli'}__${id}__${stamp}.json`);
    writeJson(file, { ...result, setup_problems: problems });
    if (problems.length) {
      log('  The run was NOT started (no AI usage was spent). Fix these first:');
      for (const p of problems) log(`    - ${p}`);
    } else log('  check passed.');
    log(`  written: ${file}`);
    return { id, setupProblem: problems.length ? problems : null, checked: CHECK, result };
  };

  const effectivePerson = {
    ...ui.person,
    ...(process.env.BENCH_PERSON_CLI
      ? {
          cli: process.env.BENCH_PERSON_CLI,
          model: process.env.BENCH_PERSON_MODEL || ui.person.model,
          account: process.env.BENCH_PERSON_ACCOUNT || process.env.BENCH_PERSON_CLI,
          env: process.env.BENCH_PERSON_CLI === 'claude' ? ui.person.env : {},
        }
      : {}),
  };

  // ---- 0. preflight: the tools exist (no screen needed) -------------------------------------------
  {
    const problems = [];
    if (!app.cli) problems.push('no `tamma` command-line tool next to the app build (run: sh runner/get-app.sh <tag>)');
    const claude = exec(effectivePerson.cli || 'claude', ['--version'], { timeoutMs: 30000 });
    if (!claude.ok) problems.push(`the person agent's tool \`${effectivePerson.cli || 'claude'}\` does not run: ${claude.error ?? claude.out.slice(0, 200)}`);
    result.person_tool_version = claude.ok ? claude.stdout.trim() : null;
    if (problems.length) return stopBeforeStart(problems);
  }
  fs.mkdirSync(workDir, { recursive: true });

  let baseline = null;
  let conf = null;
  let runDaemon = null;
  let observer = null;
  let observerRun = null;
  let answerServer = null;
  let person = null;
  let events = [];
  let workflowId = null;
  let projectId = null;
  let requestAt = null;
  let classification = null;
  let deadlineMs = Infinity;
  let stoppedWaitingMs = null;
  try {
    // ---- 1. the project (from platform starter archive) and the data folder ----------------
    baseline = prepareProject(task, projectDir, { starterZip: pulled.zipPath });
    fs.rmSync(pullDir, { recursive: true, force: true });
    result.project = { baseline_sha: baseline.sha, baseline_npm_test: baseline.npm_test, baseline_npm_lint: baseline.npm_lint, baseline_tests: baseline.npm_test_counts, remotes: 'none' };
    const appText = checkAppTexts({ tammad: app.tammad, task, detailFile: path.join(workDir, 'app-text-check.json') });
    result.app_text_check = { ok: appText.ok, places: appText.places, prompts_read: appText.prompts_read };
    log(`  app texts: ${appTextLine(appText)}`);
    if (appText.ok === false) return stopBeforeStart(appText.problems);
    const daemonEnv = cleanEnv(home);
    const init = initUnattended({ cli: app.cli, home, env: daemonEnv });
    if (!init.ok) throw new Error(`could not prepare the data folder: ${init.problem}`);
    if (seatKind) {
      const seat = prepareTestSeat(home, seatKind);
      result.setup.seat = seat.record.seat;
      result.setup.test_seat = true;
      result.setup.seat_tier = seat.record.tier ?? null;
      result.setup.seat_run = seat.record;
      if (!seat.ok) return stopBeforeStart([seat.problem]);
      result.setup.backend_version = { before: brainVersion(), after: null };
    }
    const daemonSandbox = { kitDir: KIT_DIR, artifactDir: workDir, frozenTaskDirs, extraProtectedDirs: [resultsDir] };
    const own = await startDaemon({ tammadBin: app.tammad, home, logFile: result.artifacts.daemon_log, env: daemonEnv, extraArgs: daemonArgs(setup), sandbox: daemonSandbox });
    if (own.sandbox) result.isolation.daemon_sandbox = own.sandbox;
    const client = await DaemonClient.connect(home);
    try {
      const prep = unattendedSetup({ cli: app.cli, env: daemonEnv, setup, level: policy.automation_level, dry: false, workDir });
      if (prep.jev_key) result.setup.jev_key = prep.jev_key;
      const prepared = { steps: [...init.steps, ...prep.steps], problems: prep.problems, skipped: prep.skipped };
      const cliStep = (sub, flags = []) => {
        const st = unattended(app.cli, daemonEnv, sub, flags);
        prepared.steps.push(st);
        return st;
      };
      // configure() also adds the project; in a CLI run the person adds it, so that one call is skipped.
      const noProject = Object.create(client);
      noProject.call = (method, params, opts) => (method === 'project.add' ? Promise.resolve({ project_id: null, skipped_for_cli_driver: true }) : client.call(method, params, opts));
      conf = await configure(noProject, { roles, ranking, policy, projectDir, fixture: null, unattended: cliStep, acceptPartialRanking: Boolean(args['accept-partial-ranking']), appVersion: app.version, allRolesModel: Boolean(args['all-roles-model']) });
      conf.project_id = null;
      if (PROJECT_BY === 'kit') {
        const add = exec(app.cli, ['project', 'add', projectDir, '--json', '--no-bootstrap'], { env: daemonEnv, exactEnv: true, timeoutMs: 60000 });
        let out = null;
        try {
          out = JSON.parse(add.stdout);
        } catch { /* not JSON */ }
        const pid = out?.project_id ?? out?.id ?? null;
        if (add.status !== 0 || !pid) throw new Error(`tamma project add failed (exit ${add.status}): ${mask(String(add.stderr || add.stdout || '')).slice(0, 400)}`);
        conf.project_id = pid;
      }
      conf.project_added_by = PROJECT_BY;
      result.project_added_by = PROJECT_BY;
      result.configuration = conf;
      result.automation_level = conf.automation_level;
      result.confounds.push(...conf.confounds);
      result.setup_record = await applySetup(client, setup, prepared, { dry: false });
      if (!CHECK) result.plan_usage_before = await planUsage(client, conf);
    } finally {
      await stopDaemon(own, client);
    }
    const problems = [...conf.problems, ...result.setup_record.problems];
    log(`  automation level ${conf.automation_level}; ranking ${result.ranking.id}; orchestrator -> ${roles.orchestrator.account} / ${roles.orchestrator.model}`);
    log(`  unattended setup: ${result.setup_record.unattended?.steps?.map?.((x) => `${x.command.replace('tamma unattended ', '')} ${x.ok ? 'ok' : `exit ${x.exit}`}`).join(', ') ?? '(see results)'}`);
    if (conf.ranking_left_out?.length) log(`  ranking left out (registered after the save): ${conf.ranking_left_out.join(', ')}`);
    if (problems.length) return stopBeforeStart(problems);
    await waitFolderFree(home);

    // ---- 2. the person's background service: the release's tammad on the run's folder ----------
    runDaemon = await startDaemon({ tammadBin: app.tammad, home, logFile: result.artifacts.daemon_log, env: daemonEnv, extraArgs: daemonArgs(setup), allowExisting: true, sandbox: daemonSandbox });
    log(`  tammad running on the run's data folder (pid ${runDaemon.child.pid}); screen ${screenLocked ? 'LOCKED' : 'unlocked'}`);

    if (CHECK) {
      // The person's tool on the run's folder, read-only: what a person sees first. No AI calls.
      const status = tammaAs(home, ['status']);
      const approvals = tammaAs(home, ['unattended', 'approvals', 'list']);
      const inbox = tammaAs(home, ['inbox']);
      const refusedOk = !tammaAs(home, ['desktop']).ok && !tammaAs(home, ['stop', 'x']).ok && !tammaAs(home, ['status', '--home', '/tmp']).ok;
      // The orchestrator's coding tool and its sign-in, as the UI check reads it.
      let agent = null;
      const dc = await DaemonClient.connect(home).catch((e) => ({ error: e }));
      if (dc.error) agent = { error: String(dc.error.message ?? dc.error) };
      else {
        const c = await dc.tryCall('provider.account.setup.check', { instance_id: roles.orchestrator.account }, { timeoutMs: 90000 });
        agent = c.ok ? { account: roles.orchestrator.account, program_found: Boolean(c.result.binary?.program), program_version: c.result.binary?.version ?? null, signed_in: c.result.auth?.state ?? null, ready: c.result.ready ?? null } : { account: roles.orchestrator.account, error: c.error };
        dc.close?.();
      }
      // The person's MCP server answers tools/list and runs one command (no AI).
      const mcp = await mcpSelfTest({ home, workDir, projectDir });
      const surface = cliSurface();
      await stopRunDaemon(home, runDaemon);
      runDaemon = null;
      result.cli_check = {
        status: { ok: status.ok, daemon_running: status.json?.daemon?.running ?? null, version: status.json?.daemon?.version ?? null, autonomy: status.json?.autonomy?.value ?? null },
        approvals_list: { ok: approvals.ok, count: approvals.json?.approvals?.length ?? null },
        inbox: { ok: inbox.ok, pending: inbox.json?.pending ?? null },
        refusals_work: refusedOk,
        orchestrator_agent: agent,
        person_mcp: mcp,
        surface,
        screen_locked: screenLocked,
      };
      log(`  tamma status: ${status.ok ? `ok (daemon ${status.json?.daemon?.version}, autonomy ${status.json?.autonomy?.value})` : `FAILED exit ${status.exit}`}; approvals list ${approvals.ok ? 'ok' : 'FAILED'}; inbox ${inbox.ok ? 'ok' : 'FAILED'}; refusals ${refusedOk ? 'ok' : 'NOT working'}`);
      log(`  orchestrator's tool: ${JSON.stringify(agent)}`);
      log(`  person MCP server: ${mcp.ok ? `ok (${mcp.tools.join(', ')}; \`tamma status\` through it: ${mcp.status_ok ? 'ok' : 'FAILED'})` : `FAILED: ${mcp.error}`}`);
      log(`  CLI surface: needed commands ${surface.missing.length ? `MISSING ${surface.missing.join(', ')}` : 'all present'}; a command for the project's Orchestrator chat: ${surface.orchestrator_chat_command_candidates.length ? surface.orchestrator_chat_command_candidates.join(', ') : 'none found (known gap: the person must start work with `tamma run`)'}`);
      const problems2 = [];
      if (!status.ok || status.json?.daemon?.running !== true) problems2.push(`\`tamma status\` on the run's folder failed: ${mask(status.text).slice(0, 300)}`);
      if (!approvals.ok) problems2.push(`\`tamma unattended approvals list\` failed: ${mask(approvals.text).slice(0, 300)}`);
      if (!inbox.ok) problems2.push(`\`tamma inbox\` failed: ${mask(inbox.text).slice(0, 300)}`);
      if (!refusedOk) problems2.push('the person tool did not refuse `desktop`, `stop` or a foreign --home');
      if (!mcp.ok || !mcp.status_ok) problems2.push(`the person's MCP server does not work: ${mcp.error ?? 'tamma status through it failed'}`);
      if (agent?.error || agent?.program_found === false) problems2.push(`the orchestrator's coding tool is not ready: ${JSON.stringify(agent)}`);
      if (surface.missing.length) problems2.push(`commands the person needs are missing from \`tamma --help\`: ${surface.missing.join(', ')}`);
      return stopBeforeStart(problems2);
    }

    // ---- 3. the observer and the person -----------------------------------------------------------
    fs.mkdirSync(resultsDir, { recursive: true });
    observer = new CliObserver({
      home,
      isolationOpts: {
        kitDir: KIT_DIR,
        artifactDir: workDir,
        frozenTaskDirs,
        extraProtectedDirs: [resultsDir],
      },
    });
    observerRun = observer.run();
    const startedMs = Date.now();
    deadlineMs = startedMs + policy.limits.run_timeout_minutes * 60000;
    const judgmentsFile = path.join(workDir, 'question-judgments.jsonl');
    // Keep clarification_answer strictly in memory in the private runner process (never on disk),
    // and attach the runner's authoritative workflow_id from the live event stream.
    answerServer = await startPrivateAnswerServer({
      task,
      runId: id,
      getWorkflowId: async () => {
        try { await observer?.pollOnce(); } catch { /* best effort */ }
        return observer?.workflowId() ?? null;
      },
      judgmentsFile,
      source: 'cli-person',
    });
    const mcpCfg = {
      cli: app.cli,
      home,
      env: daemonEnv,
      cwd: projectDir,
      out_dir: result.artifacts.cli_output_dir,
      timeline_file: path.join(workDir, 'timeline.jsonl'),
      gaps_file: path.join(workDir, 'gaps.jsonl'),
      finish_file: path.join(workDir, 'finish.json'),
      project_dir: projectDir,
      deadline_ms: deadlineMs,
      wait_max_s: ui.limits.person_wait_max_s,
      output_max_chars: cliCfg.output_max_chars,
      command_timeout_s: cliCfg.command_timeout_s,
      threads_wait_extra_s: cliCfg.threads_wait_extra_s,
      max_command_timeout_s: cliCfg.max_command_timeout_s,
    };
    const prompt = buildCliPersonPrompt({ task, policy, projectDir, home, timeoutMinutes: policy.limits.run_timeout_minutes, projectAdded: PROJECT_BY === 'kit' });
    fs.writeFileSync(path.join(workDir, 'person.prompt.md'), prompt);
    let endedSeen = null;
    const stopCheck = () => {
      const isoViol = observer.isolationViolation();
      if (isoViol) return isoViol;
      const ended = observer.workEnded();
      if (!ended) {
        endedSeen = null;
        return null;
      }
      endedSeen ??= Date.now();
      return Date.now() - endedSeen > ui.limits.stop_after_work_ended_minutes * 60000 ? `work ended (${ended.how}) ${ui.limits.stop_after_work_ended_minutes} min before and the person had not finished` : null;
    };
    person = await runPerson({ personCfg: { ...effectivePerson, max_resumes: task.limits?.ui_person_max_resumes ?? effectivePerson.max_resumes }, mcpCfg, answerServer, prompt, workDir, deadlineMs, stopCheck, log });
    stoppedWaitingMs = Date.now();
    result.person_agent = person;
    log(`  person finished: ${person.finish ? `${person.finish.outcome} — ${mask(person.finish.summary).slice(0, 200)}` : `no finish (${person.stopped_by_runner ?? 'stopped'})`}`);

    // 1. Record terminal outcome from person/finish FIRST, before ANY other file read, so a throw
    // while reading timeline/gaps/command outputs cannot erase an explicit timeout or quota block.
    classification = recordTerminalOutcome({ result, person, deadlineMs, stoppedWaitingMs });
    let timeoutFailureRecorded = false;
    if (classification.timedOut && (classification.explicitTimeout || person.finish?.outcome !== 'done')) {
      fail('timeout', `not finished after ${policy.limits.run_timeout_minutes} minutes (${classification.timeoutSource})`, person.finish?.summary ?? person.sessions.at(-1)?.last_text ?? '');
      timeoutFailureRecorded = true;
    }

    // 2. Separately read timeline/gaps to refine workflowId, blocking gaps, and active timing
    // BEFORE observer shutdown, daemon stop, or reopenAndRead() replay.
    const findRequestAt = (evList, tlList, wfId) => {
      const chatEv = evList.find((e) => e.type === 'ORC.MESSAGE.SUBMITTED' && e.payload?.author === 'user');
      const startedRunCall = (t) => t.ok || (t.output_file && fs.existsSync(t.output_file) && /"workflow_id":"wf-/.test(fs.readFileSync(t.output_file, 'utf8')));
      const runCallEv = tlList.find((t) => t.tool === 'tamma' && t.words?.[0] === 'run' && !t.help && !(t.args || []).includes('--dry-run') && startedRunCall(t));
      const wfStartEv = evList.find((e) => e.type === 'WORKFLOW.RUN.STARTED' && e.payload?.workflow_id === wfId);
      return {
        chat: chatEv,
        runCall: runCallEv,
        wfStart: wfStartEv,
        requestAt: chatEv?.recorded_at ?? runCallEv?.at ?? wfStartEv?.recorded_at ?? null,
      };
    };
    const earlyTimeline = readJsonl(mcpCfg.timeline_file);
    const earlyGaps = reportedGaps(readJsonl(mcpCfg.gaps_file));
    const earlyBlocking = earlyGaps.filter((g) => g.blocking);
    workflowId = observer.workflowId();
    projectId = observer.projectId();
    requestAt = findRequestAt(observer.events, earlyTimeline, workflowId).requestAt;
    classification = applyEarlyClassification({
      result,
      person,
      workflowId,
      blockingGaps: earlyBlocking,
      deadlineMs,
      stoppedWaitingMs,
      requestAt,
      startedMs,
      endedSeen,
    });
    if (classification.timedOut && !timeoutFailureRecorded && (classification.explicitTimeout || person.finish?.outcome !== 'done')) {
      fail('timeout', `not finished after ${policy.limits.run_timeout_minutes} minutes (${classification.timeoutSource})`, person.finish?.summary ?? person.sessions.at(-1)?.last_text ?? '');
      timeoutFailureRecorded = true;
    }

    // ---- 4. read the app's numbers, then stop the service ---------------------------------------
    await observer.pollOnce();
    workflowId = observer.workflowId();
    projectId = observer.projectId();
    let finalStatus = null;
    if (workflowId && observer.client) {
      const s = await observer.call('workflow.status', { workflow_id: workflowId });
      if (s.ok) finalStatus = s.result;
    }
    await observer.stop();
    await observerRun;
    result.observer = { connected_at: observer.connectedAt, errors: observer.errors, turns_mapped: Object.keys(observer.turnMap).length };
    if (observer.worktreeChecks.length) result.isolation.worktree_checks = observer.worktreeChecks;
    if (observer.isolationViolations.length) {
      result.isolation.ok = false;
      result.isolation.violations = observer.isolationViolations;
      fail('isolation', 'created worktree violated filesystem isolation', observer.isolationViolations.join(' | '));
    }
    await stopRunDaemon(home, runDaemon, fail);
    runDaemon = null;

    const again = await reopenAndRead(home, app, setup, conf, result.artifacts.daemon_log);
    events = again.events.length >= observer.events.length ? again.events : observer.events;
    result.plan_usage_after = again.plan_usage;
    result.artifacts.events = path.join(workDir, 'events.json');
    fs.writeFileSync(result.artifacts.events, JSON.stringify(events));

    // When the request went in: the person's message to the Orchestrator, if the CLI could send one;
    // otherwise the person's `tamma run` that started the work.
    const timeline = readJsonl(mcpCfg.timeline_file);
    const reqInfo = findRequestAt(events, timeline, workflowId);
    const { chat, runCall, wfStart } = reqInfo;
    requestAt = reqInfo.requestAt;
    result.started_via = chat ? 'orchestrator_chat' : runCall ? 'tamma run' : wfStart ? `other (${wfStart.payload?.origin ?? '?'})` : null;
    if (result.started_via === 'tamma run') result.confounds.push('The CLI has no command for the project\'s Orchestrator chat, so the person started the work with `tamma run` (origin "direct"): no Orchestrator turn, no start proposal. Not directly comparable with UI runs, where the Orchestrator chooses and starts the work.');

    const metrics = collectMetrics(events, observer.turnMap, { workflowId, projectId, requestAt: requestAt ?? result.started_at, accounts: conf.accounts, pricing });
    result.ai = { ...metrics.ai, cost_note: 'Subscription accounts are not billed per token. cost_usd_est is what the tool reported for the turn, or else what the same tokens cost at API list price. A model with no price shows as unknown.' };
    result.app_side = metrics.app_side;
    result.internal_reviews = metrics.internal_reviews;
    result.event_counts = metrics.event_counts;
    result.role_fallbacks = roleFallbacks(events, { account: result.orchestrator.account, model: result.orchestrator.model });
    result.stage_models = stageModels(events);
    result.coding_models = codingModels({ stageModels: result.stage_models, ai: result.ai, orchestrator: result.orchestrator, setup: result.setup });
    result.all_roles_model = Boolean(args['all-roles-model']);
    result.engine_by_run = engineRecord(events, setup);
    result.engine_mismatch = result.engine_by_run.engine_mismatch;
    result.workflow = { id: workflowId, definition: finalStatus?.definition_id ?? null, final_status: finalStatus?.status ?? null, stages: (finalStatus?.stages || []).map((st) => ({ stage: st.stage_id, state: st.state, failure: st.failure ?? null })) };
    result.configuration.project_id = projectId;

    // ---- 5. the person's side: commands, needs, CLI gaps, timeline ---------------------------
    const judgments = readQuestionJudgments(judgmentsFile);
    result.question_judgments = judgments;
    result.artifacts.question_judgments = judgmentsFile;
    result.question_observation = { complete: true, driver: 'cli', observed_events: events.length, judged_questions: judgments.length };
    result.person_actions = cliPersonActions(timeline);
    result.needed_person = neededPersonFromEvents(events, { workflowId, projectId, task, runId: id, judgments, projectDir, worktreesDir: path.join(home, 'worktrees') }, timeline);
    result.needed_person.cross_check = { app_decisions_resolved: metrics.app_side.decisions_resolved, app_start_approvals: metrics.app_side.start_approvals, app_tool_approvals: metrics.app_side.tool_approval_requests, app_user_questions: metrics.app_side.user_questions };
    result.cli_gaps = reportedGaps(readJsonl(mcpCfg.gaps_file));
    result.cli_gap_signals = gapSignals(timeline);
    writeJson(timelineFile, buildCliTimeline({ runId: id, timeline, events, requestAt }));
    result.timeline_file = timelineFile;

    // ---- 6. what happened (refine classification using recorded stop time) ----------------------
    const exhausted = events.findLast((e) => e.type === 'PROVIDER_FAILOVER.CHAIN.EXHAUSTED' && e.payload?.chainId === 'desktop-orchestrator');
    const blocking = result.cli_gaps.filter((g) => g.blocking);
    classification = classifyCliRun({
      person,
      finalStatus,
      orchestratorDone: metrics.done,
      workflowId,
      exhausted: Boolean(exhausted),
      blockingGaps: blocking,
      deadlineMs,
      stoppedWaitingMs,
      hasRunnerError: result.failures.some((f) => f.stage === 'runner'),
    });
    result.orchestrator_done = classification.doneAfterStop || classification.timedOut
      ? { ...metrics.done, said_done: false, ...(metrics.done?.said_done ? { late_done_after_stop: true, late_done_at: metrics.done.at ?? null } : {}) }
      : metrics.done;
    const activeTime = computeActiveTaskTime({
      metrics,
      requestAt,
      stopMs: classification.stopMs ?? stoppedWaitingMs,
      endedSeen,
      timedOut: classification.timedOut,
      doneAfterStop: classification.doneAfterStop,
    });
    result.timeline = { ...metrics.timeline, person_started_at: new Date(startedMs).toISOString(), person_finished_at: person.finish?.at ?? null, request_sent_after_s: requestAt ? Number(((Date.parse(requestAt) - startedMs) / 1000).toFixed(1)) : null, wall_time_measured_to: activeTime.measured_to };
    result.wall_time_s = activeTime.wall_time_s;
    if (person.quota_refused) fail('person_quota', "the person agent's Claude account is out of usage; the person never acted (config/ui-driver.json person.env picks the account)", `${person.account_folder}: ${person.quota_refused.type ?? ''} limit, ${person.quota_refused.reason ?? ''}, resets ${person.quota_refused.resets_at ?? '?'}`);
    if (!requestAt && !person.quota_refused) fail('request', 'the person never sent the request (no Orchestrator message, no `tamma run`)', person.finish?.summary ?? person.sessions.at(-1)?.last_text ?? '');
    if (exhausted && !workflowId) fail('quota', "the orchestrator's account is out of usage; the app suspended its turn", String(exhausted.payload?.detail ?? '').slice(0, 600));
    if (classification.timedOut && !timeoutFailureRecorded) {
      fail('timeout', `not finished after ${policy.limits.run_timeout_minutes} minutes (${classification.timeoutSource})`, person.finish?.summary ?? person.sessions.at(-1)?.last_text ?? '');
    } else if (!classification.timedOut && !person.finish && !person.quota_refused) {
      fail('person', `the person's session ended without finish${person.stopped_by_runner ? ` (${person.stopped_by_runner})` : ''}`, person.sessions.at(-1)?.last_text ?? '');
    }
    if (person.finish?.outcome === 'gave_up') fail('escalation', 'the person gave up (the run could not go on)', person.finish.summary);
    if (blocking.length) fail('cli_gap', `the person hit ${blocking.length} CLI gap(s) that stopped the work`, blocking.map((g) => `${g.step}: ${g.missing}`).join(' | '));
    if (finalStatus && finalStatus.status !== 'completed') {
      const failedStage = (finalStatus.stages || []).find((st) => st.failure || st.state === 'failed');
      fail('workflow', `the work ended as "${finalStatus.status}"`, JSON.stringify(failedStage?.failure ?? finalStatus.escalation ?? failedStage ?? {}).slice(0, 1200));
    }
    result.outcome = classification.outcome;
    result.end_reason = classification.end_reason;
  } catch (e) {
    fail('runner', 'the runner hit an error', e.stack || e);
    classification = preserveClassificationOnError({ classification, person, result, deadlineMs, stoppedWaitingMs });
  } finally {
    if (answerServer) await answerServer.close().catch(() => {});
    if (observer && !observer.stopped) await observer.stop().catch(() => {});
    if (runDaemon) await stopRunDaemon(home, runDaemon, fail).catch(() => {});
    result.leftover_processes_stopped = await stopStrays([workDir, home, path.dirname(projectDir)]).catch(() => []);
    if (result.setup.backend_version) result.setup.backend_version.after = brainVersion();
    if (seatKind) result.setup.seat_returned = finishTestSeat(home, seatKind);
    if (result.setup.jev_key) result.setup.jev_key_removed = removeRunJevKey(home);
  }

  // ---- the kit's own mechanical checks, and the judges (unchanged from the other drivers) -------
  if (baseline) {
    const why = reattachMain(projectDir);
    if (why) fail('runner', 'could not check main out again after the run', why);
    try {
      const evaluation = evaluate(task, projectDir, baseline, workDir);
      result.kit_checks = {
        pass: evaluation.done_correct,
        acceptance: evaluation.acceptance_counts,
        ...(evaluation.ambiguity_checks ? { ambiguity: evaluation.ambiguity_checks } : {}),
        checks: evaluation.checks,
        _about: 'Mechanical checks by the kit on what is committed on main: merged, npm test, lint, hidden acceptance tests, task guards. A reference next to the judges, not a replacement for them.',
      };
      const ambSummary = summarizeRunAmbiguity({
        task,
        neededPersonList: result.needed_person?.list ?? [],
        ambiguityChecks: evaluation.ambiguity_checks,
        hasEvidence: hasQuestionObservationEvidence(result),
      });
      result.asked_before_building = ambSummary.asked_before_building;
      if (ambSummary.ambiguity) result.ambiguity = ambSummary.ambiguity;
      else delete result.ambiguity;
      result.scope_notes = evaluation.scope_notes;
      result.quality_checks = evaluation.quality ?? null;
      result.diff = evaluation.diff;
      result.project = { ...result.project, main_sha: evaluation.main_sha, changed_main: evaluation.merged, leftovers: evaluation.leftovers, tests_after: evaluation.npm_test_counts };
      const testsCheck = evaluation.checks.find((c) => c.id === 'npm_test_on_main');
      result.verdicts = judgeRun({
        task,
        projectDir,
        baseline,
        judges: roles.judges,
        workDir,
        enabled: JUDGE && Boolean(workflowId),
        orchestratorSaidDone: result.orchestrator_done.said_done,
        kit: { tests_pass: testsCheck ? testsCheck.ok : null, checks_pass: evaluation.done_correct },
      });
      if (result.orchestrator_done.said_done && !evaluation.done_correct) {
        const failed = evaluation.checks.filter((c) => !c.ok);
        fail('done', `the orchestrator said done, but the kit's checks fail: ${failed.map((c) => c.id).join(', ')}`, failed.map((c) => `${c.id}: ${c.detail}`).join(' | ').slice(0, 1500));
      }
      for (const name of result.verdicts.false_done_according_to || []) fail('done', `false "done" according to judge ${name}`, result.verdicts.judges[name].reasons.slice(0, 800));
    } catch (e) {
      fail('judge', 'checking the outcome failed', e.stack || e);
    }
  }
  Object.assign(result, slowRecord({ limits, wallTimeS: result.wall_time_s, ceilingReached: Boolean(classification?.ceilingReached) }));
  if (result.too_slow) fail('too_slow', tooSlowReason(result));
  result.ended_at = nowIso();
  const totalElapsedS = Number((Math.max(0, Date.parse(result.ended_at) - Date.parse(result.started_at)) / 1000).toFixed(1));
  result.active_task_time_s = result.wall_time_s;
  result.time_limit_s = timeLimitS;
  result.total_elapsed_s = totalElapsedS;
  result.timing = {
    active_task_time_s: result.wall_time_s,
    on_time_limit_s: onTimeLimitS,
    ceiling_s: timeLimitS,
    time_limit_s: timeLimitS,
    total_elapsed_s: totalElapsedS,
  };
  result.coding_models ??= codingModels({ stageModels: result.stage_models, ai: result.ai, orchestrator: result.orchestrator, setup: result.setup });
  writeJson(resultFile, result);
  const t = result.ai?.totals;
  const codingSummary = formatCodingModels(result.coding_models);
  log(`  orchestrator said done: ${result.orchestrator_done.said_done ? 'yes' : `no (${result.outcome})`} | kit checks: ${result.kit_checks.pass ? 'pass' : 'FAIL'} | on time (${result.on_time_limit_minutes} min): ${result.too_slow ? 'NO, too slow: counts as failed' : 'yes'} | judges: ${Object.entries(result.verdicts?.judges || {}).map(([nm, j]) => `${nm}=${j.status === 'judged' ? `${j.task_done ? 'done' : 'NOT done'}/${j.quality}` : j.status}`).join(', ') || '–'}`);
  log(`  orchestrator: ${result.orchestrator.account}/${result.orchestrator.model} | coding: ${codingSummary} | request → done: ${result.wall_time_s ?? '–'}s | started via: ${result.started_via ?? '–'} | AI turns: ${t?.turns ?? '–'} | cost est: ${t?.cost_usd_est ?? '–'} | needed the person: ${result.needed_person.total} | person actions: ${result.person_actions?.count ?? '–'} | CLI gaps: ${result.cli_gaps.length}`);
  log(`  timeline: ${result.timeline_file ?? '(none)'}\n  results: ${resultFile}`);
  return { id, result };
}

/** Start the person's MCP server, list its tools and run `tamma status` through it. No AI. */
async function mcpSelfTest({ home, workDir, projectDir }) {
  const { spawn } = await import('node:child_process');
  const cfgFile = path.join(workDir, 'check-person-mcp.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ cli: app.cli, home, env: cleanEnv(home), cwd: projectDir, out_dir: path.join(workDir, 'check-cli-out'), timeline_file: path.join(workDir, 'check-timeline.jsonl'), gaps_file: path.join(workDir, 'check-gaps.jsonl'), finish_file: path.join(workDir, 'check-finish.json'), project_dir: projectDir, deadline_ms: Date.now() + 600000, wait_max_s: 5, output_max_chars: 4000, command_timeout_s: 60 }));
  const child = spawn(process.execPath, [path.join(KIT_DIR, 'runner', 'lib', 'cli', 'person-mcp.mjs')], { env: cleanEnv(home, { CLI_PERSON_CONFIG: cfgFile }), stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const replies = new Map();
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const m = JSON.parse(line);
        if (m.id !== undefined) replies.set(m.id, m);
      } catch { /* partial */ }
    }
  });
  const ask = async (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const end = Date.now() + 90000;
    while (!replies.has(id) && Date.now() < end) await sleep(100);
    return replies.get(id) ?? null;
  };
  try {
    const init = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '0' } });
    const list = await ask(2, 'tools/list', {});
    const st = await ask(3, 'tools/call', { name: 'tamma', arguments: { args: ['status'] } });
    const refused = await ask(4, 'tools/call', { name: 'tamma', arguments: { args: ['desktop'] } });
    const tools = (list?.result?.tools || []).map((t) => t.name);
    const stText = st?.result?.content?.[0]?.text ?? '';
    return { ok: Boolean(init?.result) && tools.includes('tamma'), server: SERVER_NAME, tools, status_ok: !st?.result?.isError && /"running":true/.test(stText), refusal_ok: Boolean(refused?.result?.isError) };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

/** Stop the run's own tammad (the person's background service), and make sure it is gone. */
async function stopRunDaemon(home, daemon, fail = () => {}) {
  const c = await DaemonClient.connect(home, { timeoutMs: 5000 }).catch(() => null);
  await stopDaemon(daemon, c);
  const end = Date.now() + 15000;
  while (daemon.isRunning() && Date.now() < end) await sleep(250);
  if (daemon.isRunning()) {
    daemon.child.kill('SIGKILL');
    fail('runner', "the run's tammad did not stop when asked; the runner stopped it", `pid ${daemon.child.pid}`);
  }
  await waitFolderFree(home);
}

async function waitFolderFree(home) {
  const deadline = Date.now() + 20000;
  while (fs.existsSync(path.join(home, 'daemon.sock')) && Date.now() < deadline) await sleep(250);
}

/** Start the daemon on the finished data folder once more (no AI): the full log and plan usage. */
async function reopenAndRead(home, appInfo, setupObj, conf, logFile) {
  await waitFolderFree(home);
  const d = await startDaemon({ tammadBin: appInfo.tammad, home, logFile, env: cleanEnv(home), extraArgs: daemonArgs(setupObj), allowExisting: true });
  const c = await DaemonClient.connect(home);
  try {
    const events = await replayAll(c);
    const plan_usage = await planUsage(c, conf);
    return { events, plan_usage };
  } finally {
    await stopDaemon(d, c);
  }
}

/** Each account's plan usage as the app reads it (percent of the plan window). No AI call. */
async function planUsage(client, conf) {
  const out = [];
  for (const a of conf.accounts) {
    const r = await client.tryCall('provider.quota.probe', { instance_id: a.account }, { timeoutMs: 60000 });
    const snap = await client.tryCall('provider.quota.snapshot', { instance_id: a.account });
    const acct = snap.ok ? (snap.result.accounts || []).find((x) => x.instance_id === a.account) : null;
    out.push({ account: a.account, probed: r.ok, error: r.ok ? null : r.error, live_pct: acct?.live?.pct ?? null, resets_at: acct?.live?.resetsAt ?? null, status: acct?.status ?? null });
  }
  return out;
}

// ---- the batch ------------------------------------------------------------------------------
log(`Tamma Desktop benchmark (CLI driver) — setup ${setup.id} (${setup.label}), orchestrator ${roles.orchestrator.account}/${orchestratorModel}`);
log(`app ${app.version}, tamma CLI ${app.cli_version} at ${mask(app.cli)}; person agent ${ui.person.model}; tasks ${taskIds.join(',')}; runs ${runNumbers.join(',')}; ${CHECK ? 'CHECK ONLY (no AI calls)' : `REAL RUNS${JUDGE ? ' + judging' : ''}`}`);
if (!CHECK && setups.hold?.active) {
  console.error(`\nReal runs are on hold: ${setups.hold.reason}`);
  process.exit(6);
}
if (!CHECK && !args.yes) {
  console.error('\nThis will spend AI usage (the app\'s accounts and the person agent). Re-run with --yes, or use --check.');
  process.exit(4);
}
const queue = CHECK ? [{ taskId: taskIds[0], n: runNumbers[0] }] : runNumbers.flatMap((n) => taskIds.map((taskId) => ({ taskId, n })));
let exitCode = 0;
let notDoneInARow = 0;
for (const item of queue) {
  const r = await oneRun(item);
  if (r.setupProblem) {
    exitCode = 2;
    break;
  }
  if (r.skipped || r.checked) continue;
  if (r.result.failures?.some((f) => f.stage === 'quota' || f.stage === 'person_quota')) {
    exitCode = 6;
    break;
  }
  notDoneInARow = r.result.orchestrator_done.said_done ? 0 : notDoneInARow + 1;
  if (notDoneInARow >= policy.limits.stop_batch_after_unfinished_runs) {
    log(`\nStopped early: ${notDoneInARow} runs in a row did not reach "done".`);
    exitCode = 5;
    break;
  }
}
dropOwnerJevKey();
if (!CHECK && fs.existsSync(resultsDir) && fs.readdirSync(resultsDir).some((f) => /^s\d+__.*\.json$/.test(f) && !f.endsWith('.timeline.json'))) {
  const s = exec(process.execPath, [path.join(KIT_DIR, 'runner', 'summarize.mjs'), '--dir', resultsDir]);
  log(`\n${(s.stderr || s.stdout).trim()}`);
}
process.exitCode = exitCode;
if (CHECK) process.exit(exitCode);
