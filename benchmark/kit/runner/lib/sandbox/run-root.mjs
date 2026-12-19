// One sandbox root per run. Everything a run writes lives under its roots, so a run can be
// audited, contained and cleaned up as one unit.
//
//   <runs base>/<run_id>/          main root (default /Volumes/Big/bench-live/runs): work dir, HOME,
//                                  TMPDIR, XDG dirs, cargo/npm/pnpm/bun/yarn/pip caches, frames, logs
//   <local base>/r<hash>/          the app's data folder (TAMMA_HOME). Internal disk: macOS refuses the
//                                  benchmark app copy access to an external volume (see
//                                  config/ui-driver.example.json `_local_root_about`). A short id, a hash
//                                  of the run id: the daemon socket lives inside it (104-byte limit).
//   <projects base>/<run_id>/      the project. A visible folder in the real home, so the person can
//                                  reach it in the macOS folder dialog.
//
// Every folder name is computed from the run id alone (safeRunId, localIdFor), so what is removed
// later is always <real base>/<computed name>, never a name or path read from a file the run could
// write. The marker <main root>/.bench-run.json only records the run id for people reading it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MARKER = '.bench-run.json';
export const RETAINED = '.retained';
export const ALIVE = '.alive';
export const ENDED = '.ended';

export function defaultBases(env = process.env) {
  return {
    runsBase: env.BENCH_RUNS_ROOT || '/Volumes/Big/bench-live/runs',
    localBase: env.BENCH_LOCAL_RUNS_ROOT || path.join(os.homedir(), '.tamma-bench', 'runs'),
    projectsBase: env.BENCH_PROJECTS_ROOT || path.join(os.homedir(), 'TammaBench'),
  };
}

const hash = (s, n) => createHash('sha256').update(String(s)).digest('hex').slice(0, n);

/**
 * The run's folder name: the run id made safe as one path component, at most 32 characters
 * (sockets live under TMPDIR in the main root, and macOS allows 104 bytes for a socket path). A
 * longer id keeps its start and gets a hash of the whole id.
 */
export function safeRunId(runId) {
  const raw = String(runId ?? '');
  const id = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  if (!id) throw new Error('run id is empty');
  return id.length <= 32 ? id : `${id.slice(0, 23).replace(/[-.]+$/g, '')}-${hash(raw, 8)}`;
}

/** The app data folder's name: a short hash of the run's folder name. */
export const localIdFor = (folderId) => `r${hash(folderId, 12)}`;

const real = (p) => fs.realpathSync(p);

/** A base on /Volumes/<name> must be on that mounted volume, not a stale folder on the system disk. */
function assertMounted(base) {
  const m = /^\/Volumes\/[^/]+/.exec(path.resolve(base));
  if (!m) return;
  let vol;
  try { vol = fs.statSync(m[0]); } catch { throw new Error(`sandbox: ${m[0]} does not exist (is the volume mounted?); not starting`); }
  if (vol.dev === fs.statSync('/').dev) throw new Error(`sandbox: ${m[0]} is a folder on the system disk, not a mounted volume; not starting`);
}

function resolveBases(bases = {}) {
  const b = { ...defaultBases(), ...Object.fromEntries(Object.entries(bases).filter(([, v]) => v)) };
  return b;
}

/** The three roots of a run, always <real base>/<name computed from the run id>. */
export function rootsFor({ runId, bases }) {
  const b = resolveBases(bases);
  const id = safeRunId(runId);
  const lid = localIdFor(id);
  return { root: path.join(real(b.runsBase), id), local: path.join(real(b.localBase), lid), projects: path.join(real(b.projectsBase), id), id, lid };
}

