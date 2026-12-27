#!/usr/bin/env node
// Tamma Desktop benchmark — UI driver.
//
//   node runner/run.mjs --driver ui --setup 1 --orchestrator-model claude-opus-5-5 --orchestrator-account claude-3 --tasks a --runs 1 --yes --judge
//   node runner/run.mjs --driver ui --check      # permissions + tool server only, NO AI calls
//
// Same setups, tasks, app setup, metrics, checks, judges and results schema as the daemon
// driver (run.mjs). The difference is who acts: a person agent (config/ui-driver.json) uses the
// Tamma Desktop window itself, through the AX tool server (ui-driver/ax): Accessibility actions
// on the launched Tamma process only (AXPress, AXSelectedText), events posted to that process
// only, no XCUITest and no macOS Automation Mode. (The XCUITest server is kept, off by default:
// tool_server.kind "xcuitest".) It launches the app, adds the project, starts a thread, sends the
// request to the Orchestrator and answers every card in the window. The runner never acts on the
// daemon during the run; it only reads the app's event log for the numbers. The recording is of
// the Tamma window only (window screenshots joined into a video; Xcode's own screen capture is
// off, and nothing captures the whole screen), and every action stays inside the Tamma window,
// which the runner puts on the main display after each launch. Results go to
// <BENCH_ROOT>/results-ui/ (never mixed with the daemon driver's results):
//   <run>.json  <run>.timeline.json  <run>.mov
import { appVersionCheck } from './lib/app-version.mjs';
import './lib/scrub-startup.mjs';
import { stopStrays } from './lib/strays.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, mask, nowIso, parseArgs, readJson, run as exec, runId, sleep, writeJson } from './lib/util.mjs';
import { cleanEnv, expandHome, resolveApp, versionAtLeast } from './lib/app.mjs';
import { appTextLine, checkAppTexts } from './lib/app-text-check.mjs';
import { resolveLimits, slowRecord, tooSlowReason } from './lib/limits.mjs';
import { DaemonClient, replayAll, startDaemon, stopDaemon } from './lib/daemon.mjs';
import { loadTask, prepareProject, reattachMain, testsVersion } from './lib/project.mjs';
import { matchesExpectedTaskVersion, parseTaskRef, pullTaskFromPlatform, resolveVerifiedTaskRef } from './lib/platform.mjs';
import { applyEarlyClassification, classifyCliRun, computeActiveTaskTime, preserveClassificationOnError, recordTerminalOutcome } from './lib/cli/cli-outcome.mjs';
import { configure, rankingId, resolveRoles } from './lib/configure.mjs';
import { applySetup, brainVersion, cliVersion, prepareTestSeat, finishTestSeat, seatHome, seatKindFor, removeRunJevKey, daemonArgs, findSetup, initUnattended, jevContextRecord, jevPointsProblem, loadThresholds, loadSetups, unattended, unattendedSetup, unmetNeeds, dropOwnerJevKey } from './lib/setups.mjs';
import { collectMetrics, loadPricing } from './lib/metrics.mjs';
import { RUN_ENGINE_EVENT, engineRecord, expectedEngine } from './lib/engine.mjs';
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
import { judgeRunAsync } from './lib/judges.mjs';
import { CLEANUP_BUDGET_MS, createScoringBudget, evaluateBounded, remainingBudgetMs, SCORING_BUDGET_MS, withStepTimeout } from './lib/post-run.mjs';
import { runUiQualityCheck, UI_QUALITY_MAX_MS } from './lib/ui-quality.mjs';
import { ensureBuilt, prepareXctestrun, startToolServer, stopToolServer } from './lib/ui/xcui-server.mjs';
import { AX_VIDEO_METHOD, ensureAxBuilt, startAxToolServer } from './lib/ui/ax-server.mjs';
import { agentWriteSandbox, appCliWrap, appWriteRoots, startLauncherProbe, DRIVER_CLI, kitAgentWrap, startedFrom, pointRunnerAtRun, appEnvFor, finishRunSandbox, sandboxSettings, startRunSandbox, tempEnvFor, writeAgentShims } from './lib/run-sandbox.mjs';
import { endOnSignals } from './lib/sandbox/index.mjs';
import { probeAccount, probeLogins } from './lib/login-probe.mjs';
import { notStartedFailure } from './lib/not-started.mjs';
import { clearAppStorage } from './lib/ui/app-storage.mjs';
import { markInvalid, markRequestMismatch, runDeadline, submittedMismatch } from './lib/ui/request-gate.mjs';
import { loadRecord, loadSample } from './lib/machine-load.mjs';
import { checkPrompts, waitForPrompts } from './lib/prompt-check.mjs';
import { ToolClient } from './lib/ui/tool-client.mjs';
import { VIDEO_METHOD, WindowRecorder } from './lib/ui/recorder.mjs';
import { ensurePlacer, placeAndCheck, placementAllowed } from './lib/ui/placement.mjs';
import { Observer } from './lib/ui/observer.mjs';
import { buildPersonPrompt, resolvePersonCfg, runPerson } from './lib/ui/person.mjs';
import { assertTaskVersionCurrent, recordInDevArchive, resolveChecksVersion, resolveRunKind } from './lib/run-governance.mjs';
import { buildTimeline, neededPersonFromEvents, personActions, readJsonl, summarizeDefects } from './lib/ui/ui-results.mjs';
import { applyTestsEdited, storeOf, testsEditedRefusals } from './lib/tests-edited.mjs';
import { applyRequirementsFaults, PERSON_RULES } from './lib/ui/requirements-card.mjs';
import { timeBreakdown, turnsWithEvents, turnTranscripts } from './lib/ui/person-waits.mjs';

const args = parseArgs(process.argv.slice(2));
const log = (...a) => console.log(...a);
const CHECK = Boolean(args.check);
const CHECK_ENGINE = CHECK && Boolean(args['check-engine']);

