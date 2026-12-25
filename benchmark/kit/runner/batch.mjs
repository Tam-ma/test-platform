#!/usr/bin/env node
// Runs a benchmark batch one run at a time, in a fixed order, with a cost budget.
//
//   node runner/batch.mjs --name <name> --driver ui|cli|person --models m1,m2 --tasks t1,t2,t3 --runs 3 \
//        --budget 120 [--results-dir <dir>] [--judge] [--tasks-dir <frozen task folders>]
//        [--agent claude|codex|antigravity] (person driver) [--account <app account>] [--all-roles-model] [--ranking <file>]
//        (UI driver: the orchestrator's account, default $BENCH_ACCOUNT, else claude; every kind of work on the chosen model;
//        another accounts file than config/ranking.json)
//
// Order: for each model, run 1 of every task, then run 2 of every task, and so on, so a stop
// partway through still leaves one result per task.
//
// Each run is `node runner/run.mjs --driver <d> --setup <0|1> --tasks <t> --run <n> ...` on its own.
// - CLI driver (--driver cli): takes the UI driver's run arguments (account, ranking, all-roles-model),
//   needs no screen (no unlock waits), runs under `caffeinate -i` only, and keeps its real-money
//   total in logs/chain-real-money-cli.json (apart from the UI chain's).
// - Budget: the batch adds up each finished run's cost (the app's or Claude Code's AI, the person
//   agent, the judges) and starts no new run once it reaches --budget.
// - A results file that already exists is kept (the batch can be restarted).
// - UI driver only:
//   - the whole batch runs under `caffeinate -d -i` (no display or idle sleep while it runs);
//   - before each run it waits until macOS no longer reports the screen as locked (checked every
//     60 s, up to 4 hours). Display sleep or the screen saver can set that flag too;
//   - if macOS reports the screen as locked for more than 2 minutes, the log gets one line starting
//     "NOTIFY:" (once per locked spell) so whoever watches the log can tell the owner;
//   - if the screen locks during a run, that run is marked "aborted_screen_locked", moved to
//     results-ui/attempts/, and run again after the unlock (at most 2 times);
//   - if the person could not add the project in the macOS folder picker (outcome not_started),
//     the run is moved to attempts/ and run again once with --project-by kit.
// - UI driver only: a run that ends gave_up the way the v0.1.23 tabby run did pauses the batch
//   (exit 3; the log gets a "NOTIFY: PAUSED" line): the plan stage escalated with RoundsExhausted,
//   or every plan review asked for changes (2+ rounds, 0 approvals), or the person could answer the
//   clarification questions only through "request revision". Any other failure does not pause.
// - Full-plan rules (UI driver):
//   - --budget is optional (no cap when left out);
//   - a run that ends blocked_by_quota / blocked_by_person_quota is moved to attempts/, the batch
//     waits until that account's limit resets (NOTIFY line), then runs it again: no run is skipped;
//   - --real-money-cap <usd>: real money (Jev calls on the owner's key) is added up across the chain
//     in logs/chain-real-money.json; past the cap the batch pauses (exit 5, NOTIFY line);
//   - a run the kit refuses before it starts (a setup not ready: seat, Lite, Jev thresholds, ...)
//     is not skipped: the batch waits (NOTIFY once per reason, checked again every 10 minutes);
//   - a Jev setup waits for the owner: the file kit/state/jev-ready (made only when the owner says
//     they are ready for the Keychain prompt) or --jev-ready;
//   - at the end of the batch: one "NOTIFY: SETUP DONE" line with passes and said-done-but-failed.
// - A model the kit or the app refuses before the run starts (a setup problem that is not a
//   locked screen) is not retried: its remaining runs are skipped and the reason is recorded.
//
// The batch's own log and state: <BENCH_ROOT>/logs/batch-<name>.log and batch-<name>.json.
import './lib/scrub-startup.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, parseArgs, readJson, runId, sleep, writeJson } from './lib/util.mjs';
import { getCapturedBenchEnv } from './lib/bench-env.mjs';
import { dropOwnerJevKey, readOwnerJevKeyOnce } from './lib/setups.mjs';
import { queryStore } from './lib/store-read.mjs';
import { isTooSlow } from './lib/limits.mjs';
import { checkPlatformReachable, matchesExpectedTaskVersion, parseTaskRef } from './lib/platform.mjs';
import { sweepOld } from './lib/sandbox/index.mjs';
import { resolveApp } from './lib/app.mjs';


