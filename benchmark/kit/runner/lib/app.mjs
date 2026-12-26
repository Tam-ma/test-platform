// Finds the Tamma Desktop build to benchmark and prepares a clean environment for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BENCH_ROOT, BENCH_SECRET_ENV_KEYS, run, scrubBenchSecrets } from './util.mjs';
export { BENCH_SECRET_ENV_KEYS, scrubBenchSecrets };

/**
 * Where the app build lives. Order:
 *   1. --app <path to TammaDesktop.app>           (or BENCH_APP)
 *   2. <BENCH_ROOT>/app/<newest version>/TammaDesktop.app   (put there by `runner/get-app.sh`)
 * The copy in /Applications is deliberately NOT a default: it is the person's own install and
 * may be running with their data.
 */
/**
 * What an app built on this machine was built from: build.json next to TammaDesktop.app.
 *   { "base": "v0.1.78", "commit": <built commit>, "branches": [{ "name", "commit" }], "tammad_sha256" }
 * No file: a release. A file that is incomplete, or that describes another build, stops the run:
 * a result has to say exactly which code it measured.
 */
export function readLocalBuild(file, tammadSha256) {
  if (!fs.existsSync(file)) return null;
  const stop = (why) => { throw new Error(`${file}: ${why}. A local build must say what it was built from.`); };
  let b;
  try { b = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { stop(`not readable (${e.message})`); }
  const full = (c) => /^[0-9a-f]{40}$/.test(String(c ?? ''));
  if (!b?.base) stop('no "base" (the release it starts from)');
  if (!full(b.commit)) stop('"commit" must be the full id of the commit that was built');
  if (!Array.isArray(b.branches) || b.branches.some((x) => !x?.name || !full(x.commit))) stop('"branches" must list each branch with its name and full commit id');
  if (!b.tammad_sha256 || b.tammad_sha256 !== tammadSha256) stop('"tammad_sha256" is not that of this app, so the file belongs to another build');
  return { base: String(b.base), commit: b.commit, branches: b.branches.map(({ name, commit }) => ({ name, commit })) };
}

export function resolveApp(explicit) {
  let appPath = explicit || process.env.BENCH_APP;
  if (!appPath) {
    const base = path.join(BENCH_ROOT, 'app');
    const versions = fs.existsSync(base)
      ? fs
          .readdirSync(base)
          .filter((d) => fs.existsSync(path.join(base, d, 'TammaDesktop.app')))
          .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
      : [];
    if (versions.length === 0) {
      throw new Error(`no app build under ${base}. Run: sh runner/get-app.sh <version>   (for example v0.1.10)`);
    }
    appPath = path.join(base, versions[versions.length - 1], 'TammaDesktop.app');
  }
  const tammad = path.join(appPath, 'Contents', 'MacOS', 'tammad');
  const desktop = path.join(appPath, 'Contents', 'MacOS', 'tamma-desktop');
  if (!fs.existsSync(tammad)) throw new Error(`${appPath} has no Contents/MacOS/tammad`);
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const v = run('/usr/bin/defaults', ['read', plist, 'CFBundleShortVersionString']);
  const version = v.ok ? v.stdout.trim() : 'unknown';
  const sha = run('/usr/bin/shasum', ['-a', '256', tammad]);
  // The command-line tools from the same release (runner/get-app.sh puts them in <version>/cli/).
  // `tamma unattended ...` prepares each fresh data folder. BENCH_CLI overrides.
  const cli = process.env.BENCH_CLI || path.join(path.dirname(appPath), 'cli', 'tamma');
  const cliSha = fs.existsSync(cli) ? run('/usr/bin/shasum', ['-a', '256', cli]) : null;
  const local = readLocalBuild(path.join(path.dirname(appPath), 'build.json'), sha.ok ? sha.stdout.split(' ')[0] : null);
  return {
    path: appPath,
    version,
    build: local ? 'local' : 'release',
    local_build: local,
    tammad,
    desktop_binary: fs.existsSync(desktop) ? desktop : null,
    tammad_sha256: sha.ok ? sha.stdout.split(' ')[0] : null,
    cli: fs.existsSync(cli) ? cli : null,
    cli_sha256: cliSha?.ok ? cliSha.stdout.split(' ')[0] : null,
    driven_through: 'daemon socket (the same calls the Desktop window makes)',
  };
}

export function versionAtLeast(version, min) {
  const a = String(version).split('.').map(Number);
  const b = String(min).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return true;
}

/**
 * The environment the daemon and its agents run in. It is built from scratch so that nothing
 * from the shell that launched the runner leaks in. In particular CLAUDE_CONFIG_DIR / CODEX_HOME
 * must not be inherited: the app's "default account folder" means ~/.claude, exactly as when the
 * app is opened from the Dock.
 */
export function cleanEnv(home, extra = {}) {
  const keep = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TERM', 'SSH_AUTH_SOCK', '__CF_USER_TEXT_ENCODING'];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  // PATH: the runner's own PATH (it has node, npm, git and the agent command-line tools).
  env.PATH = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  env.TAMMA_HOME = home;
  // Bench-only experiment switches (e.g. TAMMA_BENCH_CHAT_REASONING_EFFORT) pass through as set.
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('TAMMA_BENCH_') && v !== undefined) env[k] = v;
  // TAMMA_BORROWED_SEAT is NOT set: runs sign in with the benchmark's own test seats, and with it
  // set the app refuses seat actions (its own renewal included).
  return scrubBenchSecrets({ ...env, ...extra });
}

/**
 * `${NAME}` in a configured path is read from the environment (benchmark/kit/local.env): the
 * tracked config names sign-in folders only through such variables. An unset one is an error,
 * never an empty path.
 */
export const expandEnv = (p) => (typeof p === 'string' ? p.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set: add it to benchmark/kit/local.env (see local.env.example)`);
  return v;
}) : p);
export const expandHome = (p) => {
  const e = expandEnv(p);
  return typeof e === 'string' && e.startsWith('~/') ? path.join(os.homedir(), e.slice(2)) : e;
};

/** Is another Tamma Desktop / tammad using this data folder? */
export function folderInUse(home) {
  return fs.existsSync(path.join(home, 'daemon.sock')) || fs.existsSync(path.join(home, 'daemon.lock'));
}
