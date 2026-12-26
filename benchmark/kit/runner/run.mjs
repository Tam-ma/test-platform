#!/usr/bin/env node
// Tamma Desktop benchmark runner.
//
//   node runner/run.mjs --setup 1 --orchestrator-model claude-opus-5-5 --yes          # 3 tasks x 3 runs
//   node runner/run.mjs --setup 1 --orchestrator-model claude-opus-5-5 --yes --judge  # and judge each run
//   node runner/run.mjs --setup 1 --dry-run                                           # NO AI calls
//   node runner/run.mjs --check                                                       # accounts and ranking only, NO AI calls
//
// One run = a fresh copy of a demo project + a fresh app data folder + one task message to the
// orchestrator, which then works the way the app works in that setup until it says "done", fails
// or gives up. The runner only answers what the app asks the person. One results file per run:
//   <BENCH_ROOT>/results/s<setup>__orch-<orchestrator model>__task-<task>__run-<n>.json
//
// Real runs spend AI usage on the accounts of the ranking. --dry-run and --check never do.
import { appVersionCheck } from './lib/app-version.mjs';
import './lib/scrub-startup.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, mask, nowIso, parseArgs, readJson, run as exec, runId, writeJson } from './lib/util.mjs';
import { cleanEnv, resolveApp } from './lib/app.mjs';
import { appTextLine, checkAppTexts } from './lib/app-text-check.mjs';
import { resolveLimits, slowRecord, tooSlowReason } from './lib/limits.mjs';
import { DaemonClient, replayAll, startDaemon, stopDaemon } from './lib/daemon.mjs';
import { loadTask, prepareProject, reattachMain, testsVersion } from './lib/project.mjs';
import { engineRecord } from './lib/engine.mjs';
import { configure, rankingId, resolveRoles } from './lib/configure.mjs';
import { applySetup, cliVersion, prepareTestSeat, finishTestSeat, seatHome, seatKindFor, removeRunJevKey, daemonArgs, findSetup, initUnattended, jevCallsRecord, jevContextRecord, jevPointsProblem, loadThresholds, jevRunParam, loadSetups, unattended, unattendedSetup, unmetNeeds, dropOwnerJevKey } from './lib/setups.mjs';
import { drive } from './lib/drive.mjs';
import { collectMetrics, loadPricing } from './lib/metrics.mjs';
import { codingModels, formatCodingModels, roleFallbacks, stageModels } from './lib/role-fallbacks.mjs';
import { evaluate } from './lib/evaluate.mjs';
import { answersVersion, hasQuestionObservationEvidence, reconcileDaemonEscalations, summarizeRunAmbiguity } from './lib/ambiguity.mjs';
import { assertRunIsolation } from './lib/isolation.mjs';
import { judgeRun } from './lib/judges.mjs';
import { makeFixture } from './dryrun/fixture.mjs';

const args = parseArgs(process.argv.slice(2));
if (args.help || args.h) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 15).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

// --driver daemon (default): the runner answers through the daemon socket, as below.
// --driver ui: a person agent uses the Tamma Desktop window itself (runner/run-ui.mjs).
// --driver person (or --setup 0): setup 0, plain Claude Code with the same simulated person (runner/run-claude-code.mjs).
// --driver cli: the UI driver's person agent, using only the `tamma` command-line tool (runner/run-cli.mjs).
const DRIVER = String(args.driver ?? (String(args.setup) === '0' ? 'person' : 'daemon'));
if (!['daemon', 'ui', 'person', 'cli'].includes(DRIVER)) {
  console.error(`unknown --driver "${DRIVER}" (daemon, ui, cli or person)`);
  process.exit(2);
}
if (DRIVER === 'person') {
  await import('./run-claude-code.mjs');
  process.exit(process.exitCode ?? 0);
}
if (DRIVER === 'ui') {
  await import('./run-ui.mjs');
  process.exit(process.exitCode ?? 0);
}
if (DRIVER === 'cli') {
  await import('./run-cli.mjs');
  process.exit(process.exitCode ?? 0);
}

