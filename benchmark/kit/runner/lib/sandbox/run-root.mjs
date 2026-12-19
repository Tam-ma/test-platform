// One sandbox root per run. Everything a run writes lives under its roots, so a run can be
// audited, contained and cleaned up as one unit.
//
//   <runs base>/<run_id>/        main root (default /Volumes/Big/bench-live/runs): work dir, HOME,
//                                TMPDIR, XDG dirs, cargo/npm/pnpm/bun/yarn/pip caches, frames, logs
//   <local base>/<run_id>/       the app's data folder (TAMMA_HOME). Internal disk: macOS refuses the
//                                benchmark app copy access to an external volume (see
//                                config/ui-driver.example.json `_local_root_about`).
//   <projects base>/<run_id>/    the project. A visible folder in the real home, so the person can
//                                reach it in the macOS folder dialog.
//
// All three are created here, recorded in <main root>/.bench-run.json, and audited and removed as
// one run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MARKER = '.bench-run.json';
export const RETAINED = '.retained';

export function defaultBases(env = process.env) {
  return {
    runsBase: env.BENCH_RUNS_ROOT || '/Volumes/Big/bench-live/runs',
    localBase: env.BENCH_LOCAL_RUNS_ROOT || path.join(os.homedir(), '.tamma-bench', 'runs'),
    projectsBase: env.BENCH_PROJECTS_ROOT || path.join(os.homedir(), 'TammaBench'),
  };
}

/** A run id safe as one path component. */
export function safeRunId(runId) {
  const id = String(runId ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '');
  if (!id) throw new Error('run id is empty');
  return id.slice(0, 160);
}

const real = (p) => fs.realpathSync(p);

/**
 * Create the run's roots and its sub-folders. Fails (never falls back to the real HOME or TMPDIR)
 * when a base is missing, e.g. /Volumes/Big not mounted.
 */
export function createRunRoot({ runId, runsBase, localBase, projectsBase, now = new Date() } = {}) {
  const bases = { ...defaultBases(), ...Object.fromEntries(Object.entries({ runsBase, localBase, projectsBase }).filter(([, v]) => v)) };
  const id = safeRunId(runId);
  const runsParent = path.dirname(bases.runsBase);
  if (!fs.existsSync(runsParent)) throw new Error(`sandbox: ${runsParent} does not exist (is the volume mounted?); not starting`);
  for (const b of Object.values(bases)) fs.mkdirSync(b, { recursive: true, mode: 0o700 });

  const root = path.join(real(bases.runsBase), id);
  const local = path.join(real(bases.localBase), id);
  const projects = path.join(real(bases.projectsBase), id);
  if (fs.existsSync(root)) throw new Error(`sandbox: ${root} already exists; run ids must be unique`);
  for (const d of [root, local, projects]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const sub = (...p) => path.join(root, ...p);
  const dirs = {
    work: sub('work'),
    home: sub('home'),
    tmp: sub('tmp'),
    xdgConfig: sub('xdg', 'config'),
    xdgCache: sub('xdg', 'cache'),
    xdgData: sub('xdg', 'data'),
    xdgState: sub('xdg', 'state'),
    cargoHome: sub('cache', 'cargo'),
    cargoTarget: sub('cache', 'cargo-target'),
    cargoBuild: sub('cache', 'cargo-build'),
    npmCache: sub('cache', 'npm'),
    pnpmHome: sub('cache', 'pnpm'),
    pnpmStore: sub('cache', 'pnpm-store'),
    bunCache: sub('cache', 'bun'),
    yarnCache: sub('cache', 'yarn'),
    pipCache: sub('cache', 'pip'),
    frames: sub('frames'),
    logs: sub('logs'),
    sandbox: sub('sandbox'),
    shims: sub('sandbox', 'bin'),
    leaks: sub('leaks'),
    appHome: path.join(local, 'home'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const rr = { runId: id, root, local, projects, dirs, roots: [root, local, projects], createdAt: now.toISOString(), runnerPid: process.pid };
  fs.writeFileSync(path.join(root, MARKER), JSON.stringify({ run_id: id, created_at: rr.createdAt, runner_pid: process.pid, roots: rr.roots }, null, 2) + '\n');
  return rr;
}

/** Read a run root back from its marker (for cleanup after a crash or from another process). */
export function loadRunRoot(root) {
  const m = JSON.parse(fs.readFileSync(path.join(root, MARKER), 'utf8'));
  return { runId: m.run_id, root, local: m.roots[1], projects: m.roots[2], roots: m.roots, createdAt: m.created_at, runnerPid: m.runner_pid, dirs: { leaks: path.join(root, 'leaks') } };
}

/** True when p is one of the roots or inside one (whole path components, after realpath when possible). */
export function insideRoots(p, roots) {
  if (!p) return false;
  let abs = path.resolve(String(p));
  try { abs = fs.realpathSync(abs); } catch {}
  return roots.some((r) => abs === r || abs.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
}

/**
 * The environment for everything the run starts: HOME, TMPDIR, XDG and every tool cache point into
 * the run root. `keepHome` leaves HOME alone (for the person agent and judges, whose CLI logins
 * live under the real home); their caches and temp files still go to the run root.
 */
export function sandboxEnv(rr, base = process.env, { keepHome = false, shimPath = false } = {}) {
  const d = rr.dirs;
  const env = { ...base };
  if (!keepHome) env.HOME = d.home;
  Object.assign(env, {
    TMPDIR: d.tmp + path.sep,
    TMP: d.tmp,
    TEMP: d.tmp,
    XDG_CONFIG_HOME: d.xdgConfig,
    XDG_CACHE_HOME: d.xdgCache,
    XDG_DATA_HOME: d.xdgData,
    XDG_STATE_HOME: d.xdgState,
    CARGO_HOME: d.cargoHome,
    CARGO_TARGET_DIR: d.cargoTarget,
    CARGO_BUILD_BUILD_DIR: d.cargoBuild,
    npm_config_cache: d.npmCache,
    NPM_CONFIG_CACHE: d.npmCache,
    npm_config_store_dir: d.pnpmStore,
    PNPM_HOME: d.pnpmHome,
    BUN_INSTALL_CACHE_DIR: d.bunCache,
    YARN_CACHE_FOLDER: d.yarnCache,
    PIP_CACHE_DIR: d.pipCache,
    UIDRIVER_FRAMES_ROOT: d.frames,
    BENCH_RUN_ID: rr.runId,
    BENCH_RUN_ROOT: rr.root,
  });
  // Cargo's own default (~/.cargo) has the user's installed tools: keep them reachable.
  if (base.CARGO_HOME === undefined && base.HOME) env.PATH = [env.PATH, path.join(base.HOME, '.cargo', 'bin')].filter(Boolean).join(':');
  if (shimPath) env.PATH = [d.shims, env.PATH].filter(Boolean).join(':');
  return env;
}