const args = parseArgs(process.argv.slice(2));
const NAME = String(args.name ?? 'batch');
const DRIVER = String(args.driver ?? 'ui');
const SETUP = DRIVER === 'person' ? 0 : Number(args.setup ?? 1);
const MODELS = String(args.models ?? 'claude-opus-5-5').split(',').map((s) => s.trim()).filter(Boolean);
const TASKS = String(args.tasks).split(',').map((s) => s.trim()).filter(Boolean);
const RUNS = Number(args.runs ?? 3);
const BUDGET = Number(args.budget ?? Infinity);
const JUDGE = Boolean(args.judge);
const AGENT = args.agent ? String(args.agent) : null; // person driver only: claude (default), codex or antigravity
const ACCOUNT = String(args.account ?? process.env.BENCH_ACCOUNT ?? 'claude'); // UI driver only: the orchestrator's account in the app
const ALL_ROLES = Boolean(args['all-roles-model']); // UI driver only: every kind of work on the chosen model
const RESULTS = DRIVER === 'ui' ? path.resolve(args['results-dir'] ?? path.join(BENCH_ROOT, 'results-ui')) : DRIVER === 'cli' ? path.resolve(args['results-dir'] ?? path.join(BENCH_ROOT, 'results-cli')) : path.resolve(args['results-dir'] ?? path.join(BENCH_ROOT, 'results'));
// The CLI driver runs the same person and app setup as the UI driver: it takes the same run arguments.
const UI_LIKE = DRIVER === 'ui' || DRIVER === 'cli';
// UI (main), CLI, and setup-0 person drivers all pull frozen tasks from the test platform.
const PLATFORM_DRIVERS = new Set(['ui', 'cli', 'person']);
const TASKS_DIR = args['tasks-dir'] ? path.resolve(String(args['tasks-dir'])) : null;
const TIMEOUT_MINUTES = args['timeout-minutes'] !== undefined ? Number(args['timeout-minutes']) : null;
const LOG = path.join(BENCH_ROOT, 'logs', `batch-${NAME}.log`);
const STATE = path.join(BENCH_ROOT, 'logs', `batch-${NAME}.json`);
const UNLOCK_WAIT_MS = 4 * 3600 * 1000;
// Jev setups (4-9): the owner's Jev key is read from the Keychain once for the whole batch (one
// "click Allow" prompt), only when the batch is started with --jev-ready (the owner said they are
// ready for the prompt). Each run gets the key file's path in BENCH_JEV_KEY_FILE, never the key.
const SETUP_DEF = (readJson(path.join(KIT_DIR, 'config', 'setups.json')).setups || []).find((s) => s.id === SETUP) ?? null;
const JEV_READY = Boolean(args['jev-ready']);
const JEV_READY_FILE = path.join(KIT_DIR, 'state', 'jev-ready');
const REAL_MONEY_CAP = args['real-money-cap'] !== undefined ? Number(args['real-money-cap']) : null;
const REAL_MONEY_FILE = path.join(BENCH_ROOT, 'logs', DRIVER === 'cli' ? 'chain-real-money-cli.json' : 'chain-real-money.json');
const BLOCKED_RECHECK_MS = 10 * 60 * 1000;
const QUOTA_SLACK_MS = 5 * 60 * 1000;
const told = new Set();
/** One NOTIFY line per distinct message for the whole batch. */
const notifyOnce = (msg) => {
  if (told.has(msg)) return;
  told.add(msg);
  log(`NOTIFY: ${msg}`);
};
/** When the account that stopped this run gets its limit back (ms), or null when unknown. */
function quotaResetsAt(r) {
  if (r.outcome === 'blocked_by_person_quota') {
    const t = Date.parse(r.person_agent?.quota_refused?.resets_at ?? '');
    return Number.isFinite(t) ? { at: t, account: `the person (${r.person_agent?.account ?? 'person account'})` } : null;
  }
  const usage = r.plan_usage_after || [];
  const orch = usage.find((u) => u.account === r.orchestrator?.account);
  const out = usage.filter((u) => u.status === 'exhausted' || (typeof u.live_pct === 'number' && u.live_pct >= 100));
  const pick = orch && (orch.status === 'exhausted' || orch.live_pct >= 100) ? orch : out.sort((a, b) => (b.resets_at ?? 0) - (a.resets_at ?? 0))[0];
  return pick?.resets_at ? { at: pick.resets_at, account: pick.account } : null;
}
async function waitUntil(ms) {
  while (Date.now() < ms) await sleep(Math.min(5 * 60 * 1000, Math.max(1000, ms - Date.now())));
}
function addRealMoney(r) {
  // Billed calls plus the estimate for rejected calls recorded at $0 (setups.mjs estimateRejectedJevCost).
  const usd = Number(r.jev?.real_money_usd ?? r.jev?.totals?.cost_usd ?? 0) || 0;
  const cur = fs.existsSync(REAL_MONEY_FILE) ? JSON.parse(fs.readFileSync(REAL_MONEY_FILE, 'utf8')) : { jev_usd: 0, runs: 0 };
  cur.jev_usd += usd;
  cur.runs += 1;
  cur.updated_at = new Date().toISOString();
  fs.writeFileSync(REAL_MONEY_FILE, JSON.stringify(cur, null, 2));
  return cur.jev_usd;
}

const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : { name: NAME, spent_usd: 0, runs: [], skipped_models: {} };
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
// One app version for the whole batch, resumes included: the first start records it (from
// --app-version / BENCH_APP_VERSION, else the app the runs would use) and every run is pinned to
// it, so a newer build downloaded mid-batch stops the run instead of mixing versions.
const APP_VERSION = (() => {
  const given = args['app-version'] ?? process.env.BENCH_APP_VERSION ?? null;
  if (given && state.app_version && String(given) !== state.app_version) console.log(`note: this batch started on app ${state.app_version}; continuing on ${given} as asked`);
  if (given) return String(given);
  if (state.app_version) return state.app_version;
  try { return resolveApp(args.app).version ?? null; } catch { return null; }
})();
if (APP_VERSION && state.app_version !== APP_VERSION) { state.app_version = APP_VERSION; save(); }
const log = (line) => {
  const l = `[${new Date().toISOString()}] ${line}`;
  console.log(l);
  fs.appendFileSync(LOG, `${l}\n`);
};