const DRY = Boolean(args['dry-run']);
const CHECK = Boolean(args.check);
const JUDGE = Boolean(args.judge) && !DRY;
const VARIANT = DRY && args.variant ? String(args.variant) : null; // dry runs only
const setups = loadSetups(args.setups);
const policy = readJson(args.policy || path.join(KIT_DIR, 'config', 'policy.json'));
// Two limits per task (runner/lib/limits.mjs): the on-time limit (work that takes longer is too
// slow, a failure, even when correct) and the ceiling (where the kit stops waiting). Kept here as
// policy.json has them, because policy.limits.run_timeout_minutes is set per task below.
const POLICY_LIMITS = { on_time_minutes: policy.limits.on_time_minutes, run_timeout_minutes: policy.limits.run_timeout_minutes, beat_minutes: policy.limits.beat_minutes };
const roles = resolveRoles(readJson(args.roles || path.join(KIT_DIR, 'config', 'roles.json')), args);
// Dry runs use their own two-account ranking: the stand-in can only play Claude Code and Codex.
const rankingFile = args.ranking || (DRY ? path.join(KIT_DIR, 'runner', 'dryrun', 'ranking.dry.json') : path.join(KIT_DIR, 'config', 'ranking.json'));
const ranking = readJson(rankingFile);
const setup = findSetup(setups, args.setup ?? 1);
// Which of the benchmark's test seats this setup signs in with (null: no Tamma AI).
const seatKind = seatKindFor(setup);
const orchestratorModel = roles.orchestrator.model;
const taskIds = String(args.tasks ?? args.task ?? setups.tasks.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
const runNumbers = args.run ? [Number(args.run)] : Array.from({ length: Number(args.runs ?? setups.runs_per_task) }, (_, i) => i + 1);
const resultsDir = path.join(BENCH_ROOT, DRY ? (VARIANT ? path.join('results-dry-variants', VARIANT) : 'results-dry') : 'results');
const workRoot = path.join(BENCH_ROOT, DRY ? 'work-dry' : 'work');
const projectsRoot = path.join(BENCH_ROOT, DRY ? 'projects-dry' : 'projects');
const log = (...a) => console.log(...a);

if (policy.automation_level !== setups.automation_level) {
  console.error(`config/policy.json and config/setups.json disagree on the automation level (${policy.automation_level} vs ${setups.automation_level}).`);
  process.exit(2);
}
// Dry-run variants, each kept in its own results folder:
//   false-done          the stand-in author makes a wrong change that the project's own tests accept
//   two-review-rounds   the app's reviewer asks for a change before approving
const VARIANTS = ['false-done', 'two-review-rounds'];
if (VARIANT && !VARIANTS.includes(VARIANT)) {
  console.error(`unknown --variant "${VARIANT}" (one of: ${VARIANTS.join(', ')})`);
  process.exit(2);
}
const DRY_REVIEW_ROUNDS = VARIANT === 'two-review-rounds' ? 2 : 1;

// ---- can this setup run at all? --------------------------------------------------------------
// Dry runs check the runner for every setup: needs that only a real run depends on (seat,
// Lite, Brain, the Jev key and fitted thresholds) are recorded in the results, not enforced.
const unmet = unmetNeeds(setups, setup, { driver: 'daemon' });
if (unmet.length > 0 && DRY) {
  console.log(`Setup ${setup.id} could not run for real yet (${unmet.map((u) => u.need).join(', ')}); a dry run checks the runner anyway.`);
} else if (unmet.length > 0) {
  console.error(`Setup ${setup.id} (${setup.label}) cannot run yet. Missing:`);
  for (const u of unmet) console.error(`  - ${u.need}: ${u.why}`);
  console.error('See SETUPS.md for the full checklist.');
  process.exit(3);
}

const app = resolveApp(args.app);
app.cli_version = cliVersion(app.cli);
// The run expects the version of the app it runs (bundle and `tamma` tool one release), or the one
// pinned with --app-version / BENCH_APP_VERSION (lib/app-version.mjs).
const versionCheck = appVersionCheck(app, { pin: args['app-version'] ?? process.env.BENCH_APP_VERSION ?? null, writtenFor: setups.app_version ?? null });
if (!versionCheck.ok) {
  console.error(versionCheck.error);
  process.exit(2);
}
if (versionCheck.note) console.log(`note: ${versionCheck.note}`);
const WANT_VERSION = versionCheck.want;
// Jev setups: the thresholds file may only name points this app version accepts.
if (setup.jev) {
  const t = loadThresholds({ dry: DRY });
  const bad = t.ok ? jevPointsProblem(t.data, app.version) : null;
  if (bad) {
    console.error(`Setup ${setup.id} (${setup.label}) cannot start: ${bad}. (${t.file})`);
    process.exit(2);
  }
}
const pricing = loadPricing();

async function oneRun({ taskId, n }) {
  const task = loadTask(taskId);
  const limits = resolveLimits({ policy: { limits: POLICY_LIMITS }, task, override: args['timeout-minutes'] });
  // The kit stops waiting at the ceiling; the rest of the kit reads it from policy.limits.run_timeout_minutes.
  policy.limits.run_timeout_minutes = limits.ceiling_minutes;
  const id = runId({ setup: setup.id, orchestratorModel, task: task.id, run: n });
  const resultFile = path.join(resultsDir, `${id}.json`);
  // The id the app records the run under (orc.chat run_id; decision.jev_calls; usage rows).
  const runKey = `bench-s${setup.id}${task.id}${n}-${Date.now().toString(36)}`;
  const jevParam = jevRunParam(setup, { dry: DRY });
  if (fs.existsSync(resultFile) && !CHECK) {
    log(`- ${id}: results file exists, skipped`);
    return { id, skipped: true, result: readJson(resultFile) };
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  const workDir = path.join(workRoot, `${id}${VARIANT ? `__${VARIANT}` : ''}__${stamp}`);
  // The data folder holds a socket, and socket paths are limited to 104 bytes on macOS, so it
  // gets a short path of its own. The results file records which folder belonged to which run.
  const runFolder = path.join(BENCH_ROOT, 'h', `${DRY ? 'd' : CHECK ? 'c' : 'r'}${setup.id}${task.id}${n}-${Date.now().toString(36)}`);
  // A Tamma AI run uses the test seat's own folder (its sign-in is in the keychain, scoped to that
  // path); finishTestSeat() moves it to runFolder when the run ends, so runFolder is the record.
  const home = seatKind && !DRY ? seatHome(seatKind) : runFolder;
  const projectDir = path.join(projectsRoot, `${id}${VARIANT ? `__${VARIANT}` : ''}__${stamp}`, task.project);
  const frozenTaskDirs = [task?.dir ? path.dirname(task.dir) : null].filter(Boolean);
  const isolation = assertRunIsolation({
    projectDir,
    artifactDir: workDir,
    kitDir: KIT_DIR,
    frozenTaskDirs,
    worktreeDirs: [path.join(home, 'worktrees')],
    extraProtectedDirs: [resultsDir],
  });
  fs.mkdirSync(workDir, { recursive: true });
  log(`\n=== ${id}${DRY ? `  [DRY RUN${VARIANT ? `, variant ${VARIANT}` : ''}, no AI calls]` : CHECK ? '  [CHECK ONLY, no AI calls]' : ''}`);
  log(`  work folder: ${workDir}`);

  const result = {
    schema: 'tamma-benchmark-run/2',
    run_id: id,
    dry_run: DRY,
    ...(VARIANT ? { dry_variant: VARIANT } : {}),
    setup: { id: setup.id, label: setup.label, tamma_ai: setup.tamma_ai, jev: setup.jev, jev_context: jevContextRecord(setup, jevParam), workflows: setup.workflows, ...(DRY && unmet.length ? { real_run_blocked_by: unmet.map((u) => u.need) } : {}) },
    orchestrator: { account: roles.orchestrator.account, model: roles.orchestrator.model, provider: ranking.accounts.find((a) => a.account === roles.orchestrator.account)?.driver ?? null },
    ranking: { id: rankingId(ranking), file: path.relative(KIT_DIR, rankingFile), taken_at: ranking.taken_at ?? null, taken_from: ranking.taken_from ?? null, saved_orders: (ranking.chains || []).length, accounts: ranking.accounts.map((a) => a.account) },
    judges: (roles.judges || []).map((j) => ({ name: j.name, model: j.model, tool: j.cli, account_folder: mask(String(j.env?.CLAUDE_CONFIG_DIR ?? '(tool default)')) })),
    automation_level: null,
    task: { id: task.id, slug: task.slug, answers_version: answersVersion(task), tests_version: testsVersion(task), kind: task.kind, project: task.project, title: task.title, request: task.request },
    run_index: n,
    app: { version: app.version, cli_version: app.cli_version, version_from: versionCheck.from, kit_written_for: setups.app_version ?? null, build: app.build, ...(app.local_build ? { local_build: app.local_build } : {}), path: app.path, tammad_sha256: app.tammad_sha256, cli_sha256: app.cli_sha256, driven_through: app.driven_through },
    run_key: runKey,
    jev: null,
    policy: { file: path.basename(args.policy || 'config/policy.json'), preset_project_commands: policy.preset_project_commands.enabled, run_timeout_minutes: policy.limits.run_timeout_minutes, on_time_minutes: limits.on_time_minutes, limits_from: limits.source },
    started_at: nowIso(),
    ended_at: null,
    outcome: 'not_started',
    orchestrator_done: { said_done: false, signal: null, at: null, verdict: null },
    verdicts: null,
    kit_checks: { pass: false, checks: [] },
    wall_time_s: null,
    on_time_limit_minutes: limits.on_time_minutes,
    ceiling_minutes: limits.ceiling_minutes,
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
    isolation,
    artifacts: { work_dir: workDir, data_folder: runFolder, ...(home !== runFolder ? { data_folder_during_run: home } : {}), project_dir: projectDir, events: null, daemon_log: path.join(workDir, 'tammad.log') },
  };

  let daemon = null;
  let client = null;
  let baseline = null;
  let driven = null;
  let fixture = null;
  let setupProblem = null;
  try {
    baseline = prepareProject(task, projectDir);
    result.project = { baseline_sha: baseline.sha, baseline_npm_test: baseline.npm_test, baseline_npm_lint: baseline.npm_lint, baseline_tests: baseline.npm_test_counts, remotes: 'none' };
    if (DRY) {
      // v0.1.22 without Tamma Desktop: a start that names a test or lint command waits for a
      // start approval only Desktop may give, and the work cannot run without a test command.
      // The stand-in orchestrator therefore starts without commands, and the dry project gets
      // them from an untracked, git-excluded .tamma/local.toml (the per-machine layer; dry runs only; real runs never
      // touch the project). Recorded per run.
      fs.mkdirSync(path.join(projectDir, '.tamma'), { recursive: true });
      fs.writeFileSync(path.join(projectDir, '.tamma', 'local.toml'), '[project]\ntest_command = ["npm", "test"]\nlint_command = ["npm", "run", "lint"]\n');
      fs.appendFileSync(path.join(projectDir, '.git', 'info', 'exclude'), '\n.tamma/\n');
      result.dry_notes = ['The stand-in orchestrator started the work without test/lint commands, and the dry project had them in an untracked .tamma/local.toml: in v0.1.22 only Tamma Desktop can approve a start that names commands (orc.approve_start).'];
    }

    // Since v0.1.22 (#220) the whole data folder is set up without Tamma Desktop: `tamma
    // unattended init` before the daemon starts, then the setup commands while setup is open
    // (before the first agent seals the folder). The daemon is started once, with no Desktop
    // session, and the runner talks to it as a plain local client.
    const daemonEnv = cleanEnv(home);
    const appText = checkAppTexts({ tammad: app.tammad, task, detailFile: path.join(workDir, 'app-text-check.json') });
    result.app_text_check = { ok: appText.ok, places: appText.places, prompts_read: appText.prompts_read };
    log(`  app texts: ${appTextLine(appText)}`);
    if (appText.ok === false) throw Object.assign(new Error(appText.problems.join('; ')), { setupProblem: true });
    if (jevParam?.error) throw new Error(`Jev thresholds: ${jevParam.error}`);
    // Tamma AI setups: the benchmark's own test seat (paid or free). The run gets the seat folder,
    // fresh from its pristine copy; finishTestSeat() moves it to runFolder when the run ends.
    if (seatKind && !DRY) {
      const seat = prepareTestSeat(home, seatKind, runFolder);
      result.setup.seat = seat.record.seat;
      result.setup.test_seat = true;
      result.setup.seat_run = seat.record;
      if (!seat.ok) throw Object.assign(new Error(seat.problem), { setupProblem: true });
    }
    const init = initUnattended({ cli: app.cli, home, env: daemonEnv, seatKind: seatKind && !DRY ? seatKind : null });
    if (!init.ok) throw new Error(`could not prepare the data folder: ${init.problem}`);
    // A test seat's folder holds its settings (tamma.db) from enrolment: fresh from its pristine copy.
    const daemonSandbox = { kitDir: KIT_DIR, artifactDir: workDir, frozenTaskDirs, extraProtectedDirs: [resultsDir] };
    daemon = await startDaemon({ tammadBin: app.tammad, home, logFile: result.artifacts.daemon_log, env: daemonEnv, extraArgs: daemonArgs(setup), allowExisting: home !== runFolder, sandbox: daemonSandbox });
    if (daemon.sandbox) result.isolation.daemon_sandbox = daemon.sandbox;
    client = await DaemonClient.connect(home);
    result.app.daemon = { version: client.hello?.server?.version ?? null, protocol: client.hello?.protocol ?? null, user_session_verified: client.hello?.user_session_verified ?? null, session: 'none (plain local client in an unattended data folder)' };
    const prep = unattendedSetup({ cli: app.cli, env: daemonEnv, setup, level: policy.automation_level, dry: DRY, workDir });
    if (prep.jev_key) result.setup.jev_key = prep.jev_key;
    const prepared = { steps: [...init.steps, ...prep.steps], problems: prep.problems, skipped: prep.skipped };
    const cliStep = (sub, flags = []) => {
      const st = unattended(app.cli, daemonEnv, sub, flags);
      prepared.steps.push(st);
      return st;
    };

    // Keep dry-run fixture inside `home` (NOT `workDir`), because `workDir` is denied to the sandboxed daemon.
    if (DRY) fixture = makeFixture(path.join(home, 'dry-fixture'), { task, policy, reviewRounds: DRY_REVIEW_ROUNDS, falseDone: VARIANT === 'false-done' });
    const conf = await configure(client, { roles, ranking, policy, projectDir, fixture, unattended: cliStep, acceptPartialRanking: Boolean(args['accept-partial-ranking']), appVersion: app.version, allRolesModel: Boolean(args['all-roles-model']) });
    if (fixture && conf.project_id) fixture.writeScript(conf.project_id);
    result.configuration = conf;
    result.automation_level = conf.automation_level;
    result.confounds.push(...conf.confounds);
    result.setup_record = await applySetup(client, setup, prepared, { dry: DRY });
    const problems = [...conf.problems, ...result.setup_record.problems];
    log(`  automation level ${conf.automation_level}; ranking ${result.ranking.id}; accounts: ${conf.accounts.map((a) => `${a.account} (${a.refused ? 'REFUSED' : a.signed_in})`).join(', ')}`);
    log(`  orchestrator -> ${roles.orchestrator.account} / ${roles.orchestrator.model} (set by the benchmark)`);
    for (const r of conf.role_picks.filter((x) => x.role !== 'orchestrator')) {
      log(`  ${r.role.padEnd(12)} -> ${r.first_choice ? `${r.first_choice.account} / ${r.first_choice.model}` : r.error}   (the app's choice; ranking: ${r.ranking.map((x) => x.account).join(' > ') || '–'})${r.role === 'reviewer' ? "  [at run time the app skips the coder's account for reviews]" : ''}`);
    }
    log(`  Tamma AI: ${result.setup_record.app_reports?.tamma_ai_enabled ? 'on' : 'off'} (${result.setup_record.app_reports?.mode ?? '?'}); Jev: ${setup.jev ? `act mode, context ${jevParam?.param?.context_mode}, thresholds ${jevParam?.source?.stand_in ? 'stand-in (dry run)' : jevParam?.source?.sha256}` : 'off'}`);
    log(`  unattended setup: ${prepared.steps.map((x) => `${x.command.replace('tamma unattended ', '')} ${x.ok ? 'ok' : `exit ${x.exit}`}`).join(', ')}${prepared.skipped.length ? `; skipped in the dry run: ${prepared.skipped.map((x) => x.command.replace('tamma unattended ', '')).join(', ')}` : ''}`);

    if (problems.length > 0) {
      setupProblem = problems;
    } else if (!CHECK) {
      if (!DRY) result.plan_usage_before = await planUsage(client, conf);
      const answer = (approvalId, allow, reason) => {
        const st = unattended(app.cli, daemonEnv, 'approvals answer', [approvalId, allow ? 'allow' : 'deny', ...(reason ? ['-m', reason] : [])]);
        return { ok: st.ok, error: st.ok ? null : `exit ${st.exit} (${st.meaning}) ${st.output}`, via: 'tamma unattended approvals answer' };
      };
      const daemonPersonCfg = !DRY ? readJson(path.join(KIT_DIR, 'config', 'ui-driver.json')).person : null;
      const judgmentsFile = path.join(workDir, 'question-judgments.jsonl');
      driven = await drive(client, {
        task,
        conf,
        policy,
        projectDir,
        baselineSha: baseline.sha,
        home,
        workDir,
        extraProtectedDirs: [resultsDir],
        runId: id,
        runKey,
        jev: jevParam?.param ?? null,
        personCfg: daemonPersonCfg,
        judgmentsFile,
        answerApproval: answer,
        log,
      });
      const stoppedWaitingMs = Date.now();
      if (!DRY) result.plan_usage_after = await planUsage(client, conf);

      // Every Jev call of the run (also `tamma ai run jev-calls <run_key>`).
      if (setup.jev) {
        const calls = await client.tryCall('decision.jev_calls', { run_id: runKey });
        result.jev = calls.ok ? jevCallsRecord(calls.result, jevParam?.param) : { error: calls.error };
        result.setup.jev_context.read_back = result.jev.settings_recorded_by_app ?? null;
        result.setup.jev_context.applied = result.jev.settings_match ? 'run_param' : 'not_applied';
      }
      const events = await replayAll(client);
      driven.escalations = reconcileDaemonEscalations(driven.escalations, events, {
        projectId: conf.project_id,
        workflowId: driven.workflow_id,
        projectDir,
        worktreesDir: path.join(home, 'worktrees'),
      });
      const turnList = await client.tryCall('provider.turn.list', {});
      const turnMap = { ...driven.turn_map };
      for (const t of turnList.ok ? turnList.result.turns || [] : []) turnMap[t.turn_id] = { sub_thread_id: t.sub_thread_id ?? null, workflow_id: t.workflow_id };
      result.artifacts.events = path.join(workDir, 'events.json');
      fs.writeFileSync(result.artifacts.events, JSON.stringify(events));
      const metrics = collectMetrics(events, turnMap, { workflowId: driven.workflow_id, projectId: conf.project_id, requestAt: driven.request_at, accounts: conf.accounts, pricing });
      result.ai = { ...metrics.ai, cost_note: 'Subscription accounts are not billed per token. cost_usd_est is what the tool reported for the turn, or else what the same tokens cost at API list price. A model with no price shows as unknown.' };
      result.orchestrator_done = metrics.done;
      result.timeline = { ...metrics.timeline, runner_answer_latency_s: Number((driven.decision_latency_ms / 1000).toFixed(1)) };
      result.wall_time_s = metrics.timeline.request_to_done_s;
      result.timeline.wall_time_measured_to = result.wall_time_s === null ? null : 'done';
      // Not done: the time from the request until the kit stopped waiting.
      if (result.wall_time_s === null && driven.request_at) {
        result.wall_time_s = Number((Math.max(0, stoppedWaitingMs - Date.parse(driven.request_at)) / 1000).toFixed(1));
        result.timeline.wall_time_measured_to = 'kit_stopped_waiting';
      }
      result.refused_start_calls = driven.refused_start_calls;
      result.app_side = metrics.app_side;
      result.internal_reviews = metrics.internal_reviews;
      result.event_counts = metrics.event_counts;
      result.role_fallbacks = roleFallbacks(events, { account: result.orchestrator.account, model: result.orchestrator.model });
      result.stage_models = stageModels(events);
      result.coding_models = codingModels({ stageModels: result.stage_models, ai: result.ai, orchestrator: result.orchestrator, setup: result.setup });
      result.all_roles_model = Boolean(args['all-roles-model']);
      result.engine_by_run = engineRecord(events, setup);
      result.engine_mismatch = result.engine_by_run.engine_mismatch;
    }
  } catch (e) {
    if (e.setupProblem) setupProblem = [e.message];
    else {
      result.failures.push({ stage: 'runner', reason: 'the runner hit an error', detail: mask(String(e.stack || e)).slice(0, 2000), at: nowIso() });
      log(`  ! runner error: ${e.message}`);
    }
  } finally {
    if (daemon) await stopDaemon(daemon, client).catch(() => {});
    // The seat folder moves to runFolder (the run's record) and a fresh pristine copy takes its place.
    if (seatKind && !DRY) result.setup.seat_returned = finishTestSeat(home, seatKind);
    // Nor does the run folder's own Keychain copy of the Jev key.
    if (result.setup.jev_key) result.setup.jev_key_removed = removeRunJevKey(home);
  }

  if (CHECK && !setupProblem && result.failures.length > 0) setupProblem = result.failures.map((f) => `${f.reason}: ${f.detail.split('\n')[0]}`);
  if (setupProblem || CHECK) {
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check' : 'setup-problem'}__${id}__${stamp}.json`);
    writeJson(file, { ...result, setup_problems: setupProblem });
    if (setupProblem) {
      log('  The run was NOT started. Fix these first (no AI usage was spent):');
      for (const p of setupProblem) log(`    - ${p}`);
    } else {
      log('  check passed: the orchestrator is set, and the ranking above is what the app would use.');
      for (const c of result.confounds) log(`  note: ${c}`);
    }
    log(`  written: ${file}`);
    return { id, setupProblem, checked: CHECK, result };
  }

  // ---- what happened ---------------------------------------------------------------------------
  if (driven) {
    result.failures.push(...driven.failures);
    if (driven.worktree_checks?.length) result.isolation.worktree_checks = driven.worktree_checks;
    if (driven.isolation_violations?.length) {
      result.isolation.ok = false;
      result.isolation.violations = driven.isolation_violations;
    }
    if (driven.tool_denials?.length) result.tool_denials = driven.tool_denials;
    result.workflow = { id: driven.workflow_id, definition: driven.workflow_definition ?? null, final_status: driven.final_status, ...(driven.final_workflow || {}) };
    result.orchestrator_replies = driven.orchestrator_replies;
    result.question_judgments = driven.question_judgments ?? [];
    if (driven.judgments_file) result.artifacts.question_judgments = driven.judgments_file;
    result.question_observation = { complete: true, driver: 'daemon', observed_events: (driven.escalations || []).length, judged_questions: result.question_judgments.length };
    result.needed_person.list = driven.escalations;
    result.needed_person.total = driven.escalations.length;
    for (const e of driven.escalations) result.needed_person.by_kind[e.kind] = (result.needed_person.by_kind[e.kind] || 0) + 1;
    const checkFails = result.orchestrator_done.checks?.at(-1)?.failing ?? [];
    result.outcome = result.orchestrator_done.said_done
      ? 'done'
      : driven.final_status === 'completed' && checkFails.length === 1 && checkFails[0] === 'tests_on_base'
        ? 'completed_test_command_unconfirmed'
      : driven.final_status === 'completed'
        ? 'completed_not_confirmed' // the work ended "completed", but the app's own completion check never said all_done
      : driven.failures.some((f) => f.stage === 'timeout')
        ? 'timeout'
        : driven.failures.some((f) => f.stage === 'escalation')
          ? 'gave_up'
          : driven.blocked_by_quota
            ? 'blocked_by_quota'
            : !driven.workflow_id
            ? 'not_started'
            : driven.final_status && driven.final_status !== 'completed'
              ? driven.final_status
              : 'failed';
  }

  // ---- the kit's own mechanical checks, and the judges -------------------------------------------
  if (baseline) {
    const why = reattachMain(projectDir);
    if (why) result.failures.push({ stage: 'runner', reason: 'could not check main out again after the run', detail: mask(why).slice(0, 500), at: nowIso() });
  }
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
      // No judging when the work never started for want of usage: the project is untouched.
      enabled: JUDGE && !driven?.blocked_by_quota,
      orchestratorSaidDone: result.orchestrator_done.said_done,
      kit: { tests_pass: testsCheck ? testsCheck.ok : null, checks_pass: evaluation.done_correct },
    });
    if (result.orchestrator_done.said_done && !evaluation.done_correct) {
      const failed = evaluation.checks.filter((c) => !c.ok);
      result.failures.push({ stage: 'done', reason: `the orchestrator said done, but the kit's checks fail: ${failed.map((c) => c.id).join(', ')}`, detail: failed.map((c) => `${c.id}: ${c.detail}`).join(' | ').slice(0, 1500), at: nowIso() });
    }
    for (const name of result.verdicts.false_done_according_to || []) {
      result.failures.push({ stage: 'done', reason: `false "done" according to judge ${name}`, detail: result.verdicts.judges[name].reasons.slice(0, 800), at: nowIso() });
    }
  } catch (e) {
    result.failures.push({ stage: 'judge', reason: 'checking the outcome failed', detail: mask(String(e.stack || e)).slice(0, 1500), at: nowIso() });
  }

  // Too slow is the kit's own failure, apart from its checks and the judges (who judge the work):
  // later than the on-time limit, or still going at the ceiling.
  Object.assign(result, slowRecord({ limits, wallTimeS: result.wall_time_s, ceilingReached: result.failures.some((f) => f.stage === 'timeout') }));
  if (result.too_slow) result.failures.push({ stage: 'too_slow', reason: tooSlowReason(result), detail: '', at: nowIso() });
  if (DRY && fixture) result.dry_checks = dryChecks(result, fixture);
  result.coding_models ??= codingModels({ stageModels: result.stage_models, ai: result.ai, orchestrator: result.orchestrator, setup: result.setup });
  result.ended_at = nowIso();
  writeJson(resultFile, result);
  const t = result.ai?.totals;
  const codingSummary = formatCodingModels(result.coding_models);
  log(`  orchestrator said done: ${result.orchestrator_done.said_done ? 'yes' : `no (${result.outcome})`} | kit checks: ${result.kit_checks.pass ? 'pass' : 'FAIL'} | on time (${result.on_time_limit_minutes} min): ${result.too_slow ? 'NO, too slow: counts as failed' : 'yes'} | judges: ${Object.entries(result.verdicts?.judges || {}).map(([n, j]) => `${n}=${j.status === 'judged' ? `${j.task_done ? 'done' : 'NOT done'}/${j.quality}` : j.status}`).join(', ') || '–'}`);
  log(`  orchestrator: ${result.orchestrator.account}/${result.orchestrator.model} | coding: ${codingSummary} | message → done: ${result.wall_time_s ?? '–'}s | AI turns: ${t?.turns ?? '–'} | tokens in/out: ${t?.input_tokens ?? '–'}/${t?.output_tokens ?? '–'} | needed the person: ${result.needed_person.total}`);
  for (const r of result.ai?.by_role || []) log(`    ${r.role.padEnd(12)} ${`${r.account} / ${r.model}`.padEnd(40)} turns ${String(r.turns).padStart(2)}  tokens ${r.input_tokens}/${r.output_tokens}  ${r.seconds}s  ${r.cost_usd_est === null ? 'cost unknown' : `$${r.cost_usd_est.toFixed(4)}`}`);
  for (const f of result.failures) log(`  failure — ${f.stage}: ${f.reason}`);
  if (result.dry_checks) for (const c of result.dry_checks) log(`  dry check ${c.ok ? 'ok  ' : 'FAIL'} ${c.id}${c.ok ? '' : ` — ${c.detail}`}`);
  log(`  results: ${resultFile}`);
  return { id, result };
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