function dirsFor(root, local) {
  const sub = (...p) => path.join(root, ...p);
  return {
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
}

/**
 * Create the run's roots and its sub-folders. Fails (never falls back to the real HOME or TMPDIR)
 * when a base is missing, e.g. /Volumes/Big not mounted, or when any root already exists.
 */
export function createRunRoot({ runId, runsBase, localBase, projectsBase, now = new Date() } = {}) {
  const b = resolveBases({ runsBase, localBase, projectsBase });
  const runsParent = path.dirname(b.runsBase);
  if (!fs.existsSync(runsParent)) throw new Error(`sandbox: ${runsParent} does not exist (is the volume mounted?); not starting`);
  assertMounted(b.runsBase);
  for (const base of Object.values(b)) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const { root, local, projects, id, lid } = rootsFor({ runId, bases: b });
  // Non-recursive: fails when a root exists (another run, or a folder that is not ours).
  const made = [];
  try {
    for (const d of [root, local, projects]) { fs.mkdirSync(d, { mode: 0o700 }); made.push(d); }
  } catch (e) {
    for (const d of made) fs.rmSync(d, { recursive: true, force: true });
    if (e.code === 'EEXIST') throw new Error(`sandbox: ${e.path ?? 'a run root'} already exists; run ids must be unique`);
    throw e;
  }
  const dirs = dirsFor(root, local);
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const rr = { runId: id, localId: lid, root, local, projects, dirs, roots: [root, local, projects], bases: b, createdAt: now.toISOString(), runnerPid: process.pid };
  fs.writeFileSync(path.join(root, MARKER), JSON.stringify({ run_id: String(runId), folder: id, created_at: rr.createdAt, runner_pid: process.pid, roots: rr.roots }, null, 2) + '\n');
  touchAlive(rr);
  return rr;
}

/** The runner's heartbeat: the startup sweep never removes a run whose heartbeat is fresh. */
export function touchAlive(rr) {
  try { fs.writeFileSync(path.join(rr.root, ALIVE), `${process.pid} ${new Date().toISOString()}\n`); } catch {}
}

/**
 * Read a run root back (for cleanup after a crash, or from another process). Nothing is taken from
 * the marker but its presence: the folder name is the run's id, and the other roots are computed
 * from it and the bases.
 */
export function loadRunRoot(root, bases = {}) {
  const realRoot = real(root);
  if (!fs.existsSync(path.join(realRoot, MARKER))) throw new Error(`sandbox: ${realRoot} is not a run root`);
  const id = path.basename(realRoot);
  if (safeRunId(id) !== id) throw new Error(`sandbox: ${realRoot} is not a run folder name`);
  const b = resolveBases({ ...bases, runsBase: path.dirname(realRoot) });
  const r = rootsFor({ runId: id, bases: b });
  if (r.root !== realRoot) throw new Error(`sandbox: ${realRoot} is not under ${b.runsBase}`);
  return { runId: id, localId: r.lid, root: r.root, local: r.local, projects: r.projects, roots: [r.root, r.local, r.projects], bases: b, dirs: dirsFor(r.root, r.local) };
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
 * the run root. `keepHome` (alias `keepLogins`) leaves HOME and the XDG config/data/state dirs
 * alone, for programs whose sign-ins live there (the person agent, the judges, the app's agents:
 * Claude, Codex, opencode, gh). Temp files and caches always go to the run root.
 */
export function sandboxEnv(rr, base = process.env, { keepHome = false, keepLogins = false, shimPath = false } = {}) {
  const d = rr.dirs;
  const keep = keepHome || keepLogins;
  const env = { ...base };
  if (!keep) {
    env.HOME = d.home;
    Object.assign(env, { XDG_CONFIG_HOME: d.xdgConfig, XDG_DATA_HOME: d.xdgData, XDG_STATE_HOME: d.xdgState });
    // rustup's toolchains stay where they are (read only; installing one is a write outside the run).
    if (base.RUSTUP_HOME === undefined && base.HOME && fs.existsSync(path.join(base.HOME, '.rustup'))) env.RUSTUP_HOME = path.join(base.HOME, '.rustup');
  }
  Object.assign(env, {
    TMPDIR: d.tmp + path.sep,
    TMP: d.tmp,
    TEMP: d.tmp,
    XDG_CACHE_HOME: d.xdgCache,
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