/** Start one Tamma AI run, cancel it at once, and read the engine that sealed it. */
async function probeEngine(client, setup) {
  const expected = expectedEngine(setup);
  const rec = { expected, run_id: null, engine: null, requested: null, cancelled: false, problem: null };
  const st = await client.tryCall('brain.run.start', { workflow_id: expected === 'lite' ? 'issue-to-pr' : 'desktop-issue-cycle', issue: { title: 'Benchmark engine check (cancelled at once)', summary: 'Engine check only. Do nothing.' } });
  if (!st.ok) {
    rec.problem = `brain.run.start refused: ${String(st.error).slice(0, 300)}`;
    return rec;
  }
  rec.run_id = st.result?.run_id ?? st.result?.run?.run_id ?? null;
  if (rec.run_id) {
    const c = await client.tryCall('brain.run.cancel', { run_id: rec.run_id });
    rec.cancelled = c.ok;
    if (!c.ok) rec.cancel_error = String(c.error).slice(0, 300);
  }
  for (let i = 0; i < 20; i++) {
    const evs = await replayAll(client, { types: [RUN_ENGINE_EVENT] }).catch(() => []);
    const e = engineRecord(evs, setup);
    const hit = rec.run_id ? e.by_run[rec.run_id] : Object.values(e.by_run)[0];
    if (hit) {
      rec.engine = hit.engine;
      rec.requested = hit.requested;
      break;
    }
    await sleep(1000);
  }
  if (!rec.engine) rec.problem = `no ${RUN_ENGINE_EVENT} event for the started run within 20 s`;
  else if (rec.engine !== expected) rec.problem = `the run was sealed on ${rec.engine} (asked ${rec.requested}), but setup ${setup.id} needs ${expected}`;
  if (rec.run_id && !rec.cancelled) rec.problem = `${rec.problem ? `${rec.problem}; ` : ''}the check run could not be cancelled: ${rec.cancel_error ?? '?'}`;
  return rec;
}
const JUDGE = Boolean(args.judge);
if (args['dry-run']) {
  console.error('--driver ui has no dry run: the stand-in provider cannot stand in for the window. Use --driver daemon --dry-run for the runner logic, and node runner/selftest-ui.mjs for the UI pieces.');
  process.exit(2);
}
if (args['tasks-dir']) process.env.BENCH_TASKS_DIR = path.resolve(String(args['tasks-dir']));
const ui = readJson(args['ui-config'] || path.join(KIT_DIR, 'config', 'ui-driver.json'));
// Who adds the project: the person, in the macOS folder picker (default), or the kit, with
// `tamma project add` before the app opens (when the picker blocks; it is macOS's, not Tamma's UI).
const PROJECT_BY = String(args['project-by'] ?? ui.project_added_by ?? 'person');
if (!['person', 'kit'].includes(PROJECT_BY)) {
  console.error(`--project-by must be "person" or "kit", not "${PROJECT_BY}"`);
  process.exit(2);
}
const setups = loadSetups(args.setups);
const policy = readJson(args.policy || path.join(KIT_DIR, 'config', 'policy.json'));
// Two limits per task (runner/lib/limits.mjs): the on-time limit (work that takes longer is too
// slow, a failure, even when correct) and the ceiling (where the kit stops waiting). Kept here as
// policy.json has them, because policy.limits.run_timeout_minutes is set per task below.
const POLICY_LIMITS = { on_time_minutes: policy.limits.on_time_minutes, run_timeout_minutes: policy.limits.run_timeout_minutes, beat_minutes: policy.limits.beat_minutes };
const roles = resolveRoles(readJson(args.roles || path.join(KIT_DIR, 'config', 'roles.json')), args);
const rankingFile = args.ranking || path.join(KIT_DIR, 'config', 'ranking.json');
const ranking = readJson(rankingFile);
const setup = findSetup(setups, args.setup ?? 1);
const runKind = CHECK ? { kind: 'development', isDevelopment: true, label: 'development, not a result' } : resolveRunKind({ kindArg: args.kind ?? process.env.BENCH_RUN_KIND ?? 'development', setupId: setup.id });
// Which of the benchmark's test seats this setup signs in with (null: no Tamma AI).
const seatKind = seatKindFor(setup);
const orchestratorModel = roles.orchestrator.model;
const taskIds = String(args.tasks ?? args.task ?? setups.tasks.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
const runNumbers = args.run ? [Number(args.run)] : Array.from({ length: Number(args.runs ?? setups.runs_per_task) }, (_, i) => i + 1);
const resultsDir = args['results-dir'] ? path.resolve(String(args['results-dir'])) : path.join(BENCH_ROOT, 'results-ui');
const workRoot = path.join(BENCH_ROOT, 'work-ui');
const derivedData = ui.tool_server.derived_data.replace('{BENCH_ROOT}', BENCH_ROOT);
// "ax" (default): the Accessibility tool server. "xcuitest": the old XCUITest server (Automation Mode).
const KIND = ui.tool_server.kind ?? 'ax';
const WANT_VIDEO = KIND === 'ax' ? AX_VIDEO_METHOD : VIDEO_METHOD;
// Programs Tamma Desktop starts (tammad, the agents) are held to Desktop's own file permissions,
// and macOS refuses this copy access to an external volume (dev.tamma.desktop's removable-volume
// permission belongs to the installed app's code). The run's data folder and project therefore
// live on the internal disk; results, video and logs stay under BENCH_ROOT.
const localRoot = expandHome(ui.local_root ?? '~/.tamma-bench');
// The project must be reachable in the macOS folder dialog (which lists no hidden folders, and
// takes no keys while Tamma stays in the background): a visible folder in the home folder.
const projectsRoot = expandHome(ui.projects_root ?? '~/TammaBench');
// confirm: the app's "Quit Tamma" dialog (shown when work is still running) has a "Quit" button.
const QUIT = { quit_button: ui.quit_button ?? 'Quit Tamma', confirm: ui.quit_confirm ?? ['Quit'], wait: 30 };

const unmet = unmetNeeds(setups, setup, { driver: 'ui' });
if (unmet.length > 0) {
  console.error(`Setup ${setup.id} (${setup.label}) cannot run yet. Missing:`);
  for (const u of unmet) console.error(`  - ${u.need}: ${u.why}`);
  process.exit(3);
}
const app = resolveApp(args.app);
app.cli_version = cliVersion(app.cli);
// The UI driver opens the bench copy (its own bundle id, no tamma:// claim; runner/make-bench-app.sh),
// never the release copy that shares dev.tamma.desktop with the person's installed app.
{
  const bench = path.join(path.dirname(app.path), 'TammaDesktopBench.app');
  if (!fs.existsSync(bench)) {
    console.error(`No bench copy at ${bench}. Run: sh runner/make-bench-app.sh v${app.version}`);
    process.exit(2);
  }
  app.release_path = app.path;
  app.path = bench;
  // The tammad the app runs, and so the program its launcher configs name: the bench copy's.
  // (app.tammad stays the release copy's, for the kit's own setup daemon; the two are the same build.)
  app.bench_tammad = path.join(bench, 'Contents', 'MacOS', 'tammad');
  if (!fs.existsSync(app.bench_tammad)) {
    console.error(`${bench} has no Contents/MacOS/tammad. Run: sh runner/make-bench-app.sh v${app.version}`);
    process.exit(2);
  }
  app.bundle_id = exec('/usr/bin/defaults', ['read', path.join(bench, 'Contents', 'Info.plist'), 'CFBundleIdentifier']).stdout.trim();
  if (app.bundle_id === 'dev.tamma.desktop') {
    console.error(`${bench} still has the person's bundle id. Run: sh runner/make-bench-app.sh v${app.version}`);
    process.exit(2);
  }
}
const versionCheck = appVersionCheck(app, { pin: args['app-version'] ?? process.env.BENCH_APP_VERSION ?? null, writtenFor: setups.app_version ?? null });
if (!versionCheck.ok) {
  console.error(versionCheck.error);
  process.exit(2);
}
if (versionCheck.note) console.log(`note: ${versionCheck.note}`);
// Jev setups: the thresholds file may only name points this app version accepts.
if (setup.jev) {
  const t = loadThresholds({ dry: false });
  const bad = t.ok ? jevPointsProblem(t.data, app.version) : null;
  if (bad) {
    console.error(`Setup ${setup.id} (${setup.label}) cannot start: ${bad}. (${t.file})`);
    process.exit(2);
  }
}
const pricing = loadPricing();
// One sandbox root per run (runner/lib/run-sandbox.mjs; benchmark/README.md "Sandbox").
const SANDBOX = sandboxSettings(ui);
let currentSb = null;
/** The app's and its daemon's environment: cleanEnv, with temp files and caches in the run's sandbox. */
const appEnv = (h) => appEnvFor(currentSb, cleanEnv(h));
/** The person agent as the run uses it (BENCH_PERSON_* override config/ui-driver.json). */
const personBase = () => resolvePersonCfg(ui.person);

/** Problems that stop a run before anything starts (no AI usage). */
function preflight() {
  const problems = [];
  const permissions = [];
  // Since Desktop #264 (v0.1.25) the single-instance lock is per data folder: the owner's own app
  // may stay open. Before it, any copy blocked the benchmark copy.
  const ownerMayRun = versionAtLeast(app.version, '0.1.25');
  const running = ownerMayRun ? exec('/usr/bin/pgrep', ['-f', '^[^ ]*TammaDesktopBench\\.app/Contents/MacOS/tamma-desktop( |$)']) : exec('/usr/bin/pgrep', ['-x', 'tamma-desktop']);
  if (running.ok && running.stdout.trim()) {
    problems.push(ownerMayRun
      ? `Another benchmark copy of Tamma Desktop is already running (pid ${running.stdout.trim().split('\n').join(', ')}). Only one benchmark run at a time.`
      : `Tamma Desktop is already running (pid ${running.stdout.trim().split('\n').join(', ')}). It allows one copy per computer, so the benchmark copy cannot start. Quit it first; the benchmark never quits the person's own app.`);
  }
  // A locked screen has no windows to read, move or click: the person could not act at all.
  const io = exec('/usr/sbin/ioreg', ['-n', 'Root', '-d1']);
  if (/"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(io.stdout ?? '')) problems.push('macOS reports the screen as locked (display sleep or screen saver may cause this). The UI driver needs the screen on and unlocked (it reads and clicks the Tamma window). Run again once it clears.');
  // The only recording is of the Tamma window. Nothing captures the whole screen.
  if (!['ax', 'xcuitest'].includes(KIND)) problems.push(`config/ui-driver.json tool_server.kind is "${KIND}"; use "ax" (default) or "xcuitest".`);
  if (ui.recording.method !== WANT_VIDEO) problems.push(`config/ui-driver.json recording.method is "${ui.recording.method}"; with tool_server.kind "${KIND}" it must be "${WANT_VIDEO}" (frames of the Tamma window only).`);
  return { problems, permissions, recording: { method: WANT_VIDEO } };
}

/**
 * One run, inside its sandbox: when the run ends (any way), its processes are stopped, the machine is
 * audited, and a leak turns the result into a setup_problem (runner/lib/run-sandbox.mjs).
 */
async function oneRun(opts) {
  const ctx = { sb: null, resultFile: null };
  let out = null;
  let offSignals = () => {};
  let restoreEnv = () => {};
  // On a signal: the sandbox ends (stop, audit), then the audit goes into the result if it was written,
  // or into an interrupted record if the run was still going.
  const onSignalEnded = async (end, sig) => {
    const sb = ctx.sb;
    if (!sb || !ctx.result) return;
    const file = ctx.resultFile && fs.existsSync(ctx.resultFile) ? ctx.resultFile : ctx.writeInterrupted?.(sig);
    if (file) await finishRunSandbox(sb, { result: ctx.result, resultFile: file, log });
  };
  try {
    out = await oneRunInner(opts, ctx, (sb) => { offSignals = endOnSignals(sb, onSignalEnded); restoreEnv = pointRunnerAtRun(sb); });
  } finally {
    // Its leftovers go before the audit looks.
    await ctx.writeProbe?.stop({ last: false });
    restoreEnv();
    if (ctx.sb) {
      // A --check run writes no result: its sandbox goes when its audit is clean, like a run that never started.
      const started = Boolean(out?.result && !out.setupProblem && !out.skipped && !out.checked);
      try {
        const rec = await finishRunSandbox(ctx.sb, { result: started ? out.result : null, resultFile: started ? ctx.resultFile : null, log });
        if (out) out.machineLeaks = rec;
        if (!out) {
          // The runner hit an error after the run began: everything stays as the evidence.
          log(`  sandbox kept for inspection (runner error): ${ctx.sb.rr.root}`);
        } else if (!started) {
          // Logs the setup-problem file names go to BENCH_ROOT/logs before a clean sandbox is removed.
          try {
            for (const n of fs.readdirSync(ctx.sb.rr.dirs.work).filter((f) => f.endsWith('.log'))) fs.copyFileSync(path.join(ctx.sb.rr.dirs.work, n), path.join(BENCH_ROOT, 'logs', `${out.id}__${n}`));
          } catch {}
          if (!(await ctx.sb.discard())) log(`  sandbox kept for inspection: ${ctx.sb.rr.root}`);
        }
      } catch (e) {
        log(`  ! sandbox end failed: ${e.message}`);
      }
      currentSb = null;
    }
    // Signals stay handled until the audit is in the result.
    offSignals();
  }
  return out;
}

async function oneRunInner({ taskId, n }, ctx, onSandbox = () => {}) {
  const localTask = loadTask(taskId, { allowVersioned: true });
  const limits = resolveLimits({ policy: { limits: POLICY_LIMITS }, task: localTask, override: args['timeout-minutes'] });
  // The kit stops waiting at the ceiling; the rest of the kit reads it from policy.limits.run_timeout_minutes.
  policy.limits.run_timeout_minutes = limits.ceiling_minutes;
  const id = runId({ setup: setup.id, orchestratorModel, task: localTask.id, run: n });
  const resultFile = path.join(resultsDir, `${id}.json`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  let expectedRef;
  try {
    expectedRef = parseTaskRef(taskId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-ui' : 'setup-problem-ui'}__${id}__${stamp}.json`);
    writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'ui', run_id: id, task: { id: localTask.id, slug: localTask.slug }, setup_problems: [msg] });
    log('  The run was NOT started (no AI usage was spent). Fix these first:');
    log(`    - ${msg}`);
    log(`  written: ${file}`);
    return { id, setupProblem: [msg], permissions: [], checked: CHECK, result: null };
  }
  if (fs.existsSync(resultFile) && !CHECK) {
    let verifiedRef = expectedRef;
    if (!verifiedRef.expectedSha256) {
      try {
        verifiedRef = await resolveVerifiedTaskRef(taskId);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const file = path.join(BENCH_ROOT, 'logs', `setup-problem-ui__${id}__${stamp}.json`);
        writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'ui', run_id: id, task: { id: localTask.id, slug: localTask.slug, version: expectedRef.version }, setup_problems: [msg] });
        log('  The run was NOT started (no AI usage was spent). Fix these first:');
        log(`    - ${msg}`);
        log(`  written: ${file}`);
        return { id, setupProblem: [msg], permissions: [], checked: CHECK, result: null };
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
    const file = path.join(BENCH_ROOT, 'logs', `setup-problem-ui__${id}__${stamp}.json`);
    writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'ui', run_id: id, task: { id: localTask.id, slug: localTask.slug, version: verifiedRef.version }, setup_problems: [msg] });
    log('  The run was NOT started (no AI usage was spent). Fix these first:');
    log(`    - ${msg}`);
    log(`  written: ${file}`);
    return { id, setupProblem: [msg], permissions: [], checked: CHECK, result: null };
  }
  // Without the sandbox, the app's data folder name is short: the daemon socket lives in it (104
  // bytes on macOS). With it, the sandbox's local root has a short name of its own.
  const shortId = `u${setup.id}${localTask.id}${n}-${Date.now().toString(36)}`;
  let sb = null;
  if (SANDBOX.enabled) {
    try {
      sb = await startRunSandbox({ runId: `${id}__${stamp}`, appPath: app.path, seatHome: seatKind ? seatHome(seatKind) : null, settings: SANDBOX });
    } catch (e) {
      const msg = `sandbox: ${e instanceof Error ? e.message : String(e)}`;
      const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-ui' : 'setup-problem-ui'}__${id}__${stamp}.json`);
      writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'ui', run_id: id, outcome: 'setup_problem', task: { id: localTask.id, slug: localTask.slug }, setup_problems: [msg] });
      log('  The run was NOT started (no AI usage was spent). Fix these first:');
      log(`    - ${msg}`);
      log(`  written: ${file}`);
      return { id, setupProblem: [msg], permissions: [], checked: CHECK, result: null };
    }
    ctx.sb = sb;
    currentSb = sb;
    onSandbox(sb);
    log(`  sandbox: ${sb.rr.root} (app data ${sb.rr.local}, project ${sb.rr.projects}; write sandbox ${sb.sandboxed ? 'on' : 'OFF'})`);
  }
  ctx.resultFile = resultFile;
  const workDir = sb ? sb.rr.dirs.work : path.join(workRoot, `${id}__${stamp}`);
  // A test seat run moves the seat folder here when it ends (finishTestSeat).
  const runFolder = sb ? (seatKind ? path.join(sb.rr.local, 'seat-run') : sb.rr.dirs.appHome) : path.join(localRoot, 'h', shortId);
  // A Tamma AI run uses the test seat's own folder (its sign-in is in the keychain, scoped to that
  // path); finishTestSeat() moves it to runFolder when the run ends, so runFolder is the record.
  const home = seatKind ? seatHome(seatKind) : runFolder;
  const projectDir = path.join(sb ? sb.rr.projects : path.join(projectsRoot, `${id}__${stamp}`), localTask.project);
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
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-ui' : 'setup-problem-ui'}__${id}__${stamp}.json`);
    writeJson(file, {
      schema: 'tamma-benchmark-run/2',
      driver: 'ui',
      run_id: id,
      task: { id: localTask.id, slug: localTask.slug },
      isolation: { ok: false, project_dir: isolation.project_dir, artifact_dir: isolation.artifact_dir },
      setup_problems: isolation.violations,
    });
    log('  The run was NOT started (isolation check failed; no AI usage was spent):');
    for (const v of isolation.violations) log(`    - ${v}`);
    log(`  written: ${file}`);
    return { id, setupProblem: isolation.violations, permissions: [], checked: CHECK, result: null };
  }
  log(`\n=== ${id}  [UI driver${CHECK ? ', CHECK ONLY, no AI calls' : ''}]`);
  log(`  work folder: ${workDir}`);

  const pullDir = path.join(workDir, 'platform-pull');
  let pulled;
  try {
    pulled = pullTaskFromPlatform(taskId, pullDir);
    log(`  pulled task: ${pulled.reference} (starter sha256 ${pulled.starter_sha256.slice(0, 12)}…)`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    fs.rmSync(workDir, { recursive: true, force: true });
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-ui' : 'setup-problem-ui'}__${id}__${stamp}.json`);
    writeJson(file, { schema: 'tamma-benchmark-run/2', driver: 'ui', run_id: id, task: { id: localTask.id, slug: localTask.slug }, setup_problems: [msg] });
    log('  The run was NOT started (no AI usage was spent). Fix these first:');
    log(`    - ${msg}`);
    log(`  written: ${file}`);
    return { id, setupProblem: [msg], permissions: [], checked: CHECK, result: null };
  }
  const task = {
    ...localTask,
    request: pulled.ticket,
    version: pulled.version,
    starter_sha256: pulled.starter_sha256,
    ...(pulled.acceptance_total !== null ? { acceptance_total: pulled.acceptance_total } : {}),
  };
  const testVer = CHECK
    ? null
    : assertTaskVersionCurrent({
        taskId: task.id,
        starterSha256: task.starter_sha256,
        requestText: task.request,
        answersVersion: answersVersion(task) ?? (task.clarification_answer ? 'v0' : null),
        personModel: personBase().model,
      });

  const videoFile = path.join(resultsDir, `${id}.mov`);
  const timelineFile = path.join(resultsDir, `${id}.timeline.json`);
  const timeLimitS = Math.round(limits.ceiling_minutes * 60);
  const onTimeLimitS = Math.round(limits.on_time_minutes * 60);
  const result = {
    schema: 'tamma-benchmark-run/2',
    driver: 'ui',
    run_id: id,
    run_kind: runKind.kind,
    run_kind_label: runKind.label,
    test_version: testVer?.version ?? null,
    test_version_reason: testVer?.reason ?? null,
    checks_version: resolveChecksVersion({ task: { tests_version: testsVersion(task) } }),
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
    app: { version: app.version, cli_version: app.cli_version, version_from: versionCheck.from, kit_written_for: setups.app_version ?? null, build: app.build, ...(app.local_build ? { local_build: app.local_build } : {}), path: app.path, release_path: app.release_path, bundle_id: app.bundle_id, tammad_sha256: app.tammad_sha256, cli_sha256: app.cli_sha256, driven_through: KIND === 'ax' ? 'the Tamma Desktop window, by a person agent through Accessibility actions on the Tamma process only (AX tool server; no XCUITest, no Automation Mode)' : 'the Tamma Desktop window, by a person agent with real mouse and keyboard events (XCUITest)', tool_server: KIND },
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
    video: null,
    timeline_file: null,
    person_actions: null,
    ui_defects: [],
    person_agent: null,
    isolation: { ok: isolation.ok, project_dir: isolation.project_dir, artifact_dir: isolation.artifact_dir },
    artifacts: { work_dir: workDir, data_folder: runFolder, ...(home !== runFolder ? { data_folder_during_run: home } : {}), project_dir: projectDir, events: null, daemon_log: path.join(workDir, 'tammad.log'), tool_server_log: path.join(workDir, 'tool-server.log') },
  };
  ctx.result = result;
  // Ctrl-C, SIGTERM or SIGHUP mid-run (endOnSignals): the run is recorded as interrupted next to the
  // setup-problem files, not as a result, so the batch runs it again.
  ctx.writeInterrupted = (sig) => {
    applyRequirementsFaults(result, readJsonl(path.join(workDir, 'requirements-faults.jsonl')));
    result.failures.push({ stage: 'interrupted', reason: `the runner was stopped (${sig}) before the run ended`, detail: '', at: nowIso() });
    result.outcome = 'aborted_interrupted';
    result.end_reason = 'interrupted';
    result.ended_at = nowIso();
    const file = path.join(BENCH_ROOT, 'logs', `interrupted-ui__${id}__${stamp}.json`);
    writeJson(file, result);
    log(`  interrupted (${sig}): written ${file}`);
    return file;
  };
  const fail = (stage, reason, detail = '') => {
    result.failures.push({ stage, reason, detail: mask(String(detail)).slice(0, 2000), at: nowIso() });
    log(`  ! ${stage}: ${reason}${detail ? ` — ${mask(String(detail)).slice(0, 300)}` : ''}`);
  };
  const checkpointFile = path.join(workDir, 'result-checkpoint.json');
  // Marks a result whose request was not the task's own text; set once the run has events to read.
  let checkRequest = () => false;
  const saveCheckpoint = () => {
    try {
      const copy = JSON.parse(JSON.stringify({ ...result, ended_at: result.ended_at ?? nowIso() }));
      checkRequest(copy);
      writeJson(checkpointFile, copy);
    } catch {
      // best effort
    }
  };
  const stopBeforeStart = (problems, permissions = []) => {
    // A run stopped after it took the seat gives it back (the daemon on the seat folder is stopped first).
    if (seatKind && result.setup.seat_run?.data_folder && !result.setup.seat_returned) result.setup.seat_returned = finishTestSeat(home, seatKind);
    const file = path.join(BENCH_ROOT, 'logs', `${CHECK ? 'check-ui' : 'setup-problem-ui'}__${id}__${stamp}.json`);
    writeJson(file, { ...result, setup_problems: problems, permissions_needed: permissions });
    if (problems.length || permissions.length) {
      log('  The run was NOT started (no AI usage was spent). Fix these first:');
      for (const p of problems) log(`    - ${p}`);
      for (const p of permissions) log(`    - PERMISSION (${p.what}): ${p.message}`);
    } else log('  check passed.');
    log(`  written: ${file}`);
    return { id, setupProblem: problems.length || permissions.length ? [...problems, ...permissions.map((p) => p.message)] : null, permissions, checked: CHECK, result };
  };

  // ---- 0. permissions and the tool server, before anything is created ---------------------------
  // wrap_kit_agents: the person agent and the judges (claude, run by the kit) under the run's write
  // sandbox, their sign-in folders writable. Other kit CLIs (agy) are not wrapped: they may apply
  // their own Seatbelt profile, which macOS cannot nest.
  const kitWrappable = (who) => String(who?.cli || 'claude').split('/').pop() === 'claude';
  // Each agent has its own profile: one cannot write another's sign-in folder.
  const kitWho = [personBase(), ...(JUDGE ? roles.judges || [] : [])].filter(kitWrappable);
  const kitWraps = new Map(kitWho.map((w) => [w.name ?? 'person', sb ? kitAgentWrap(sb, SANDBOX, w.name ?? 'person', { cli: w.cli || 'claude', env: w.env || {} }) : null]));
  const withKitWrap = (who) => { const w = kitWrappable(who) ? kitWraps.get(who.name ?? 'person') : null; return w ? { ...who, wrap: w } : who; };
  // wrap_agents: shims put the app's wrappable agents under the run's write sandbox.
  let agentShimLog = null;
  // app_write_roots: the app's own command sandboxes (Claude's shell commands, Codex's writable
  // roots) may write only the run's worktrees and its project, and a probe tries Claude's from
  // outside while a turn runs (runner/lib/run-sandbox.mjs appWriteRoots, startLauncherProbe).
  const appLaunchEnv = () => {
    let env = appEnv(home);
    if (sb && sb.sandboxed) {
      const roots = SANDBOX.appWriteRoots ? appWriteRoots(sb, home) : [];
      if (roots.length) env = { ...env, TAMMA_SANDBOX_WRITE_ROOTS: roots.join(path.delimiter) };
      result.app_write_roots = roots.map((r) => mask(r));
      // One probe per run: a relaunch keeps the one that is watching.
      ctx.writeProbe ??= startLauncherProbe({ appHome: home, tammad: app.bench_tammad, inside: [sb.rr.local, sb.rr.projects], roots, runId: id, work: path.join(sb.rr.local, 'write-probe'), log });
    }
    if (!(SANDBOX.wrapAgents && sb && sb.sandboxed)) return env;
    const sh = writeAgentShims(sb, SANDBOX, env);
    agentShimLog = sh.log;
    result.agent_sandbox = { wrapped: sh.wrapped, own_profile_uncapped: sh.uncapped, started: [] };
    return sh.env;
  };
  // Which app agents started through a shim (under the write sandbox): read before the local root goes.
  const recordAgentStarts = () => {
    if (!agentShimLog || !result.agent_sandbox) return;
    try {
      const lines = fs.readFileSync(agentShimLog, 'utf8').split('\n').filter(Boolean);
      result.agent_sandbox.started_clis = startedFrom(lines);
      result.agent_sandbox.started = lines.slice(-50).map((l) => mask(l).slice(0, 300));
    } catch {}
  };
  result.kit_agent_sandbox = { wrapped: [...kitWraps].filter(([, w]) => w).map(([n]) => n), not_wrapped: [personBase(), ...(JUDGE ? roles.judges || [] : [])].filter((w) => !withKitWrap(w).wrap).map((w) => w.name ?? 'person') };
  const pre = preflight();
  result.video = { method: pre.recording.method };
  if (pre.problems.length || pre.permissions.length) return stopBeforeStart(pre.problems, pre.permissions);
  // The person agent's and the judges' logins answer one turn each before the app starts: a login
  // that cannot run (signed out, payment due, out of quota) is a setup problem now, not a run that
  // ends not_started or unjudged later.
  if (!CHECK) {
    const lp = probeLogins({ person: withKitWrap(personBase()), judges: JUDGE ? (roles.judges || []).map(withKitWrap) : [] }, { cwd: sb ? sb.rr.dirs.tmp : undefined });
    // The app's own orchestrator account answers one cheap call too (an account out of usage makes
    // the app save the request and start nothing: a wasted run).
    const acct = ranking.accounts.find((a) => a.account === roles.orchestrator.account);
    const custom = acct?.account_home && typeof acct.account_home === 'object' && acct.account_home.custom ? expandHome(String(acct.account_home.custom).replace('{BENCH_ROOT}', BENCH_ROOT)) : null;
    const acctCli = acct ? DRIVER_CLI[acct.driver] : null;
    // Under the same profile and temp/cache folders as in the run (claude, codex, agy: none, as in the app).
    const acctWrap = acctCli ? appCliWrap(sb, SANDBOX, acctCli) : null;
    const ap = acct ? probeAccount({ account: acct.account, driver: acct.driver, model: roles.orchestrator.model, home: custom, binary: acct.binary ? expandHome(String(acct.binary)) : null }, { cwd: sb ? sb.rr.dirs.tmp : undefined, wrap: acctWrap, env: acctWrap ? tempEnvFor(sb) : {} }) : { ok: true, problem: null, probe: null };
    result.login_probe = [...lp.probes, ...(ap.probe ? [ap.probe] : [])];
    log(`  login probe: ${result.login_probe.map((p) => `${p.role} ${p.ok ? 'ok' : p.ok === null ? 'not probed' : 'FAILED'}${p.cached ? ' (cached)' : ''}`).join(', ')}`);
    if (!lp.ok || !ap.ok) {
      result.outcome = 'setup_problem';
      result.end_reason = 'login_probe_failed';
      result.failures.push({ stage: result.login_probe.some((p) => p.ok === false && p.resets_at) ? 'provider_quota' : 'login', reason: 'a login the run needs cannot answer; the app was not started', detail: mask([...lp.problems, ...(ap.problem ? [ap.problem] : [])].join(' | ')).slice(0, 2000), accounts: result.login_probe.filter((p) => p.ok === false).map((p) => ({ role: p.role, account: p.account, model: p.model, error: p.error, resets_at: p.resets_at ?? null })), at: nowIso() });
      return stopBeforeStart([...lp.problems, ...(ap.problem ? [ap.problem] : [])]);
    }
  }
  fs.mkdirSync(workDir, { recursive: true });
  // Can this build load the prompts it plans with? On a scratch data folder; no AI usage.
  result.prompt_check = await checkPrompts({ tammad: app.tammad, home: `${home}-p`, logFile: path.join(workDir, 'prompt-check.log'), env: appEnv(`${home}-p`) }).catch((e) => ({ ok: false, problems: [String(e.message || e)] }));
  log(`  prompt check: ${result.prompt_check.ok ? `ok (${result.prompt_check.prompts} prompts, ${result.prompt_check.source})` : `FAILED: ${result.prompt_check.problems.join('; ')}`}`);
  if (!result.prompt_check.ok) return stopBeforeStart([`role prompts: ${result.prompt_check.problems.join('; ')}`]);
  // Are the app's instructions free of the task's own words? The scratch folder has the prompts now.
  const appText = checkAppTexts({ tammad: app.tammad, promptDir: path.join(`${home}-p`, 'flows'), task, detailFile: path.join(workDir, 'app-text-check.json') });
  result.app_text_check = { ok: appText.ok, places: appText.places, prompts_read: appText.prompts_read };
  log(`  app texts: ${appTextLine(appText)}`);
  if (appText.ok === false) return stopBeforeStart(appText.problems);
  let built;
  let placer;
  try {
    built = KIND === 'ax' ? ensureAxBuilt(derivedData) : ensureBuilt({ derivedData, log });
    placer = ensurePlacer(derivedData);
  } catch (e) {
    return stopBeforeStart([e.message]);
  }
  const allowed = placementAllowed(placer);
  if (!allowed.ok) return stopBeforeStart([], [{ what: 'accessibility', app: allowed.app, pane: 'System Settings > Privacy & Security > Accessibility', message: allowed.message }]);

  let baseline = null;
  let conf = null;
  let server = null;
  let tools = null;
  let recorder = null;
  let runXctestrun = null;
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
  let loadTimer = null;
  checkRequest = (r) => {
    let finish = person?.finish ?? null;
    if (!finish) try { finish = readJson(path.join(workDir, 'finish.json')); } catch { /* the person did not finish */ }
    return markRequestMismatch(r, { finish, events: events.length ? events : observer?.events ?? [], request: task.request });
  };
  try {
    // ---- 1. the project (from verified platform archive) and the data folder --------------------
    //      (minus adding the project: the person does that in the window)
    baseline = prepareProject(task, projectDir, { starterZip: pulled.zipPath });
    fs.rmSync(pullDir, { recursive: true, force: true });
    result.project = { baseline_sha: baseline.sha, baseline_npm_test: baseline.npm_test, baseline_npm_lint: baseline.npm_lint, baseline_tests: baseline.npm_test_counts, remotes: 'none' };
    // v0.1.22 (#220): the data folder is set up without Tamma Desktop, exactly as for the daemon
    // driver: `tamma unattended init`, a plain daemon, the unattended setup commands, then
    // configure(). The runner's daemon is stopped before Desktop opens the folder; Desktop then
    // takes it over as the person's app.
    const daemonEnv = appEnv(home);
    // Tamma AI setups: the benchmark's own test seat (paid or free). The run gets the seat folder,
    // fresh from its pristine copy; finishTestSeat() moves it to runFolder when the run ends.
    if (seatKind) {
      const seat = prepareTestSeat(home, seatKind, runFolder);
      result.setup.seat = seat.record.seat;
      result.setup.test_seat = true;
      result.setup.seat_run = seat.ok ? seat.record : null;
      if (!seat.ok) return stopBeforeStart([seat.problem]);
      result.setup.backend_version = { before: brainVersion(), after: null };
    }
    const init = initUnattended({ cli: app.cli, home, env: daemonEnv, seatKind });
    if (!init.ok) return stopBeforeStart([`could not prepare the data folder: ${init.problem}`]);
    // A test seat's folder holds its settings (tamma.db) from enrolment: fresh from its pristine copy.
    const daemonSandbox = { kitDir: KIT_DIR, artifactDir: workDir, frozenTaskDirs, extraProtectedDirs: [resultsDir] };
    const own = await startDaemon({ tammadBin: app.tammad, home, logFile: result.artifacts.daemon_log, env: daemonEnv, extraArgs: daemonArgs(setup), allowExisting: home !== runFolder, sandbox: daemonSandbox });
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
      // configure() also adds the project; in a UI run the person adds it, so that one call is skipped.
      const noProject = Object.create(client);
      noProject.call = (method, params, opts) => (method === 'project.add' ? Promise.resolve({ project_id: null, skipped_for_ui_driver: true }) : client.call(method, params, opts));
      conf = await configure(noProject, { roles, ranking, policy, projectDir, fixture: null, unattended: cliStep, acceptPartialRanking: Boolean(args['accept-partial-ranking']), appVersion: app.version, allRolesModel: Boolean(args['all-roles-model']) });
      conf.project_id = null;
      if (PROJECT_BY === 'kit') {
        const add = exec(app.cli, ['project', 'add', projectDir, '--json', '--no-bootstrap'], { env: daemonEnv, exactEnv: true, timeoutMs: 60000 });
        let out = null;
        try {
          out = JSON.parse(add.stdout);
        } catch {
          // not JSON
        }
        const pid = out?.project_id ?? out?.id ?? out?.data?.project_id ?? out?.data?.id ?? out?.result?.project_id ?? null;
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
      if (CHECK_ENGINE && expectedEngine(setup)) {
        result.engine_check = await probeEngine(client, setup);
        log(`  engine check: expected ${result.engine_check.expected}, sealed on ${result.engine_check.engine ?? '?'} (asked ${result.engine_check.requested ?? '?'})${result.engine_check.problem ? ` -- ${result.engine_check.problem}` : ''}`);
        if (result.engine_check.problem) result.setup_record.problems.push(`engine check: ${result.engine_check.problem}`);
      }
      // The run's data folder is new: its prompts are here before the person opens the app. This is
      // before the run's clock starts, so the time is only in prompt_download.
      result.prompt_download = await waitForPrompts({ client, home });
      log(`  prompts in the run's folder: ${result.prompt_download.ok ? `${result.prompt_download.prompts} (${result.prompt_download.source}), after ${result.prompt_download.seconds}s` : `FAILED: ${result.prompt_download.problems.join('; ')}`}`);
      if (!result.prompt_download.ok) result.setup_record.problems.push(`role prompts: ${result.prompt_download.problems.join('; ')}`);
    } finally {
      await stopDaemon(own, client);
    }
    const problems = [...conf.problems, ...result.setup_record.problems];
    log(`  automation level ${conf.automation_level}; ranking ${result.ranking.id}; orchestrator -> ${roles.orchestrator.account} / ${roles.orchestrator.model}`);
    log(`  unattended setup: ${result.setup_record.unattended?.steps?.map?.((x) => `${x.command.replace('tamma unattended ', '')} ${x.ok ? 'ok' : `exit ${x.exit}`}`).join(', ') ?? '(see results)'}`);
    if (conf.ranking_left_out?.length) log(`  ranking left out (registered after the save): ${conf.ranking_left_out.join(', ')}`);
    if (problems.length) return stopBeforeStart(problems);
    await waitFolderFree(home);

    // ---- 2. the tool server (AX by default; XCUITest when tool_server.kind is "xcuitest") -------
    try {
      if (KIND === 'ax') {
        server = await startAxToolServer({ bin: built.bin, port: ui.tool_server.port, appPath: app.path, launchEnv: appLaunchEnv(), logFile: result.artifacts.tool_server_log });
      } else {
        // A per-run copy of the .xctestrun with Xcode's own screen capture turned off.
        runXctestrun = prepareXctestrun(built.xctestrun, `run-${id}-${stamp}`);
        server = await startToolServer({ xctestrun: runXctestrun, port: ui.tool_server.port, appPath: app.path, launchEnv: appLaunchEnv(), logFile: result.artifacts.tool_server_log, readyTimeoutMs: ui.tool_server.ready_timeout_s * 1000 });
      }
    } catch (e) {
      if (e.permission) return stopBeforeStart([], [{ what: e.permission.what, app: KIND === 'ax' ? (allowed.app ?? 'the app that runs the runner') : 'Xcode (xcodebuild UI test runner)', pane: e.permission.what === 'automation_mode' ? 'an admin password prompt / automationmodetool (Automation Mode)' : 'System Settings > Privacy & Security > Accessibility', message: e.permission.message }]);
      throw e;
    }
    tools = await ToolClient.connect(ui.tool_server.port);
    const ping = await tools.call('ping');
    if (!ping.ok) throw new Error(`the tool server does not answer: ${ping.error}`);
    log(`  UI tool server ready on 127.0.0.1:${ui.tool_server.port}`);

    // Placement check before any AI usage: open the app once on a scratch data folder (not the
    // run's, so the person's launch stays the first), move its window to the main display, check
    // it, quit it.
    {
      const scratch = `${home}-placement`;
      fs.mkdirSync(scratch, { recursive: true });
      const l = await tools.call('launch', { env: { TAMMA_HOME: scratch }, timeout: 60 }, { timeoutMs: 120000 });
      const placed = l.ok ? await placeAndCheck({ placer, appPath: app.path, call: (c, a) => tools.call(c, a, { timeoutMs: 60000 }) }) : { ok: false, problem: `the app did not open: ${l.error}` };
      await tools.call('terminate', QUIT, { timeoutMs: 90000 });
      await stopDesktopDaemon(scratch, () => {});
      result.placement_check = placed;
      log(`  placement check: ${placed.ok ? `ok (window ${placed.window_frame?.join(',')} on the main display ${placed.main_display?.join(',')})` : `FAILED: ${placed.problem}`}`);
      if (!placed.ok) {
        await stopToolServer(server, tools);
        server = null;
        return stopBeforeStart([`window placement: ${placed.problem}`]);
      }
    }
    if (CHECK) {
      // The app on the run's own data folder, as the person will open it: it connects, its daemon
      // runs on that folder, and its window tree is kept for reading (no AI calls, no clicks).
      const l = await tools.call('launch', { timeout: 60 }, { timeoutMs: 120000 });
      const conn = l.ok ? await tools.call('wait_for', { target: { role: 'text', label_contains: 'Connected' }, timeout: 40 }, { timeoutMs: 60000 }) : null;
      const tree = l.ok ? await tools.call('tree', { max_nodes: 800 }, { timeoutMs: 60000 }) : null;
      const treeFile = path.join(workDir, 'check-run-folder-tree.txt');
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(treeFile, tree?.ok ? tree.result.lines : String(tree?.error ?? l.error ?? ''));
      const ps = exec('/bin/ps', ['-axo', 'command']).stdout ?? '';
      const daemonOnFolder = ps.split('\n').some((x) => /\/MacOS\/tammad run /.test(x) && x.includes(`--home ${home}`));
      // Does the app's own daemon find the orchestrator's coding tool and its sign-in? (Starts the
      // tool's program once; the check's folder is thrown away.)
      let agent = null;
      if (conn?.ok && conn.result?.found) {
        const dc = await DaemonClient.connect(home).catch((e) => ({ error: e }));
        if (dc.error) agent = { error: String(dc.error.message ?? dc.error) };
        else {
          const c = await dc.tryCall('provider.account.setup.check', { instance_id: roles.orchestrator.account }, { timeoutMs: 90000 });
          agent = c.ok ? { account: roles.orchestrator.account, program_found: Boolean(c.result.binary?.program), program_version: c.result.binary?.version ?? null, signed_in: c.result.auth?.state ?? null, ready: c.result.ready ?? null } : { account: roles.orchestrator.account, error: c.error };
          dc.close?.();
        }
      }
      const quit = await tools.call('terminate', QUIT, { timeoutMs: 90000 });
      await stopDesktopDaemon(home, () => {});
      recordAgentStarts();
      result.app_check = { opened: l.ok, connected: Boolean(conn?.ok && conn.result?.found), daemon_on_run_folder: daemonOnFolder, orchestrator_agent: agent, quit: quit.ok ? quit.result : quit.error, tree_file: treeFile };
      log(`  app on the run's folder: ${l.ok ? 'opened' : `did not open (${l.error})`}, ${result.app_check.connected ? 'connected' : 'NOT connected'}, daemon ${daemonOnFolder ? 'on the run folder' : 'NOT on the run folder'}; orchestrator's tool: ${agent ? JSON.stringify(agent) : 'not checked'}; tree -> ${treeFile}`);
      await stopToolServer(server, tools);
      server = null;
      return stopBeforeStart([]);
    }

    // The placement check (and any earlier run) left window state behind: this run starts with none.
    result.app_storage = await clearAppStorage({ keepIn: path.join(workDir, 'app-storage-before') });
    log(`  app window storage: ${result.app_storage.cleared.length ? `cleared (${result.app_storage.cleared.join(', ')})` : 'already empty'}`);

    // ---- 3. recording, the observer, and the person ---------------------------------------------
    fs.mkdirSync(resultsDir, { recursive: true });
    // A long run (a big task) takes a frame every 1 s instead, to keep the frames folder small.
    const frameInterval = task.limits?.video_frame_interval_s ?? (limits.on_time_minutes > 60 ? Math.max(1, ui.recording.frame_interval_s) : ui.recording.frame_interval_s);
    recorder = new WindowRecorder({ outFile: videoFile, rawDir: path.join(workDir, 'video'), interval: frameInterval, width: ui.recording.frame_width, method: WANT_VIDEO });
    await recorder.start(tools);
    log(`  recording (the Tamma window only, every ${frameInterval}s) -> ${videoFile}`);
    // The tool server serves one client at a time: hand it over to the person.
    tools.close();
    tools = null;

    observer = new Observer({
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
    result.machine_load = loadRecord();
    loadTimer = setInterval(() => loadSample(result.machine_load), 20000);
    loadTimer.unref();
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
      source: 'ui-person',
    });
    const mcpCfg = {
      port: ui.tool_server.port,
      shots_dir: path.join(workDir, 'shots'),
      trees_dir: path.join(workDir, 'trees'),
      timeline_file: path.join(workDir, 'timeline.jsonl'),
      defects_file: path.join(workDir, 'defects.jsonl'),
      requirements_file: path.join(workDir, 'requirements-faults.jsonl'),
      finish_file: path.join(workDir, 'finish.json'),
      project_dir: projectDir,
      deadline_ms: deadlineMs,
      limit_ms: policy.limits.run_timeout_minutes * 60000, // from the moment the request is sent
      wait_max_s: ui.limits.person_wait_max_s,
      screenshot_after_actions: ui.screenshots.after_each_action,
      screenshot_width: ui.screenshots.width,
      app_path: app.path,
      placer,
      placement_file: path.join(workDir, 'placement.jsonl'),
      request: task.request,
      request_sent_file: path.join(workDir, 'request-sent'),
    };
    // v0.1.24 (#257): Add project has a field for a typed path; the person uses it first and the
    // folder dialog only as the fallback.
    const typedPath = (() => {
      const [x, y, z] = String(app.version).split('.').map((n) => Number.parseInt(n, 10) || 0);
      return x > 0 || y > 1 || (y === 1 && z >= 24);
    })();
    result.project_add_method_offered = PROJECT_BY === 'kit' ? 'added by the kit' : typedPath ? 'typed path first, folder dialog as fallback' : 'folder dialog';
    const prompt = buildPersonPrompt({ task, policy, projectDir, home, timeoutMinutes: policy.limits.run_timeout_minutes, projectAdded: PROJECT_BY === 'kit', typedPath });
    fs.writeFileSync(path.join(workDir, 'person.prompt.md'), prompt);
    let endedSeen = null;
    const stopCheck = () => {
      const isoViol = observer.isolationViolation();
      if (isoViol) return isoViol;
      if (!fs.existsSync(mcpCfg.request_sent_file) && observer.events.some((e) => e.type === 'ORC.MESSAGE.SUBMITTED' && e.payload?.author === 'user')) fs.writeFileSync(mcpCfg.request_sent_file, nowIso());
      if (submittedMismatch(observer.events, task.request)) return 'the first message the app received is not the request';
      const ended = observer.workEnded();
      if (!ended) {
        endedSeen = null; // the run was resumed after an end; wait for a new end
        return null;
      }
      endedSeen ??= Date.now();
      return Date.now() - endedSeen > ui.limits.stop_after_work_ended_minutes * 60000 ? `work ended (${ended.how}) ${ui.limits.stop_after_work_ended_minutes} min before and the person had not finished` : null;
    };
    // A long run may need more resumes of the person's session (task.json limits.ui_person_max_resumes).
    const pb = personBase();
    const personCfg = {
      ...pb,
      max_resumes: task.limits?.ui_person_max_resumes ?? ui.person.max_resumes,
      // Its temp files and caches go into the run's sandbox; its sign-in stays where it is.
      env: { ...(pb.env || {}), ...tempEnvFor(sb) },
      // ...and it runs under the run's write sandbox (its sign-in folder writable).
      ...(withKitWrap(pb).wrap ? { wrap: withKitWrap(pb).wrap } : {}),
    };
    person = await runPerson({ personCfg, mcpCfg, answerServer, prompt, workDir, deadlineMs: () => (deadlineMs = runDeadline(mcpCfg)), stopCheck, log });
    deadlineMs = runDeadline(mcpCfg);
    stoppedWaitingMs = Date.now();
    loadSample(result.machine_load);
    clearInterval(loadTimer);
    log(`  machine load: ${result.machine_load.start} at the start, mean ${result.machine_load.mean}, highest ${result.machine_load.max} (${result.machine_load.cores} cores)`);
    result.person_agent = { ...person, rules: PERSON_RULES };
    log(`  person finished: ${person.finish ? `${person.finish.outcome} — ${mask(person.finish.summary).slice(0, 200)}` : `no finish (${person.stopped_by_runner ?? 'stopped'})`}`);

    // 1. Record terminal outcome from person/finish FIRST, before observer shutdown, Desktop stop,
    // or replay, so a throw or late completion during shutdown never erases an explicit timeout.
    classification = recordTerminalOutcome({ result, person, deadlineMs, stoppedWaitingMs });
    let timeoutFailureRecorded = false;
    if (classification.timedOut && (classification.explicitTimeout || person.finish?.outcome !== 'done')) {
      fail('timeout', `not finished after ${policy.limits.run_timeout_minutes} minutes (${classification.timeoutSource})`, person.finish?.summary ?? person.sessions.at(-1)?.last_text ?? '');
      timeoutFailureRecorded = true;
    }
    workflowId = observer.workflowId();
    projectId = observer.projectId();
    requestAt = observer.events.find((e) => e.type === 'ORC.MESSAGE.SUBMITTED' && e.payload?.author === 'user')?.recorded_at ?? null;
    classification = applyEarlyClassification({
      result,
      person,
      workflowId,
      blockingGaps: [],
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
    saveCheckpoint();

    // ---- 4. read the app's numbers, then close everything (own bounded cleanup window) -----------
    // The run timeout cap governs only the run (person + app work); cleanup gets its own bounded
    // 3-minute window, and post-run evaluation + judges get a separate 15-minute scoring budget
    // so a slow run still shuts down cleanly and gets scored.
    const cleanupCapMs = Date.now() + CLEANUP_BUDGET_MS;
    const stepCap = (maxMs) => remainingBudgetMs(cleanupCapMs, { minMs: 5_000, maxMs });
    log(`  post-run: stopping observer and app (cleanup cap ${Math.round(CLEANUP_BUDGET_MS / 1000)}s)`);
    let finalStatus = null;
    try {
      await withStepTimeout(() => observer.pollOnce(), stepCap(15_000), 'observer.pollOnce');
      workflowId = observer.workflowId();
      projectId = observer.projectId();
      if (workflowId && observer.client) {
        const s = await withStepTimeout(() => observer.call('workflow.status', { workflow_id: workflowId }), stepCap(15_000), 'workflow.status');
        if (s.ok) finalStatus = s.result;
      }
      await withStepTimeout(() => observer.stop(), stepCap(15_000), 'observer.stop');
      await withStepTimeout(() => observerRun, stepCap(10_000), 'observer.run');
    } catch (e) {
      fail('post_run_timeout', 'observer shutdown stalled', e.message || String(e));
      observer.stopped = true;
      try { observer.client?.close(); } catch {}
    }
    result.observer = { connected_at: observer.connectedAt, errors: observer.errors, turns_mapped: Object.keys(observer.turnMap).length };
    if (observer.worktreeChecks.length) result.isolation.worktree_checks = observer.worktreeChecks;
    if (observer.isolationViolations.length) {
      result.isolation.ok = false;
      result.isolation.violations = observer.isolationViolations;
      fail('isolation', 'created worktree violated filesystem isolation', observer.isolationViolations.join(' | '));
    }

    tools = await withStepTimeout(() => ToolClient.connect(ui.tool_server.port), stepCap(15_000), 'ToolClient.connect').catch((e) => {
      fail('post_run_timeout', 'tool server reconnect stalled', e.message || String(e));
      return null;
    });
    let term = { ok: false, error: 'tool server unavailable' };
    if (tools) {
      // Times Tamma brought itself to the front and the tool server gave the focus straight back.
      const st = await withStepTimeout(() => tools.call('status', {}, { timeoutMs: 10000 }), stepCap(15_000), 'tools.status').catch(() => ({ ok: false }));
      if (st.ok && st.result.focus_returns) result.focus_returns = st.result.focus_returns;
      const termCap = stepCap(60_000);
      term = await withStepTimeout(() => tools.call('terminate', QUIT, { timeoutMs: termCap }), termCap + 5_000, 'tools.terminate').catch((e) => ({ ok: false, error: e.message || String(e) }));
    }
    if (!term.ok || term.result?.still_running) {
      fail('runner', 'could not quit Tamma Desktop', term.error ?? JSON.stringify(term.result));
      // Stop this run's own benchmark app (never the owner's): SIGTERM, then SIGKILL after 15 s. With
      // Desktop #307 its tammad exits through the parent pipe; stopDesktopDaemon below checks that.
      const exe = path.join(app.path, 'Contents', 'MacOS', 'tamma-desktop');
      const pids = () => exec('/usr/bin/pgrep', ['-f', `^${exe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`]).stdout.trim().split('\n').filter(Boolean).map(Number);
      for (const p of pids()) { try { process.kill(p, 'SIGTERM'); } catch {} }
      const end = Date.now() + 15000;
      while (pids().length && Date.now() < end) await sleep(500);
      for (const p of pids()) { try { process.kill(p, 'SIGKILL'); } catch {} }
      result.app_stopped_by_runner = true;
    } else if (term.result?.forced) fail('runner', 'Tamma Desktop did not quit by its own Quit button or a quit request; it was force-quit', JSON.stringify(term.result));
    result.app_quit = term.result ?? null;
    await withStepTimeout(() => stopDesktopDaemon(home, fail), stepCap(35_000), 'stopDesktopDaemon').catch((e) => {
      fail('post_run_timeout', 'stopping Desktop daemon stalled', e.message || String(e));
    });
    const recCap = stepCap(120_000);
    result.video = {
      ...result.video,
      ...(await withStepTimeout(() => recorder.stop(tools, { timeoutMs: recCap }), recCap + 10_000, 'recorder.stop').catch((e) => {
        fail('post_run_timeout', 'video assembly stalled', e.message || String(e));
        return { problems: [e.message || String(e)] };
      })),
    };
    recorder = null;
    await withStepTimeout(() => stopToolServer(server, tools), stepCap(15_000), 'stopToolServer').catch((e) => {
      fail('post_run_timeout', 'stopping tool server stalled', e.message || String(e));
      try { server?.child?.kill('SIGKILL'); } catch {}
    });
    server = null;
    tools = null;
    result.placement = readJsonl(mcpCfg.placement_file);

    // The app's whole event log, read again from a quiet data folder (with the person's own
    // session, as for the daemon driver), plus plan usage after the run.
    log('  post-run: reopening daemon for event log and plan usage');
    const reopenCap = Math.min(cleanupCapMs, Date.now() + 90_000);
    let again = { events: [], plan_usage: [] };
    try {
      again = await withStepTimeout(
        () => reopenAndRead(home, app, setup, conf, result.artifacts.daemon_log, { deadlineMs: reopenCap }),
        Math.max(10_000, reopenCap - Date.now() + 10_000),
        'reopenAndRead',
      );
    } catch (e) {
      fail('post_run_timeout', 'reopening daemon for event log stalled; using observer events', e.message || String(e));
    }
    events = again.events.length >= observer.events.length ? again.events : observer.events;
    result.plan_usage_after = again.plan_usage;
    result.artifacts.events = path.join(workDir, 'events.json');
    fs.writeFileSync(result.artifacts.events, JSON.stringify(events));
    requestAt = events.find((e) => e.type === 'ORC.MESSAGE.SUBMITTED' && e.payload?.author === 'user')?.recorded_at ?? null;

    const metrics = collectMetrics(events, observer.turnMap, { workflowId, projectId, requestAt: requestAt ?? result.started_at, accounts: conf.accounts, pricing });
    result.ai = { ...metrics.ai, cost_note: 'Subscription accounts are not billed per token. cost_usd_est is what the tool reported for the turn, or else what the same tokens cost at API list price. A model with no price shows as unknown.' };
    result.app_side = metrics.app_side;
    result.internal_reviews = metrics.internal_reviews;
    result.event_counts = metrics.event_counts;
    // Which roles ran on another account or model than the chosen one, and the app's reason.
    result.role_fallbacks = roleFallbacks(events, { account: result.orchestrator.account, model: result.orchestrator.model });
    // Which engine each Tamma AI root run used (TAMMA_AI.RUN.ENGINE, written by the daemon only).
    // engine_mismatch is a confound next to the result, never a pass or a fail.
    // Which account/model each kind of work actually ran on (the matrix varies the orchestrator only).
    result.stage_models = stageModels(events);
    result.coding_models = codingModels({ stageModels: result.stage_models, ai: result.ai, orchestrator: result.orchestrator, setup: result.setup });
    result.all_roles_model = Boolean(args['all-roles-model']);
    result.engine_by_run = engineRecord(events, setup);
    result.engine_mismatch = result.engine_by_run.engine_mismatch;
    result.workflow = { id: workflowId, definition: finalStatus?.definition_id ?? null, final_status: finalStatus?.status ?? null, stages: (finalStatus?.stages || []).map((st) => ({ stage: st.stage_id, state: st.state, failure: st.failure ?? null })) };
    result.configuration.project_id = projectId;

    // ---- 5. the person's side: actions, needs, defects, timeline -----------------------------
    const timeline = readJsonl(mcpCfg.timeline_file);
    const judgments = readQuestionJudgments(judgmentsFile);
    result.question_judgments = judgments;
    result.artifacts.question_judgments = judgmentsFile;
    result.question_observation = { complete: true, driver: 'ui', observed_events: events.length, judged_questions: judgments.length };
    result.person_actions = personActions(timeline);
    // The app's turn transcripts: the full text of each question, and each turn's model and tool time.
    const turns = turnTranscripts(path.join(home, 'turns', projectId || 'default'));
    result.needed_person = neededPersonFromEvents(events, { workflowId, projectId, task, runId: id, judgments, projectDir, worktreesDir: path.join(home, 'worktrees'), turns }, timeline);
    result.needed_person.cross_check = { app_decisions_resolved: metrics.app_side.decisions_resolved, app_start_approvals: metrics.app_side.start_approvals, app_tool_approvals: metrics.app_side.tool_approval_requests, app_user_questions: metrics.app_side.user_questions };
    result.ui_defects = summarizeDefects(readJsonl(mcpCfg.defects_file));
    applyRequirementsFaults(result, readJsonl(mcpCfg.requirements_file));
    writeJson(timelineFile, buildTimeline({ runId: id, timeline, events, video: result.video?.path ?? null, requestAt }));
    result.timeline_file = timelineFile;

    // ---- 6. what happened (refine classification using recorded stop time) ----------------------
    const exhausted = events.findLast((e) => e.type === 'PROVIDER_FAILOVER.CHAIN.EXHAUSTED' && e.payload?.chainId === 'desktop-orchestrator');
    classification = classifyCliRun({
      person,
      finalStatus,
      orchestratorDone: metrics.done,
      workflowId,
      exhausted: Boolean(exhausted),
      blockingGaps: [],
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
    // Where the time went, per stage: model time, tool or command time, and waiting on the person.
    // Over the same window as wall_time_s (the request until done, or until the kit stopped waiting).
    const windowEnd = requestAt && Number.isFinite(activeTime.wall_time_s) ? new Date(Date.parse(requestAt) + activeTime.wall_time_s * 1000).toISOString() : null;
    result.time_breakdown = timeBreakdown({ events, turns: turnsWithEvents(turns, events, windowEnd), waits: result.needed_person.list, from: windowEnd ? requestAt : null, to: windowEnd });
    if (person.quota_refused) fail('person_quota', "the person agent's account is out of usage; the person never acted (config/ui-driver.json person or BENCH_PERSON_* picks the account)", `${person.account_folder}: ${person.quota_refused.type ?? ''} limit, ${person.quota_refused.reason ?? ''}, resets ${person.quota_refused.resets_at ?? '?'}`);
    if (!requestAt && !person.quota_refused) fail('request', 'the person never sent the request to the Orchestrator', person.finish?.summary ?? person.sessions.at(-1)?.last_text ?? '');
    if (exhausted && !workflowId) fail('quota', "the orchestrator's account is out of usage; the app suspended its turn", String(exhausted.payload?.detail ?? '').slice(0, 600));
    if (classification.timedOut && !timeoutFailureRecorded) {
      fail('timeout', `not finished after ${policy.limits.run_timeout_minutes} minutes (${classification.timeoutSource})`, person.finish?.summary ?? person.sessions.at(-1)?.last_text ?? '');
    } else if (!classification.timedOut && !person.finish && !person.quota_refused) {
      fail('person', `the person's session ended without finish${person.stopped_by_runner ? ` (${person.stopped_by_runner})` : ''}`, person.sessions.at(-1)?.last_text ?? '');
    }
    if (person.finish?.outcome === 'gave_up') fail('escalation', 'the person gave up (the run could not go on)', person.finish.summary);
    if (finalStatus && finalStatus.status !== 'completed') {
      const failedStage = (finalStatus.stages || []).find((st) => st.failure || st.state === 'failed');
      fail('workflow', `the work ended as "${finalStatus.status}"`, JSON.stringify(failedStage?.failure ?? finalStatus.escalation ?? failedStage ?? {}).slice(0, 1200));
    }
    result.outcome = classification.outcome;
    result.end_reason = classification.end_reason;
    saveCheckpoint();
  } catch (e) {
    fail('runner', 'the runner hit an error', e.stack || e);
    applyRequirementsFaults(result, readJsonl(path.join(workDir, 'requirements-faults.jsonl')));
    classification = preserveClassificationOnError({ classification, person, result, deadlineMs, stoppedWaitingMs });
    saveCheckpoint();
  } finally {
    if (answerServer) await withStepTimeout(() => answerServer.close(), 10_000, 'answerServer.close').catch(() => {});
    if (observer && !observer.stopped) await withStepTimeout(() => observer.stop(), 10_000, 'observer.stop').catch(() => {});
    if (server) {
      if (!tools && server.isRunning()) tools = await withStepTimeout(() => ToolClient.connect(ui.tool_server.port), 10_000, 'ToolClient.connect').catch(() => null);
      if (tools) await withStepTimeout(() => tools.call('terminate', QUIT, { timeoutMs: 30000 }), 35_000, 'tools.terminate').catch(() => {});
      await withStepTimeout(() => stopDesktopDaemon(home, fail), 30_000, 'stopDesktopDaemon').catch(() => {});
      if (recorder) result.video = { ...result.video, ...(await withStepTimeout(() => recorder.stop(tools, { timeoutMs: 60000 }), 65_000, 'recorder.stop').catch((e) => ({ problems: [String(e)] }))) };
      await withStepTimeout(() => stopToolServer(server, tools), 15_000, 'stopToolServer').catch(() => { try { server?.child?.kill('SIGKILL'); } catch {} });
    } else if (recorder) {
      result.video = { ...result.video, ...(await withStepTimeout(() => recorder.stop(null, { timeoutMs: 60000 }), 65_000, 'recorder.stop').catch((e) => ({ problems: [String(e)] }))) };
    }
    result.leftover_processes_stopped = await withStepTimeout(() => stopStrays([workDir, home]), 20_000, 'stopStrays').catch(() => []);
    if (runXctestrun) fs.rmSync(runXctestrun, { force: true });
    if (result.setup.backend_version) result.setup.backend_version.after = brainVersion();
    // The seat folder moves to runFolder (the run's record) and a fresh pristine copy takes its
    // place. The app and its daemon have stopped by now.
    if (seatKind && !result.setup.seat_returned) result.setup.seat_returned = finishTestSeat(home, seatKind);
    // Nor does the run folder's own Keychain copy of the Jev key.
    if (result.setup.jev_key) result.setup.jev_key_removed = removeRunJevKey(home);
  }

  // ---- the kit's own mechanical checks, and the judges (separate 15-min scoring budget) --------
  const scoringBudgetEnvMin = Number(process.env.BENCH_SCORING_TIMEOUT_MINUTES);
  const scoringTotalMs = Number.isFinite(scoringBudgetEnvMin) && scoringBudgetEnvMin > 0
    ? scoringBudgetEnvMin * 60_000
    : SCORING_BUDGET_MS;
  const scoring = createScoringBudget(Date.now(), { totalMs: scoringTotalMs });
  try {
    if (baseline) {
      const why = reattachMain(projectDir);
      if (why) fail('runner', 'could not check main out again after the run', why);
      try {
        const evalTimeoutMs = scoring.evalTimeoutMs();
        log(`  post-run: running kit checks (scoring budget ${Math.round(scoring.budgetMs / 1000)}s total, eval cap ${Math.round(evalTimeoutMs / 1000)}s)`);
        const ev = await evaluateBounded({ task, projectDir, baseline, workDir, timeoutMs: evalTimeoutMs, skipQuality: false, ...(sb ? { env: sb.env({ keepHome: true }), wrap: SANDBOX.wrapChecks ? sb.wrap : null } : {}) });
        if (!ev.ok || !ev.evaluation) {
          fail(ev.timedOut ? 'post_run_timeout' : 'judge', ev.timedOut ? 'kit checks timed out in scoring budget' : 'checking the outcome failed', ev.error || 'unknown error');
          result.kit_checks = {
            pass: false,
            acceptance: null,
            checks: [],
            error: ev.error || 'evaluation failed',
          };
        } else {
          const evaluation = ev.evaluation;
          if (ev.qualityTimedOut) {
            log(`  post-run: engineering quality checks timed out at eval cap; keeping completed pass/fail checks`);
          }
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
          saveCheckpoint();
          const testsCheck = evaluation.checks.find((c) => c.id === 'npm_test_on_main');
          // Post-run UI quality check (jump detection + Astra vision review), bounded to <= 5 min
          // inside the separate 15-min scoring budget.
          if (result.video?.playable && result.video?.path && scoring.remainingMs() > 15_000) {
            try {
              const uiqTimeoutMs = Math.min(UI_QUALITY_MAX_MS, scoring.remainingMs());
              const uiTimeline = result.timeline_file && fs.existsSync(result.timeline_file) ? readJson(result.timeline_file) : null;
              const uiq = await runUiQualityCheck({
                videoPath: result.video.path,
                timeline: uiTimeline,
                videoStartedAt: result.video.started_at ?? null,
                outDir: path.join(workDir, 'ui-quality'),
                skipVision: !JUDGE,
                timeoutMs: uiqTimeoutMs,
                log,
              });
              result.ui_quality = uiq;
              if (!uiq.skipped) {
                result.kit_checks.checks.push({
                  id: 'ui_quality',
                  ok: uiq.ok,
                  detail: uiq.detail,
                  vision_review: uiq.vision_review ?? uiq.visual_review?.status ?? 'skipped',
                  passed: uiq.passed,
                  total: uiq.total,
                  findings: uiq.findings,
                  contact_sheets: uiq.contact_sheets,
                });
                if (!uiq.ok) {
                  result.kit_checks.pass = false;
                  fail('ui_quality', 'UI quality check found confirmed defect(s)', uiq.detail);
                }
              }
              saveCheckpoint();
            } catch (e) {
              fail('ui_quality', 'UI quality check failed to run', e.stack || e);
            }
          }
          try {
            // A test seat's folder has been moved to the run's record by now, and a fresh one is at home.
            const data = [result.artifacts.data_folder, home].find((d) => d && fs.existsSync(storeOf(d)));
            const refused = applyTestsEdited(result, testsEditedRefusals(events, { store: storeOf(data), projectDir }));
            if (refused) fail('false_refusal', 'Tamma refused correct work as "tests edited" though no test file had changed', refused);
          } catch (e) {
            fail('kit_check', 'the "tests edited" refusals could not be checked', e.stack || e);
          }
          log(`  post-run: kit checks ${result.kit_checks.pass ? 'pass' : 'FAIL'} (${Math.round(scoring.remainingMs() / 1000)}s left in scoring budget for judges)`);
          result.verdicts = await judgeRunAsync({
            task,
            projectDir,
            baseline,
            judges: (roles.judges || []).map((j) => withKitWrap({ ...j, env: { ...(j.env || {}), ...tempEnvFor(sb) } })),
            workDir,
            enabled: JUDGE && Boolean(workflowId),
            orchestratorSaidDone: result.orchestrator_done.said_done,
            kit: { tests_pass: testsCheck ? testsCheck.ok : null, checks_pass: evaluation.done_correct },
            deadlineMs: scoring.deadlineMs,
            log,
          });
          for (const [name, j] of Object.entries(result.verdicts?.judges || {})) {
            if (j?.status === 'timeout') fail('post_run_timeout', `judge ${name} hit scoring time cap`, j.why || '');
          }
          if (result.orchestrator_done.said_done && !evaluation.done_correct) {
            const failed = evaluation.checks.filter((c) => !c.ok);
            fail('done', `the orchestrator said done, but the kit's checks fail: ${failed.map((c) => c.id).join(', ')}`, failed.map((c) => `${c.id}: ${c.detail}`).join(' | ').slice(0, 1500));
          }
          for (const name of result.verdicts.false_done_according_to || []) fail('done', `false "done" according to judge ${name}`, result.verdicts.judges[name].reasons.slice(0, 800));
        }
      } catch (e) {
        fail('judge', 'checking the outcome failed', e.stack || e);
      }
    }
  } finally {
    // Too slow is the kit's own failure, apart from its checks and the judges (who judge the work):
    // later than the on-time limit, or still going at the ceiling.
    Object.assign(result, slowRecord({ limits, wallTimeS: result.wall_time_s, ceilingReached: Boolean(classification?.ceilingReached) }));
    if (result.too_slow) fail('too_slow', tooSlowReason(result));
    // A run that never started always says why (typed: provider_quota with each account's state).
    try {
      const ns = notStartedFailure(result, { events, person });
      if (ns) {
        result.failures.push(ns);
        log(`  ! ${ns.stage}: ${ns.reason}${ns.detail ? ` — ${ns.detail.slice(0, 300)}` : ''}`);
      }
    } catch (e) {
      result.failures.push({ stage: 'not_started', reason: 'the app never started the work; reading why failed', detail: mask(String(e?.message ?? e)).slice(0, 400), at: nowIso() });
    }
    // A request that was not the task's own text (or was stopped before it was sent) is no result.
    checkRequest(result);
    // The leak audit runs after this file is written (runner/lib/run-sandbox.mjs finishRunSandbox):
    // until it has, the result says so, and the import treats a sandboxed run without an audit as a leak.
    if (sb) result.sandbox = { run_root: mask(sb.rr.root), audit: 'pending' };
    recordAgentStarts();
    const probes = (await ctx.writeProbe?.stop()) ?? [];
    ctx.writeProbe = null;
    if (sb && sb.sandboxed) result.write_sandbox_probes = probes.map((p) => ({ ...p, app_write_roots: p.app_write_roots?.map((r) => mask(r)) ?? null, run_folder: p.run_folder ? mask(p.run_folder) : null }));
    // With write roots, the app lets commands write the run folder only when a root holds it: one
    // that does not is a run whose agent could not write its own work, a setup problem.
    if (probes.some((p) => p.run_folder_in_roots === false)) {
      markInvalid(result, "the app's run folder is outside TAMMA_SANDBOX_WRITE_ROOTS: the agent's commands could not write its own work");
    }
    // Which agents' writes the run's sandbox capped, from evidence (runner/lib/run-sandbox.mjs
    // agentWriteSandbox): the shims' start log for the wrapped CLIs, the probe for Claude.
    try {
      const used = new Set([roles.orchestrator.account, ...Object.values(result.stage_models || {}).flatMap((on) => Object.keys(on).map((k) => k.split('/')[0]))]);
      const accounts = [...used].map((a) => ranking.accounts.find((x) => x.account === a) ?? { account: a, driver: null });
      const w = sb ? agentWriteSandbox(SANDBOX, accounts, { wrapped: result.agent_sandbox?.wrapped ?? [], started: result.agent_sandbox?.started_clis ?? [], probes, inside: [sb.rr.local, sb.rr.projects] }) : { value: 'off', gaps: [] };
      result.agent_write_sandbox = w.value;
      result.agent_write_sandbox_gaps = w.gaps;
    } catch {
      result.agent_write_sandbox = 'unknown';
    }
    result.coding_models ??= codingModels({ stageModels: result.stage_models, ai: result.ai, orchestrator: result.orchestrator, setup: result.setup });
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
      scoring_budget_s: Math.round(scoring.budgetMs / 1000),
      total_elapsed_s: totalElapsedS,
    };
    result.run_kind = runKind.kind;
    result.run_kind_label = runKind.label;
    result.test_version = result.test_version ?? null;
    result.checks_version = resolveChecksVersion(result);
    writeJson(resultFile, result);
    if (runKind.isDevelopment && !CHECK) {
      try { recordInDevArchive({ result, resultFile }); } catch (e) { log(`  warning: could not update dev archive index: ${e.message}`); }
    }
    try { fs.rmSync(checkpointFile, { force: true }); } catch {}
  }
  const t = result.ai?.totals;
  const codingSummary = formatCodingModels(result.coding_models);
  log(`  orchestrator said done: ${result.orchestrator_done.said_done ? 'yes' : `no (${result.outcome})`} | kit checks: ${result.kit_checks.pass ? 'pass' : 'FAIL'} | on time (${result.on_time_limit_minutes} min): ${result.too_slow ? 'NO, too slow: counts as failed' : 'yes'} | judges: ${Object.entries(result.verdicts?.judges || {}).map(([nm, j]) => `${nm}=${j.status === 'judged' ? `${j.task_done ? 'done' : 'NOT done'}/${j.quality}` : j.status}`).join(', ') || '–'}`);
  const cards = result.needed_person?.run_cards;
  if (cards?.shown) log(`  cards asking how a run goes on: ${cards.shown}, Tamma waited ${cards.waited_s}s on them (${Object.entries(cards.by_reason).map(([k, v]) => `${k} ${v.shown}×, ${v.waited_s}s`).join('; ')}); agents worked ${result.time_breakdown?.wall_clock?.agents_working_s ?? '–'}s`);
  log(`  orchestrator: ${result.orchestrator.account}/${result.orchestrator.model} | coding: ${codingSummary} | message → done: ${result.wall_time_s ?? '–'}s | AI turns: ${t?.turns ?? '–'} | cost est: ${t?.cost_usd_est ?? '–'} | needed the person: ${result.needed_person.total} (waited ${result.needed_person.person_waits?.total_s ?? '–'}s) | person actions: ${result.person_actions?.count ?? '–'} | UI defects: ${result.ui_defects.length}`);
  log(`  video: ${result.video?.path ?? '(none)'}\n  timeline: ${result.timeline_file ?? '(none)'}\n  results: ${resultFile}`);
  return { id, result };
}

/** The Desktop's own daemon runs as its child; make sure it is gone before the folder is reused. */
async function stopDesktopDaemon(home, fail) {
  const pidFile = path.join(home, 'daemon.pid');
  const deadline = Date.now() + 20000;
  let pid = null;
  try {
    pid = JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid ?? null;
  } catch {
    // --desktop-child daemons write no daemon.pid: look for one serving exactly this folder.
    const ps = exec('/bin/ps', ['-axo', 'pid=,command=']).stdout ?? '';
    const hit = ps.split('\n').map((l) => l.trim()).find((l) => /\/MacOS\/tammad run /.test(l) && new RegExp(`--home ${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(l));
    pid = hit ? Number(hit.split(/\s+/)[0]) : null;
    if (!pid) return;
  }
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  while (pid && alive() && Date.now() < deadline) await sleep(500);
  if (pid && alive()) {
    // Only a tammad serving this run's own data folder is ever stopped.
    const cmd = exec('/bin/ps', ['-o', 'command=', '-p', String(pid)]).stdout;
    if (cmd.includes('tammad') && cmd.includes(home)) {
      process.kill(pid, 'SIGTERM');
      const end = Date.now() + 10000;
      while (alive() && Date.now() < end) await sleep(250);
      if (alive()) process.kill(pid, 'SIGKILL');
      fail('runner', "Tamma Desktop's daemon kept running after the app quit; the runner stopped it", `pid ${pid}`);
    }
  }
}

async function waitFolderFree(home) {
  const deadline = Date.now() + 20000;
  while (fs.existsSync(path.join(home, 'daemon.sock')) && Date.now() < deadline) await sleep(250);
}

/** Start the daemon on the finished data folder once more (no app, no AI): the full log and plan usage. */
async function reopenAndRead(home, appInfo, setupObj, conf, logFile, { deadlineMs = Infinity } = {}) {
  await waitFolderFree(home);
  const d = await startDaemon({ tammadBin: appInfo.tammad, home, logFile, env: appEnv(home), extraArgs: daemonArgs(setupObj), allowExisting: true });
  const c = await DaemonClient.connect(home);
  try {
    const events = await replayAll(c);
    const plan_usage = await planUsage(c, conf, { deadlineMs });
    return { events, plan_usage };
  } finally {
    await stopDaemon(d, c);
  }
}

/** Each account's plan usage as the app reads it (percent of the plan window). No AI call. */
async function planUsage(client, conf, { deadlineMs = Infinity } = {}) {
  const out = [];
  for (const a of conf.accounts) {
    const rem = Number.isFinite(deadlineMs) ? deadlineMs - Date.now() : 60000;
    if (Number.isFinite(deadlineMs) && rem <= 3000) {
      out.push({ account: a.account, probed: false, error: 'skipped: post-run time cap reached', live_pct: null, resets_at: null, status: null });
      continue;
    }
    const probeMs = Math.min(60000, Math.max(5000, rem));
    const r = await client.tryCall('provider.quota.probe', { instance_id: a.account }, { timeoutMs: probeMs });
    const snap = await client.tryCall('provider.quota.snapshot', { instance_id: a.account }, { timeoutMs: Math.min(15000, probeMs) });
    const acct = snap.ok ? (snap.result.accounts || []).find((x) => x.instance_id === a.account) : null;
    out.push({ account: a.account, probed: r.ok, error: r.ok ? null : r.error, live_pct: acct?.live?.pct ?? null, resets_at: acct?.live?.resetsAt ?? null, status: acct?.status ?? null });
  }
  return out;
}

// ---- the batch ------------------------------------------------------------------------------
log(`Tamma Desktop benchmark (UI driver) — setup ${setup.id} (${setup.label}), orchestrator ${roles.orchestrator.account}/${orchestratorModel}`);
log(`app ${app.version} at ${app.path}; person agent ${ui.person.model}; tasks ${taskIds.join(',')}; runs ${runNumbers.join(',')}; ${CHECK ? 'CHECK ONLY (no AI calls)' : `REAL RUNS${JUDGE ? ' + judging' : ''}`}`);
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
    exitCode = r.permissions?.length ? 7 : 2;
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
// The batch is over: the owner's Jev key file (if one was read) goes now.
dropOwnerJevKey();
if (!CHECK && fs.existsSync(resultsDir) && fs.readdirSync(resultsDir).some((f) => /^s\d+__.*\.json$/.test(f) && !f.endsWith('.timeline.json'))) {
  const s = exec(process.execPath, [path.join(KIT_DIR, 'runner', 'summarize.mjs'), '--dir', resultsDir]);
  log(`\n${(s.stderr || s.stdout).trim()}`);
}
process.exitCode = exitCode;
// Exit explicitly once the batch finishes and results are written so no stray timer or child pipe
// can keep the runner alive after the run ends.
process.exit(exitCode);