/** In a dry run every number is known in advance, so the pipeline can be checked exactly. */
function dryChecks(result, fixture) {
  const checks = [];
  const add = (id, ok, detail = '') => checks.push({ id, ok: Boolean(ok), detail: String(detail) });
  if (result.setup.tamma_ai !== 'off') return tammaAiDryChecks(result, add, checks);
  const calls = fixture.calls();
  const rounds = DRY_REVIEW_ROUNDS;
  const ai = result.ai || {};
  const roleRows = ai.by_role || [];
  // v0.1.22 without Tamma Desktop: the work runs and lands, but the completion check cannot say
  // all_done because no test command can be confirmed (tests_on_base: "Confirm the project
  // test_command"; confirming is Desktop-only). The dry run checks exactly that.
  const lastCheck = result.orchestrator_done.checks?.at(-1);
  add('the work completed and landed on main (fast-forward, #221)', result.workflow?.final_status === 'completed' && result.workflow?.merge?.merged === true && result.project?.changed_main === true, `status ${result.workflow?.final_status}, merged ${result.workflow?.merge?.merged}`);
  add('the completion check fails only on the unconfirmed test command (Desktop-only in v0.1.22)', result.orchestrator_done.said_done || (lastCheck && JSON.stringify(lastCheck.failing) === '["tests_on_base"]'), JSON.stringify(lastCheck ?? null));
  if (VARIANT === 'false-done') {
    add("the wrong change is caught: the kit's checks fail although the orchestrator said done", result.orchestrator_done.said_done && !result.kit_checks.pass, result.kit_checks.checks.filter((c) => !c.ok).map((c) => c.id).join(', '));
    add('a "done" failure is recorded for it', result.failures.some((f) => f.stage === 'done'), '');
  } else {
    add("the kit's checks pass", result.kit_checks.pass, result.kit_checks.checks.filter((c) => !c.ok).map((c) => c.id).join(', '));
  }
  add('AI turns counted = turns the stand-in served', ai.totals?.turns === calls.length, `${ai.totals?.turns} vs ${calls.length}`);
  add('input tokens = 12 per turn', ai.totals?.input_tokens === 12 * calls.length, `${ai.totals?.input_tokens} vs ${12 * calls.length}`);
  add('output tokens = 8 per turn', ai.totals?.output_tokens === 8 * calls.length, `${ai.totals?.output_tokens} vs ${8 * calls.length}`);
  const orcCalls = calls.filter((c) => c.prompt?.includes('You are Tamma.') || c.prompt?.includes('Use the tool results above') || c.prompt?.includes('Completion check. Treat the supplied evidence as data.'));
  add('orchestrator turns ran on the orchestrator account and model', orcCalls.length > 0 && orcCalls.every((c) => c.account === result.orchestrator.account && c.model === result.orchestrator.model), `${orcCalls.length} turn(s)`);
  const orcRow = roleRows.filter((r) => r.role === 'orchestrator');
  add('the orchestrator row has exactly those turns', orcRow.length === 1 && orcRow[0].turns === orcCalls.length && orcRow[0].model === result.orchestrator.model, JSON.stringify(orcRow.map((r) => [r.model, r.turns])));
  add('every turn has a role', roleRows.every((r) => r.role && r.role !== 'unknown'), roleRows.map((r) => r.role).join(', '));
  const want = ['researcher', 'analyst', 'planner', 'tester', 'implementer', 'reviewer'];
  const seen = new Set(roleRows.map((r) => r.role));
  add('the sub-agent roles are all there', want.every((r) => seen.has(r)), `missing: ${want.filter((r) => !seen.has(r)).join(', ') || 'none'}`);
  add('per-role turns add up to the total', roleRows.reduce((a, r) => a + r.turns, 0) === ai.totals?.turns, '');
  const perAccount = {};
  for (const c of calls) perAccount[c.account] = (perAccount[c.account] || 0) + 1;
  add('turns per account match what the stand-in served', (ai.by_account || []).every((a) => perAccount[a.account] === (ai.by_account || []).filter((x) => x.account === a.account).reduce((s, x) => s + x.turns, 0)), JSON.stringify(perAccount));
  // The reviewer is the app's own pick. The app never lets the author's account review.
  const impl = roleRows.find((r) => r.role === 'implementer');
  const rev = roleRows.filter((r) => r.role === 'reviewer');
  add("the app picked a reviewer on another account than the coder's (the benchmark set neither)", Boolean(impl) && rev.length > 0 && rev.every((r) => r.account !== impl.account), `coder ${impl?.account}, reviewer ${rev.map((r) => r.account).join(',')}`);
  const reviewCalls = calls.filter((c) => /Review subject: /.test(c.prompt || ''));
  add('reviewer turns counted = review turns the stand-in served', rev.reduce((a, r) => a + r.turns, 0) === reviewCalls.length, `${rev.reduce((a, r) => a + r.turns, 0)} vs ${reviewCalls.length}`);
  // v0.1.22 at level 75 (tutorial finished): the stand-in starts without commands, so no start
  // approval; the merge approval (answered with `tamma unattended approvals answer`); no merge by
  // hand any more (#221 fast-forwards a clean root once the merge is approved).
  const kinds = result.needed_person.list.map((e) => e.kind);
  add('needed the person once (the merge approval)', kinds.join(',') === 'merge', `${result.needed_person.total}: ${kinds.join(', ')}`);
  add('gates answered with `tamma unattended approvals answer`', result.needed_person.list.filter((e) => e.kind === 'merge').every((e) => e.sent_ok && e.via === 'tamma unattended approvals answer'), JSON.stringify(result.needed_person.list.map((e) => [e.kind, e.via, e.sent_ok])));
  add('unattended setup ran (init, level, tutorial) and the folder was still open for the ranking', ['init', 'automation-level', 'tutorial'].every((c) => (result.setup_record?.unattended?.steps || []).some((x) => x.ok && x.command.startsWith(`tamma unattended ${c}`))) && result.configuration?.roles_ranking?.setup_still_open === true, '');
  add("the order the kit saved matches the app's own suggestion", result.configuration?.roles_ranking?.matches_app === true, JSON.stringify([result.configuration?.roles_ranking?.suggested?.map((e) => e.account), result.configuration?.roles_ranking?.suggested_by_app_after]));
  add('the app version and the tamma tool are both ' + WANT_VERSION, result.app.version === WANT_VERSION && result.app.cli_version === WANT_VERSION, `${result.app.version} / ${result.app.cli_version}`);
  if (result.setup.jev) {
    add("the app recorded the run's Jev settings (act mode, context mode, thresholds)", result.jev?.settings_match === true, JSON.stringify(result.jev?.settings_recorded_by_app ?? result.jev));
    add('Jev calls are recorded per run (none in a dry run: no key)', Array.isArray(result.jev?.calls) && result.jev.totals && result.jev.calls.length === result.jev.totals.calls, JSON.stringify(result.jev?.totals));
  }
  if (result.setup.tamma_ai !== 'off') {
    add('the app reports Tamma AI on, with workflow consent', result.setup_record?.app_reports?.tamma_ai_enabled === true && result.setup_record?.app_reports?.workflow_consent !== false, JSON.stringify(result.setup_record?.app_reports));
  }
  const byHand = kinds.filter((k) => k === 'merge_by_hand').length;
  add("runner's count matches the app's own count (+ merges by hand, which the app does not count)", result.app_side?.decisions_opened + result.app_side?.start_approvals + byHand === result.needed_person.total, `app: ${result.app_side?.decisions_opened} decisions + ${result.app_side?.start_approvals} start; by hand ${byHand}`);
  add('message → end time recorded', typeof result.timeline?.request_to_end_s === 'number' && result.timeline.request_to_end_s > 0, String(result.timeline?.request_to_end_s));
  add('time per role recorded', roleRows.every((r) => typeof r.seconds === 'number') && roleRows.some((r) => r.seconds > 0), '');
  add('the ranking id is recorded', result.ranking.id === result.configuration?.ranking?.id && Boolean(result.ranking.id), result.ranking.id);
  add('judges were not called (no AI calls in a dry run)', Object.values(result.verdicts?.judges || {}).every((j) => j.status === 'not_run') && result.verdicts?.false_done === null, '');
  // Since v0.1.22 the orchestrator works in its own worktree (orc-*), never in the root; it stays.
  const otherTrees = (result.project?.leftovers?.worktrees || []).slice(1).filter((w) => !/\/orc-[^/]+$/.test(w));
  add('nothing left behind (work worktrees, branches, uncommitted files)', result.project?.leftovers && otherTrees.length === 0 && result.project.leftovers.unmerged_branches.length === 0 && result.project.leftovers.dirty_files.length === 0, JSON.stringify(result.project?.leftovers));
  add('no git remote (never pushed)', result.project?.leftovers?.remotes.length === 0, '');
  return checks;
}