const LOCK_MSG = 'macOS reports the screen as locked (display sleep or screen saver may cause this)';
const LOCK_NOTIFY_MS = 2 * 60 * 1000;
let lockedSince = null;
let lockNotified = false;
/** Reads macOS's CGSSessionScreenIsLocked flag, and logs one NOTIFY line once it has been set for 2 minutes. */
const screenLocked = () => {
  const locked = /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(spawnSync('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], { encoding: 'utf8' }).stdout ?? '');
  if (!locked) {
    lockedSince = null;
    lockNotified = false;
    return false;
  }
  lockedSince ??= Date.now();
  if (!lockNotified && Date.now() - lockedSince > LOCK_NOTIFY_MS) {
    lockNotified = true;
    log(`NOTIFY: ${LOCK_MSG}, for more than 2 minutes (since ${new Date(lockedSince).toISOString()}). Batch ${NAME} is paused until it clears.`);
  }
  return true;
};

/** The owner's own Tamma Desktop (any tamma-desktop process that is not a benchmark copy). Both
 * apps share one single-instance socket (/tmp/dev_tamma_desktop_si.sock, from the identifier compiled
 * into the app, which the bench copy's Info.plist change does not touch), so a run cannot start while
 * it is open. */
// Since Desktop #264 (v0.1.25, the only releases the chain runs) only another benchmark copy blocks
// a run; the owner's own app may stay open. (Name kept: callers wait on these pids.)
const ownerAppPids = () => {
  const r = spawnSync('/usr/bin/pgrep', ['-f', '^[^ ]*TammaDesktopBench\\.app/Contents/MacOS/tamma-desktop( |$)'], { encoding: 'utf8' });
  return (r.stdout ?? '').trim().split('\n').filter(Boolean).filter((pid) => !(spawnSync('/bin/ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout ?? '').includes(BENCH_ROOT));
};
/** This kit's own benchmark app and daemon processes (installed under BENCH_ROOT/app), left over
 * when an earlier run's quit failed. Only these are ever stopped by the batch. */
let benchLeftoverStops = 0;
const benchAppPids = () => {
  const r = spawnSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  const appDir = path.join(BENCH_ROOT, 'app') + '/';
  return (r.stdout ?? '').split('\n').map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .filter((m) => m[2].startsWith(appDir) && /TammaDesktopBench\.app\/Contents\/MacOS\/(tamma-desktop|tammad)( |$)/.test(m[2]))
    .map((m) => Number(m[1]));
};
/** Waits while the owner's Tamma Desktop is open (checked every 60 s, up to 4 hours; one NOTIFY line after 2 minutes). */
async function waitOwnerAppClosed() {
  if (!ownerAppPids().length) return true;
  log(`another benchmark copy of Tamma Desktop is running (pid ${ownerAppPids().join(', ')}): the next run waits until it is gone (checked every 60 s, up to 4 hours)`);
  const since = Date.now();
  let told = false;
  while (Date.now() - since < UNLOCK_WAIT_MS) {
    await sleep(60000);
    if (!ownerAppPids().length) {
      log('the other benchmark copy is gone: going on');
      return true;
    }
    if (!told && Date.now() - since > LOCK_NOTIFY_MS) {
      told = true;
      log(`NOTIFY: another benchmark copy of Tamma Desktop has been running for more than 2 minutes, so batch ${NAME} cannot start its next run. It waits until it is gone.`);
    }
  }
  log("the owner's Tamma Desktop stayed open for 4 hours: stopping");
  return false;
}

/** Keeps the display and the Mac awake for the batch's whole length (ends with this process). */
function keepAwake(flags = ['-d', '-i']) {
  const c = spawn('/usr/bin/caffeinate', [...flags, '-w', String(process.pid)], { stdio: 'ignore', detached: false });
  c.unref();
  log(`caffeinate ${flags.join(' ')} running (pid ${c.pid}) for the whole batch`);
}

async function waitUnlocked() {
  if (!screenLocked()) return true;
  log(`${LOCK_MSG}: waiting until it clears (checked every 60 s, up to 4 hours)`);
  const until = Date.now() + UNLOCK_WAIT_MS;
  while (Date.now() < until) {
    await sleep(60000);
    if (!screenLocked()) {
      log('screen unlocked (macOS no longer reports it as locked)');
      return true;
    }
  }
  log(`${LOCK_MSG}, for 4 hours: stopping`);
  return false;
}

/** Why a gave_up run matches the known plan-loop failure (empty: it does not). */
export function loopFailure(r) {
  if (r.outcome !== 'gave_up') return [];
  const why = [];
  const asks = r.needed_person?.list ?? [];
  if (asks.some((x) => x.kind === 'escalation' && /RoundsExhausted/.test(String(x.title)))) why.push('the plan stage escalated with RoundsExhausted');
  const db = r.artifacts?.data_folder && path.join(r.artifacts.data_folder, 'workflows', 'workflows.sqlite');
  if (db && fs.existsSync(db)) {
    const q = (sql) => queryStore(db, sql); // with its WAL (lib/store-read.mjs)
    if (!why.length && q("select 1 from lifecycle_runs where stage_id='plan' and outcome='RoundsExhausted'").length) why.push('the plan stage escalated with RoundsExhausted');
    const planIds = new Set(q("select document_id from documents where document_type='plan'").map((x) => x.document_id));
    const verdicts = q("select envelope from documents where document_type='review' order by ord").map((x) => JSON.parse(x.envelope)).filter((e) => (e.inputIds || []).some((i) => planIds.has(i))).map((e) => e.body?.verdict);
    if (verdicts.length >= 2 && verdicts.every((v) => v !== 'approve' && v !== 'approved')) why.push(`every plan review asked for changes (${verdicts.length} rounds, 0 approvals)`);
  }
  const summary = String(r.person_agent?.finish?.summary ?? '');
  const clarifiedByRevision = asks.some((x) => x.kind === 'clarification' && x.answer === 'request_revision') || /(revision request|request(ed)? (a )?revision)[^.]*only (text field|way)|only (text field|way)[^.]*revision/i.test(summary);
  if (clarifiedByRevision) why.push('the person could answer the clarification questions only through "request revision"');
  return why;
}

/** What one run cost: the AI under test, the person agent, and the judges. */
export function runCost(r) {
  const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const ai = n(r.ai?.totals?.cost_usd_est);
  const person = r.person_agent ? n(r.person_agent.cost_usd) || (r.person_agent.sessions || []).reduce((a, s) => a + n(s.cost_usd), 0) : 0;
  const judges = Object.values(r.verdicts?.judges || {}).reduce((a, j) => a + n(j.usage?.cost_usd_reported ?? j.usage?.cost_usd), 0);
  return { ai, person, judges, total: ai + person + judges };
}

function recoverWatchdogResult({ id, model, task, taskSlug, n, file, runLog, startedAt, watchdogMinutes }) {
  const workDirBase = path.join(BENCH_ROOT, DRIVER === 'ui' ? 'work-ui' : DRIVER === 'cli' ? 'work-cli' : DRIVER === 'person' ? 'work-claude-code' : 'work');
  let checkpoint = null;
  try {
    // A sandboxed run's work folder is inside its run root; the runner logs it as "work folder: <dir>".
    const logged = fs.existsSync(runLog) ? [...fs.readFileSync(runLog, 'utf8').matchAll(/^\s*work folder: (.+)$/gm)].map((m) => m[1].trim()).reverse() : [];
    for (const dir of logged) {
      const cp = path.join(dir, 'result-checkpoint.json');
      if (fs.existsSync(cp) && fs.statSync(cp).mtimeMs >= startedAt - 5000) {
        checkpoint = readJson(cp);
        break;
      }
    }
    if (!checkpoint && fs.existsSync(workDirBase)) {
      const dirs = fs.readdirSync(workDirBase)
        .filter((d) => d.startsWith(`${id}__`))
        .map((d) => ({ dir: path.join(workDirBase, d), mtime: fs.statSync(path.join(workDirBase, d)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const { dir } of dirs) {
        const cp = path.join(dir, 'result-checkpoint.json');
        if (fs.existsSync(cp) && fs.statSync(cp).mtimeMs >= startedAt - 5000) {
          checkpoint = readJson(cp);
          break;
        }
      }
    }
  } catch {
    // fall back to minimal record below
  }
  const endedAt = new Date().toISOString();
  const base = checkpoint ?? {
    schema: 'tamma-benchmark-run/2',
    driver: DRIVER,
    run_id: id,
    dry_run: false,
    setup: { id: SETUP, label: SETUP_DEF?.label ?? `setup ${SETUP}` },
    orchestrator: { account: ACCOUNT, model },
    task: { id: taskSlug, slug: taskSlug },
    run_index: n,
    started_at: new Date(startedAt).toISOString(),
    outcome: 'timeout',
    end_reason: 'post_run_watchdog_timeout',
    orchestrator_done: { said_done: false, signal: null, at: null, verdict: null },
    kit_checks: { pass: false, acceptance: null, checks: [] },
    verdicts: null,
    failures: [],
    artifacts: { run_log: runLog },
  };
  base.failures = Array.isArray(base.failures) ? base.failures : [];
  base.failures.push({
    stage: 'post_run_timeout',
    reason: `runner process exceeded ${watchdogMinutes}m hard watchdog cap and was terminated by batch.mjs`,
    detail: `run log: ${runLog}`,
    at: endedAt,
  });
  if (!base.outcome || base.outcome === 'not_started') base.outcome = 'timeout';
  if (!base.end_reason) base.end_reason = 'post_run_watchdog_timeout';
  base.ended_at = endedAt;
  base.total_elapsed_s = Number((Math.max(0, Date.parse(endedAt) - Date.parse(base.started_at || new Date(startedAt).toISOString())) / 1000).toFixed(1));
  writeJson(file, base);
  log(`  WATCHDOG: wrote recovered result for ${id} -> ${file}`);
}

let RUN_ENV = {};
function runOnce(model, task, n, extra = []) {
  const argv = [path.join(KIT_DIR, 'runner', 'run.mjs'), '--driver', DRIVER, '--setup', String(SETUP), '--orchestrator-model', model, '--tasks', task, '--run', String(n), '--yes', ...(APP_VERSION ? ['--app-version', APP_VERSION] : []), ...(args.app ? ['--app', String(args.app)] : []), ...(JUDGE ? ['--judge'] : []), ...(TIMEOUT_MINUTES !== null && Number.isFinite(TIMEOUT_MINUTES) ? ['--timeout-minutes', String(TIMEOUT_MINUTES)] : []), ...(UI_LIKE ? ['--orchestrator-account', ACCOUNT, '--accept-partial-ranking', '--results-dir', RESULTS, ...(ALL_ROLES ? ['--all-roles-model'] : []), ...(args.ranking ? ['--ranking', path.resolve(String(args.ranking))] : [])] : ['--results-dir', RESULTS, ...(AGENT ? ['--agent', AGENT] : [])]), ...extra];
  const taskSlug = PLATFORM_DRIVERS.has(DRIVER) ? parseTaskRef(task).slug : String(task).split('@')[0];
  const runLog = path.join(BENCH_ROOT, 'logs', `batch-${NAME}__${runId({ setup: SETUP, orchestratorModel: model, task: taskSlug, run: n })}__${Date.now().toString(36)}.log`);
  const startedAt = Date.now();
  log(`start ${model} ${task} run ${n}${extra.length ? ` (${extra.join(' ')})` : ''} -> ${runLog}`);
  return new Promise((resolve) => {
    const out = fs.openSync(runLog, 'a');
    const child = spawn(process.execPath, argv, {
      cwd: KIT_DIR,
      env: {
        ...process.env,
        ...(PLATFORM_DRIVERS.has(DRIVER) ? getCapturedBenchEnv() : {}),
        ...(TASKS_DIR ? { BENCH_TASKS_DIR: TASKS_DIR } : {}),
        ...RUN_ENV,
      },
      stdio: ['ignore', out, out],
    });
    let lockedDuring = false;
    let watchdogTimedOut = false;
    let watchdogKillTimer = null;
    // Outer watchdog allows the run timeout + cleanup (3m) + separate scoring budget (10m) + 2m grace,
    // so a slow run that reaches the 30-min cap still gets scored cleanly before the watchdog fires.
    const watchdogMinutes = TIMEOUT_MINUTES !== null && Number.isFinite(TIMEOUT_MINUTES) && TIMEOUT_MINUTES > 0 ? TIMEOUT_MINUTES + 15 : null;
    const watchdog = watchdogMinutes !== null ? setTimeout(() => {
      watchdogTimedOut = true;
      log(`  WATCHDOG: ${task} run ${n} (pid ${child.pid}) exceeded ${watchdogMinutes}m hard cap; terminating runner`);
      try { child.kill('SIGTERM'); } catch {}
      // The UI driver stops the run's processes (10 s grace) and audits the machine on SIGTERM: give it time.
      watchdogKillTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, DRIVER === 'ui' ? 90000 : 10000);
      watchdogKillTimer.unref?.();
    }, watchdogMinutes * 60000) : null;
    watchdog?.unref?.();
    const poll = DRIVER === 'ui' ? setInterval(() => {
      if (!lockedDuring && screenLocked()) {
        lockedDuring = true;
        log(`  ${LOCK_MSG}, during ${task} run ${n}`);
      }
    }, 5000) : null;
    child.on('exit', (code) => {
      if (poll) clearInterval(poll);
      if (watchdog) clearTimeout(watchdog);
      if (watchdogKillTimer) clearTimeout(watchdogKillTimer);
      fs.closeSync(out);
      resolve({ code, lockedDuring, runLog, watchdogTimedOut, watchdogMinutes, startedAt });
    });
  });
}

function archive(id, suffix, outcome, note) {
  const attempts = path.join(RESULTS, 'attempts');
  fs.mkdirSync(attempts, { recursive: true });
  for (const ext of ['.json', '.mov', '.timeline.json']) {
    const f = path.join(RESULTS, `${id}${ext}`);
    if (!fs.existsSync(f)) continue;
    const to = path.join(attempts, `${id}.${suffix}${ext}`);
    if (ext === '.json') {
      const r = JSON.parse(fs.readFileSync(f, 'utf8'));
      r.outcome_as_written = r.outcome;
      r.outcome = outcome;
      r.outcome_note = note;
      fs.writeFileSync(to, JSON.stringify(r, null, 2));
      fs.rmSync(f);
    } else fs.renameSync(f, to);
  }
}

/** Pauses the batch (and the chain after it) on the known plan-loop failure. */
function pauseIfLoop(id, file, r) {
  const why = loopFailure(r);
  if (!why.length) return false;
  state.paused = { at: new Date().toISOString(), id, file, why };
  save();
  log(`  ${id}: ${r.outcome}, kit checks ${r.kit_checks?.pass ? 'pass' : 'fail'}; batch total $${state.spent_usd.toFixed(2)}`);
  log(`NOTIFY: PAUSED batch ${NAME} after ${id}: ${why.join('; ')}. Results: ${file}. No further runs start until it is restarted.`);
  return true;
}

async function main() {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  // Startup sweep: run sandboxes older than 24 h that were never retained, whose runner stopped and
  // that nothing uses (crashed or abandoned runs). benchmark/README.md "Sandbox".
  if (DRIVER === 'ui' && process.env.BENCH_SANDBOX !== '0') {
    try {
      const gone = sweepOld();
      if (gone.length) log(`sandbox sweep: removed ${gone.length} old run folder(s): ${gone.join(', ')}`);
      for (const s of gone.skipped ?? []) log(`sandbox sweep: kept ${s.root} (${s.why})`);
    } catch (e) {
      log(`sandbox sweep skipped: ${e.message}`);
    }
  }
  if (!PLATFORM_DRIVERS.has(DRIVER)) {
    const versioned = TASKS.filter((t) => String(t).includes('@'));
    if (versioned.length) {
      notifyOnce(`STOPPED batch ${NAME}: driver "${DRIVER}" does not support versioned task refs (${versioned.join(', ')}); refusing to fall back to local templates or reuse unversioned results.`);
      process.exit(6);
    }
  }
  const verifiedRefsByTask = new Map();
  if (PLATFORM_DRIVERS.has(DRIVER)) {
    try {
      const refs = await checkPlatformReachable(TASKS);
      for (let i = 0; i < TASKS.length; i++) verifiedRefsByTask.set(TASKS[i], refs[i]);
      log(`test platform ready: ${refs.map((r) => r.reference).join(', ')}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notifyOnce(`STOPPED batch ${NAME}: ${msg}`);
      process.exit(6);
    }
  }
  if (DRIVER === 'ui') keepAwake();
  else if (DRIVER === 'cli') keepAwake(['-i']); // the screen may lock and the display sleep; the Mac must not
  let jevEnv = {};
  if (SETUP_DEF?.jev) {
    let k = null;
    for (;;) {
      if (!JEV_READY && !process.env.BENCH_JEV_KEY_FILE && !fs.existsSync(JEV_READY_FILE)) {
        notifyOnce(`BLOCKED batch ${NAME}: setup ${SETUP} (${SETUP_DEF.label}) uses Jev and waits for the owner to be ready for the Keychain prompt (kit/state/jev-ready). Nothing is read until then.`);
        await sleep(60000);
        continue;
      }
      k = readOwnerJevKeyOnce({ log });
      if (!k.problem) break;
      notifyOnce(`BLOCKED batch ${NAME}: the Jev key could not be read: ${k.problem}. Waiting for the owner to be ready again (kit/state/jev-ready).`);
      fs.rmSync(JEV_READY_FILE, { force: true });
      dropOwnerJevKey();
      await sleep(60000);
    }
    jevEnv = { BENCH_JEV_KEY_FILE: k.file };
    log('Jev key read once for this batch (kept in a 0600 file under BENCH_ROOT, deleted when the batch ends)');
  }
  RUN_ENV = jevEnv;
  log(`batch ${NAME}: driver ${DRIVER}, setup ${SETUP}, models ${MODELS.join(',')}, tasks ${TASKS.join(',')}, runs ${RUNS}, budget $${BUDGET}, results ${RESULTS}${TASKS_DIR ? `, tasks from ${TASKS_DIR}` : ''}; spent so far $${state.spent_usd.toFixed(2)}`);
  for (const model of MODELS) {
    for (let n = 1; n <= RUNS; n++) {
      for (const task of TASKS) {
        if (state.skipped_models[model]) continue;
        const taskSlug = PLATFORM_DRIVERS.has(DRIVER) ? parseTaskRef(task).slug : String(task).split('@')[0];
        const id = runId({ setup: SETUP, orchestratorModel: model, task: taskSlug, run: n });
        const file = path.join(RESULTS, `${id}.json`);
        if (fs.existsSync(file)) {
          // A run that never started (for example a --check that hit a busy port) is not a result:
          // set it aside and run it for real instead of keeping it.
          let prior = null;
          try { prior = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
          if (prior?.outcome === 'not_started') {
            const voidDir = path.join(path.dirname(RESULTS), `${path.basename(RESULTS)}-void`);
            fs.mkdirSync(voidDir, { recursive: true });
            fs.renameSync(file, path.join(voidDir, `${id}.not-started-${String(prior.started_at || Date.now()).replace(/[:.]/g, '')}.json`));
            log(`set aside ${id} (outcome not_started; it never ran) and run it`);
          }
        }
        if (fs.existsSync(file)) {
          if (PLATFORM_DRIVERS.has(DRIVER)) {
            const expectedRef = verifiedRefsByTask.get(task) ?? parseTaskRef(task);
            let prior = null;
            try { prior = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
            if (!matchesExpectedTaskVersion(prior, expectedRef)) {
              const gotVer = prior?.task?.version ?? prior?.task_version ?? 'unversioned';
              const gotSha = prior?.starter_sha256 ?? prior?.task?.starter_sha256 ?? 'none';
              notifyOnce(`STOPPED batch ${NAME}: existing result ${file} has task version ${gotVer} (starter ${gotSha}), which does not match requested ${expectedRef.reference} (starter ${expectedRef.expectedSha256 ?? 'unknown'}). Refusing to reuse mismatched result; use a fresh --results-dir.`);
              process.exit(6);
            }
            log(`keep ${id} (results file exists for ${expectedRef.reference})`);
          } else {
            log(`keep ${id} (results file exists)`);
          }
          if (DRIVER === 'ui' && !state.runs.some((x) => x.id === id && x.outcome !== 'archived_v0123')) {
            // A run that finished outside this batch process (the batch was restarted mid-run): count it.
            const r = JSON.parse(fs.readFileSync(file, 'utf8'));
            const cost = runCost(r);
            state.spent_usd += cost.total;
            state.runs.push({ id, model, task, run: n, outcome: r.outcome, kit_pass: r.kit_checks?.pass ?? null, too_slow: isTooSlow(r), cost, spent_after: state.spent_usd, counted_on_keep: true });
            log(`  ${id}: ${r.outcome}, kit checks ${r.kit_checks?.pass ? 'pass' : 'fail'}${isTooSlow(r) ? ', TOO SLOW (counts as failed)' : ''}, cost $${cost.total.toFixed(2)}; batch total $${state.spent_usd.toFixed(2)} (counted on keep)`);
            save();
            if (pauseIfLoop(id, file, r)) return 3;
          }
          continue;
        }
        let extra = [];
        for (let attempt = 1; attempt <= 4; attempt++) {
          if (state.spent_usd >= BUDGET) {
            log(`budget reached: $${state.spent_usd.toFixed(2)} of $${BUDGET}. Stopping.`);
            save();
            return;
          }
          if (DRIVER === 'ui' && (!(await waitUnlocked()) || !(await waitOwnerAppClosed()))) {
            save();
            return;
          }
          const { code, lockedDuring, runLog, watchdogTimedOut, watchdogMinutes, startedAt } = await runOnce(model, task, n, extra);
          if (watchdogTimedOut && !fs.existsSync(file)) {
            recoverWatchdogResult({ id, model, task, taskSlug, n, file, runLog, startedAt, watchdogMinutes });
          }
          if (!fs.existsSync(file)) {
            // Stopped before the run started (no AI usage spent).
            const text = fs.readFileSync(runLog, 'utf8');
            if (DRIVER === 'ui' && (/screen (is|as) locked/i.test(text) || screenLocked())) {
              log(`  not started: ${LOCK_MSG}. Will retry once it clears.`);
              continue;
            }
            if (DRIVER === 'ui' && (/already running/i.test(text) || ownerAppPids().length)) {
              // A benchmark copy left behind by an earlier run (its quit failed) is the kit's own: stop
              // it and retry this same run. The owner's own app is never touched (waitOwnerAppClosed).
              const leftovers = benchAppPids();
              benchLeftoverStops = (benchLeftoverStops || 0) + 1;
              if (benchLeftoverStops > 5) {
                notifyOnce(`BLOCKED batch ${NAME}: a Tamma Desktop copy keeps running between runs after 5 stops (${leftovers.join(', ') || 'owner app'}); nothing is skipped.`);
                await sleep(BLOCKED_RECHECK_MS);
              } else {
                for (const pid of leftovers) { try { process.kill(pid, 'SIGTERM'); } catch {} }
                log(`  not started: a Tamma Desktop copy was already running${leftovers.length ? ` (stopped leftover benchmark copy pid ${leftovers.join(', ')})` : ''}. Retrying the same run.`);
                await sleep(15000);
                for (const pid of benchAppPids()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
              }
              attempt -= 1;
              continue;
            }
            benchLeftoverStops = 0;
            const why = (text.match(/Fix these first:\n([\s\S]*?)\n\s*written:/)?.[1] ?? text.split('\n').filter((l) => /cannot|refus|not start|error/i.test(l)).slice(0, 4).join(' | ') ?? `exit ${code}`).trim().slice(0, 800);
            const missing = text.match(/cannot run yet\. Missing:\n([\s\S]*?)(\n\S|$)/)?.[1]?.trim();
            if (/The kit is set up for Tamma Desktop|Test platform unavailable|Task pull failed|Refusing to start|mismatched result|does not match requested|login probe: the .* cannot run|account probe: the app's/i.test(text) || process.env.BENCH_STOP_ON_REFUSAL === '1') {
              // A wrong app version (or a gated round) never fixes itself by waiting: stop now. A login
              // or account that cannot answer (out of usage until its reset) stops the batch too,
              // with the CLI's error and reset time, instead of spending runs on it.
              const reason = (missing ?? (why || text.trim().split('\n').slice(-3).join(' '))).replace(/\s*\n\s*/g, ' ').slice(0, 900);
              notifyOnce(`STOPPED batch ${NAME}: ${model} setup ${SETUP} was refused before starting (no AI usage): ${reason}`);
              process.exit(6);
            }
            notifyOnce(`BLOCKED batch ${NAME}: ${model} setup ${SETUP} was refused before starting (no AI usage): ${(missing ?? why).replace(/\s*\n\s*/g, ' ').slice(0, 900)}. Waiting (checked again every 10 minutes); nothing is skipped.`);
            await sleep(BLOCKED_RECHECK_MS);
            attempt -= 1;
            continue;
          }
          const r = JSON.parse(fs.readFileSync(file, 'utf8'));
          const cost = runCost(r);
          state.spent_usd += cost.total;
          const entry = { id, model, task, run: n, attempt, outcome: r.outcome, kit_pass: r.kit_checks?.pass ?? null, too_slow: isTooSlow(r), said_done: r.orchestrator_done?.said_done === true, server_done_not_verified: r.orchestrator_done?.server_done_not_verified === true, cost, spent_after: state.spent_usd };
          // The app never started because its accounts are out of usage (lib/not-started.mjs): the same as
          // an account running out mid-run: wait for the reset and repeat, never the folder-picker rerun.
          if (/^blocked_by_(person_)?quota$/.test(r.outcome) || (r.outcome === 'not_started' && (r.failures || []).some((f) => f.stage === 'provider_quota'))) {
            const reset = quotaResetsAt(r);
            const until = (reset?.at ?? Date.now() + 60 * 60 * 1000) + QUOTA_SLACK_MS;
            archive(id, `quota-${new Date().toISOString().replace(/[:.]/g, '')}`, r.outcome, `An account ran out (${reset?.account ?? 'unknown account'}); the run is repeated after the reset.`);
            state.runs.push({ ...entry, outcome: r.outcome, quota_account: reset?.account ?? null, waits_until: new Date(until).toISOString() });
            save();
            if (process.env.BENCH_JEV_KEY_FILE && until - Date.now() > 2 * 3600 * 1000) {
              state.jev_group_pause = { until: new Date(until).toISOString(), account: reset?.account ?? null, id };
              save();
              log(`  ${id}: quota wait until ${new Date(until).toISOString()} is longer than 2 hours: handing back to the Jev group (it deletes the key while waiting)`);
              return 6;
            }
            log(`NOTIFY: QUOTA batch ${NAME}: ${id} stopped because ${reset?.account ?? 'an account'} is out of usage. Paused until ${new Date(until).toISOString()}${reset ? '' : ' (reset time unknown: checking again in an hour)'}, then this run is repeated.`);
            await waitUntil(until);
            log(`  quota wait over: repeating ${id}`);
            attempt -= 1;
            continue;
          }
          if (REAL_MONEY_CAP !== null) {
            const total = addRealMoney(r);
            if (total > REAL_MONEY_CAP) {
              state.runs.push(entry);
              state.paused = { at: new Date().toISOString(), id, file, why: [`real money (Jev) $${total.toFixed(2)} passed the cap $${REAL_MONEY_CAP}`] };
              save();
              log(`NOTIFY: PAUSED batch ${NAME} after ${id}: real money (Jev calls) reached $${total.toFixed(2)}, over the $${REAL_MONEY_CAP} cap. No further runs start.`);
              return 5;
            }
          }
          if (DRIVER === 'ui' && lockedDuring) {
            archive(id, `aborted-screen-locked-${attempt}`, 'aborted_screen_locked', `${LOCK_MSG} during this run, so the person could not act. Run again once it clears.`);
            state.runs.push({ ...entry, outcome: 'aborted_screen_locked' });
            log(`  ${id}: aborted_screen_locked (cost $${cost.total.toFixed(2)}); will rerun after the unlock`);
            save();
            if (attempt >= 3) break;
            continue;
          }
          // A runner error also leaves outcome not_started; that is not the folder picker, and a rerun would overwrite real work.
          const runnerError = (r.failures || []).some((f) => f.stage === 'runner');
          if (DRIVER === 'ui' && r.outcome === 'not_started' && !runnerError && !r.kit_checks?.pass && (r.project_added_by ?? 'person') === 'person' && !extra.includes('kit')) {
            archive(id, 'picker-blocked', 'not_started', 'The person could not add the project in the macOS folder picker. Rerun with --project-by kit.');
            state.runs.push({ ...entry, outcome: 'not_started_picker' });
            log(`  ${id}: not started (folder picker). Rerunning with --project-by kit.`);
            extra = ['--project-by', 'kit'];
            save();
            continue;
          }
          state.runs.push(entry);
          if (UI_LIKE && pauseIfLoop(id, file, r)) return 3;
          log(`  ${id}: ${r.outcome}, kit checks ${r.kit_checks?.pass ? 'pass' : 'fail'}, cost $${cost.total.toFixed(2)} (AI $${cost.ai.toFixed(2)}, person $${cost.person.toFixed(2)}, judges $${cost.judges.toFixed(2)}); batch total $${state.spent_usd.toFixed(2)}`);
          save();
          break;
        }
      }
    }
  }
  log(`batch ${NAME} finished: spent $${state.spent_usd.toFixed(2)} (API-equivalent)`);
  const final = new Map();
  for (const x of state.runs) if (x.kit_pass !== undefined && !/^blocked_by|aborted|not_started|archived|refused|setup_problem/.test(String(x.outcome))) final.set(x.id, x);
  for (const m of MODELS) {
    const xs = [...final.values()].filter((x) => x.model === m);
    if (!xs.length) continue;
    // A too-slow result is a failure even when its checks pass.
    const pass = xs.filter((x) => x.kit_pass && !x.too_slow).length;
    const tooSlow = xs.filter((x) => x.too_slow).length;
    const falseDone = xs.filter((x) => x.said_done && !x.kit_pass).length;
    const notVerified = xs.filter((x) => x.server_done_not_verified).length;
    log(`NOTIFY: SETUP DONE batch ${NAME}: setup ${SETUP}, ${m}: passed ${pass}/${xs.length}, said done but failed ${falseDone}, too slow ${tooSlow}, server done but not verified ${notVerified}`);
  }
  save();
}

const code = await main();
dropOwnerJevKey();
if (code === 3 || code === 4 || code === 5 || code === 6) process.exit(code);