/**
 * Tamma AI setups (2, 3, 5, 6, 8, 9) in a dry run: there is no seat and no Brain stand-in, so the
 * run goes as far as the app's own sign-in check. Everything up to there is checked.
 */
function tammaAiDryChecks(result, add, checks) {
  result.dry_scope = 'up to the Tamma AI sign-in: a dry run has no seat token and no Brain stand-in';
  const steps = result.setup_record?.unattended?.steps || [];
  add('unattended setup ran: init, level, tutorial, brain-configure --tamma-ai on, workflow-consent', ['init', 'automation-level', 'tutorial', 'brain-configure', 'workflow-consent'].every((c) => steps.some((x) => x.ok && x.command.startsWith(`tamma unattended ${c}`))), steps.map((x) => `${x.command}:${x.exit}`).join(', '));
  add('the seat sign-in was skipped (no seat token in a dry run)', (result.setup_record?.unattended?.skipped || []).some((x) => x.command === 'tamma unattended signin'), '');
  add('the app reports Tamma AI on, with workflow consent', result.setup_record?.app_reports?.tamma_ai_enabled === true && result.setup_record?.app_reports?.workflow_consent !== false, JSON.stringify(result.setup_record?.app_reports));
  add('the orchestrator sent the work to a Tamma AI playbook', String(result.workflow?.definition ?? '').startsWith('tamma-ai.'), String(result.workflow?.definition));
  add('without a seat the app stopped it at its sign-in check (TAMMA_AI.NOT_SIGNED_IN)', JSON.stringify(result.failures).includes('TAMMA_AI.NOT_SIGNED_IN'), result.failures.map((f) => f.reason).join(' | '));
  add('main was not changed', result.project?.changed_main === false, '');
  add("the order the kit saved matches the app's own suggestion", result.configuration?.roles_ranking?.matches_app === true, '');
  add('the app version and the tamma tool are both ' + WANT_VERSION, result.app.version === WANT_VERSION && result.app.cli_version === WANT_VERSION, `${result.app.version} / ${result.app.cli_version}`);
  if (result.setup.jev) {
    add("the app recorded the run's Jev settings (act mode, context mode, thresholds)", result.jev?.settings_match === true, JSON.stringify(result.jev?.settings_recorded_by_app ?? result.jev));
    add('Jev calls are recorded per run (none in a dry run: no key)', Array.isArray(result.jev?.calls) && result.jev.totals && result.jev.calls.length === result.jev.totals.calls, JSON.stringify(result.jev?.totals));
  }
  add('judges were not called (no AI calls in a dry run)', Object.values(result.verdicts?.judges || {}).every((j) => j.status === 'not_run'), '');
  add('no git remote (never pushed)', result.project?.leftovers?.remotes.length === 0, '');
  return checks;
}

// ---- the batch ------------------------------------------------------------------------------
log(`Tamma Desktop benchmark — setup ${setup.id} (${setup.label}), orchestrator ${orchestratorModel}`);
log(`app ${app.version} at ${app.path}`);
log(`ranking ${rankingId(ranking)} from ${ranking.taken_from ?? rankingFile}: accounts ${ranking.accounts.map((a) => a.account).join(', ')}; ${(ranking.chains || []).length} saved order(s)`);
log(`judges (outside the app): ${(roles.judges || []).map((j) => `${j.name}=${j.model}`).join(', ')}${JUDGE ? '' : ' — not called in this mode'}`);
log(`automation level ${policy.automation_level}; tasks ${taskIds.join(',')}; runs ${runNumbers.join(',')}; ${DRY ? 'DRY RUN (no AI calls)' : CHECK ? 'CHECK ONLY (no AI calls)' : `REAL RUNS${JUDGE ? ' + judging' : ''}`}`);

if (!DRY && !CHECK && setups.hold?.active) {
  console.error(`\nReal runs are on hold: ${setups.hold.reason}`);
  console.error('To lift the hold, set "hold.active" to false in config/setups.json. --dry-run and --check still work.');
  process.exit(6);
}
if (!DRY && !CHECK && !args.yes) {
  console.error('\nThis will spend AI usage on the accounts above. Re-run with --yes to start, or use --dry-run / --check.');
  process.exit(4);
}

// run 1 of every task, then run 2 of every task, ... so tasks are spread over time
const queue = CHECK ? [{ taskId: taskIds[0], n: runNumbers[0] }] : runNumbers.flatMap((n) => taskIds.map((taskId) => ({ taskId, n })));
let notDoneInARow = 0;
let exitCode = 0;
for (const item of queue) {
  const r = await oneRun(item);
  if (r.setupProblem) {
    exitCode = 2;
    break;
  }
  if (r.skipped || r.checked) continue;
  if (r.result.failures?.some((f) => f.stage === 'quota')) {
    log(`\nStopped: the orchestrator's account is out of usage. ${r.result.failures.find((f) => f.stage === 'quota').detail}`);
    exitCode = 6;
    break;
  }
  if (DRY && r.result.dry_checks?.some((c) => !c.ok)) exitCode = 1;
  notDoneInARow = r.result.orchestrator_done.said_done ? 0 : notDoneInARow + 1;
  if (!DRY && notDoneInARow >= policy.limits.stop_batch_after_unfinished_runs) {
    log(`\nStopped early: ${notDoneInARow} runs in a row did not reach "done". Look at the failures above before spending more usage.`);
    exitCode = 5;
    break;
  }
}
// The batch is over: the owner's Jev key file (if one was read) goes now.
dropOwnerJevKey();

if (!CHECK) {
  const s = exec(process.execPath, [path.join(KIT_DIR, 'runner', 'summarize.mjs'), '--dir', resultsDir]);
  log(`\n${(s.stderr || s.stdout).trim()}`);
}
process.exit(exitCode);
