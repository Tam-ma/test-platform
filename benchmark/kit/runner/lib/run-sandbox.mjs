// The UI driver's use of the sandbox library (lib/sandbox): one sandbox per run, its environment for
// the app and the programs the kit starts, and what a leak does to the result.
//
// Settings (config/ui-driver.json `sandbox`, all optional):
//   enabled       true    one sandbox root per run (BENCH_SANDBOX=0 turns it off for a run)
//   wrap_checks   true    the kit's own checks (evaluation worker: npm test, hidden checks, dev
//                         servers) run under the write sandbox
//   wrap_agents   true    the coding agents the app starts run under the write sandbox, through PATH
//                         shims, with their sign-in folders writable. Not for agents whose own
//                         commands already run in a Seatbelt profile (claude: Tamma's; codex, agy:
//                         their own): macOS cannot nest two profiles. For those, agent_write_sandbox
//                         comes from the launcher probe (claude) or is "app-profile-uncapped".
//   wrap_kit_agents true  the person agent and the judges run under the write sandbox, with their
//                         sign-in folders writable
//   app_write_roots true  the app caps its own command sandboxes (Claude's shell commands, Codex's
//                         writable roots) to the run: TAMMA_SANDBOX_WRITE_ROOTS (Tamma Desktop
//                         with tamma-desktop#895; an older app ignores it)
//   agent_writable []     folders the agents may write besides the run roots (their sign-ins)
//   ignore        []      audit entries never counted, as "<label>/<glob>" (e.g. "home/Library/Caches/<bundle id>")
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beginRun } from './sandbox/index.mjs';
import { profileText, shellQuote, wrap, writeShims } from './sandbox/seatbelt.mjs';
import { expandHome } from './app.mjs';
import { mask } from './util.mjs';

export const sandboxSettings = (ui) => {
  const s = ui?.sandbox ?? {};
  return {
    enabled: process.env.BENCH_SANDBOX !== '0' && s.enabled !== false,
    wrapChecks: s.wrap_checks !== false,
    wrapAgents: s.wrap_agents !== false,
    wrapKitAgents: s.wrap_kit_agents !== false,
    appWriteRoots: s.app_write_roots !== false,
    agentWritable: (s.agent_writable ?? []).map(expandHome),
    ignore: s.ignore ?? [],
  };
};

/** Env vars that move a program's temp files and caches into the run root (HOME stays). */
const TEMP_KEYS = ['TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME', 'npm_config_cache', 'NPM_CONFIG_CACHE', 'npm_config_store_dir', 'BUN_INSTALL_CACHE_DIR', 'YARN_CACHE_FOLDER', 'PIP_CACHE_DIR', 'CARGO_TARGET_DIR', 'CARGO_BUILD_BUILD_DIR', 'BENCH_RUN_ID', 'BENCH_RUN_ROOT'];

/**
 * Start the run's sandbox. `appPath` is the benchmark app bundle: the process the app runs as is
 * adopted when its daemon shows up in the run's data folder.
 */
export async function startRunSandbox({ runId, appPath, seatHome = null, settings }) {
  const appExe = path.join(appPath, 'Contents', 'MacOS') + path.sep;
  const sb = await beginRun({
    runId,
    extraRoots: seatHome ? [seatHome] : [],
    ignore: settings.ignore,
    runnerChildren: true,
    adoptParent: (row) => row.command.startsWith(appExe),
  });
  // `tamma unattended init` makes the data folder itself, as before the sandbox.
  try { fs.rmdirSync(sb.rr.dirs.appHome); } catch {}
  return sb;
}

const AGENT_TOOLS = ['claude', 'codex', 'opencode', 'kimi', 'agy', 'gemini'];
/**
 * Agents whose own commands already run in a Seatbelt profile when the app drives them: claude
 * (Tamma runs every shell command it starts through its own sandbox-exec), codex and agy (their own
 * sandboxes). A process in a Seatbelt profile cannot apply another one (sandbox_apply: Operation
 * not permitted), so wrapping these would break every command they run.
 */
export const SELF_SANDBOXED = new Set(['claude', 'codex', 'agy', 'gemini']);

const esc = (p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
/**
 * What a CLI writes outside the run for its sign-in, sessions, token refresh and logs:
 * { dirs, patterns, protect }. `protect` are parts of those folders that stay read-only (programs
 * that later run outside the sandbox). `env` is the CLI's own environment (CLAUDE_CONFIG_DIR,
 * CODEX_HOME). Keychain items (Claude Code's OAuth tokens on macOS) are written by securityd, not
 * by the CLI's process, so the profile does not stop a token refresh.
 */
export function signinPaths(cli, env = {}, home = os.homedir()) {
  const h = (p) => path.join(home, p);
  const none = { dirs: [], patterns: [], protect: [] };
  switch (String(cli).split('/').pop()) {
    case 'claude':
      // ~/.claude.json and its backup, lock and temp files (~/.claude.json.<anything>), nothing below.
      return env.CLAUDE_CONFIG_DIR ? { ...none, dirs: [expandHome(env.CLAUDE_CONFIG_DIR)] } : { ...none, dirs: [h('.claude')], patterns: [`^${esc(path.join(real(home), '.claude.json'))}(\\.[^/]*)?$`] };
    case 'codex': return { ...none, dirs: [env.CODEX_HOME ? expandHome(env.CODEX_HOME) : h('.codex')] };
    // Not ~/.config/opencode: its config, plugins and commands run in later, unsandboxed starts.
    case 'opencode': return { ...none, dirs: [h('.local/share/opencode'), h('.local/state/opencode')] };
    // ~/.kimi-code/bin holds the kimi program itself.
    case 'kimi': return { ...none, dirs: [h('.kimi-code')], protect: [h('.kimi-code/bin')] };
    case 'agy': case 'gemini': return { ...none, dirs: [h('.gemini'), h('.antigravity')] };
    default: return none;
  }
}

/** The app's agent shims and their profile: on the internal disk (the app cannot use /Volumes/Big). */
export const appAgentDir = (sb) => path.join(sb.rr.local, 'agent-sandbox');
const protectOf = (sb) => [sb.rr.dirs.sandbox, sb.rr.dirs.leaks, appAgentDir(sb), ...['.bench-run.json', '.alive', '.ended', '.retained', 'machine-leaks.json'].map((n) => path.join(sb.rr.root, n))];

/**
 * Write a profile for one CLI (run roots + its sign-in paths + agent_writable). `programs` (the
 * CLI's own executable, as found and resolved) stay read-only. Sign-in folders are not created: a
 * folder the CLI makes itself is still allowed, and a mistyped CLAUDE_CONFIG_DIR is not made here.
 * Returns the profile's path.
 */
function agentProfile(sb, settings, name, { cli, env = {} }, { dir = sb.rr.dirs.sandbox, programs = [] } = {}) {
  const p = signinPaths(cli, env || {});
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, profileText({ writable: [...sb.rr.roots, ...p.dirs, ...settings.agentWritable], writablePatterns: p.patterns, protect: [...protectOf(sb), ...p.protect, ...programs] }));
  return file;
}

/**
 * wrap_kit_agents: a [cmd, args] wrapper for one agent the kit starts (the person agent, a judge),
 * under its own profile (`kit-<name>.sb`): the run roots and its own sign-in folders only. Returns
 * null when off.
 */
export function kitAgentWrap(sb, settings, name, { cli = 'claude', env = {} } = {}) {
  if (!sb || !settings.wrapKitAgents || !sb.sandboxed) return null;
  const file = agentProfile(sb, settings, `kit-${String(name).replace(/[^A-Za-z0-9_-]/g, '_')}.sb`, { cli, env });
  return (cmd, args = []) => wrap(file, cmd, args);
}

/**
 * wrap_agents: PATH shims that run each coding agent the app starts (except SELF_SANDBOXED ones)
 * under its own profile (`agents-<cli>.sb`) with the run roots and its sign-in folders writable.
 * The shim execs the program as found on PATH (not its resolved target: version managers pick the
 * tool from argv[0]); both stay read-only. opencode always gets `--standalone` (unless it was given
 * --standalone or --server): otherwise it attaches to a background `opencode serve --service`
 * outside the sandbox and the run. Returns { env (the app env with the shims first on PATH),
 * wrapped, uncapped, log }.
 */
export function writeAgentShims(sb, settings, env) {
  const home = appAgentDir(sb);
  const shimDir = path.join(home, 'bin');
  const dirs = String(env.PATH || '').split(':').filter((d) => d && d !== shimDir);
  const log = path.join(home, 'started.log');
  const wrapped = [];
  for (const t of AGENT_TOOLS.filter((x) => !SELF_SANDBOXED.has(x))) {
    const hit = dirs.map((d) => path.join(d, t)).find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } });
    if (!hit) continue;
    const profile = agentProfile(sb, settings, `agents-${t}.sb`, { cli: t, env }, { dir: home, programs: [hit, real(hit)] });
    // Each wrapped start is logged (outside the sandbox, before exec) with its final arguments: the
    // evidence that the app used the shim, and how.
    const prelude = (t === 'opencode' ? OPENCODE_STANDALONE : '') + startLine(t, log);
    writeShims(sb.rr, profile, { [t]: hit }, { prelude: { [t]: prelude }, dir: shimDir });
    wrapped.push(t);
  }
  return { env: { ...env, PATH: [shimDir, ...dirs].join(':') }, wrapped, uncapped: [...SELF_SANDBOXED], log };
}

/**
 * Shell line: one line per start in `log`, "<time> <name> <args>". Each argument is cut at 80 bytes
 * and its line breaks become spaces (a prompt is one argument of many lines), and the arguments at
 * 400 bytes. The line is appended with one write (agents start in parallel), byte-wise (LC_ALL=C: a
 * cut can split a character), and an unwritable log says nothing to the agent. `_l` is not exported.
 */
export const startLine = (name, log) => `_l=$(for _a in "$@"; do printf ' %.80s' "$_a"; done | LC_ALL=C tr '\\r\\n' '  ' | LC_ALL=C head -c 400)\n{ printf '%s %s%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ${shellQuote(name)} "$_l" >> ${shellQuote(log)}; } 2>/dev/null\n`;

/** Names of the agents that started through a shim, from its log lines. */
export const startedFrom = (lines) => [...new Set(lines.map((l) => /^\d{4}-\d\d-\d\dT[\d:]+Z (\S+)/.exec(String(l))?.[1]).filter(Boolean))];

/**
 * A wrapper for one app agent CLI run outside the app (the account probe), under the same rules as
 * the shims: null when wrap_agents is off or the CLI sandboxes its own commands.
 */
export function appCliWrap(sb, settings, cli) {
  if (!sb || !settings.wrapAgents || !sb.sandboxed || SELF_SANDBOXED.has(cli)) return null;
  const file = agentProfile(sb, settings, `probe-${cli}.sb`, { cli });
  return (cmd, args = []) => wrap(file, cmd, args);
}

/** Shell lines: opencode gets --standalone (a global flag, taken anywhere) unless --standalone or --server is there. */
export const OPENCODE_STANDALONE = '_sa=1; for _a in "$@"; do case "$_a" in --standalone|--server|--server=*) _sa=0;; esac; done; [ "$_sa" = 1 ] && set -- --standalone "$@"\n';

/**
 * TAMMA_SANDBOX_WRITE_ROOTS for the app: the only folders its command sandboxes may write (besides
 * each turn's scratch folder). The agents work in worktrees inside the app's data folder, and the
 * project lives in the run's projects folder; both are inside the run (in a seat run the data folder
 * is the shared seat folder, so the first root is too). Not the main root on the external volume
 * (the app cannot reach it, and an unreachable root makes the app refuse the run) and not a
 * sign-in folder (the CLIs write their sign-ins themselves, outside this sandbox; a root there would
 * only let their commands write it). The folders are made here: a missing root is refused. A root
 * holding the path separator would split in two, so it is refused here. `appHome` is the app's data
 * folder (TAMMA_HOME).
 */
export function appWriteRoots(sb, appHome) {
  const roots = [path.join(appHome, 'worktrees'), sb.rr.projects];
  for (const r of roots) if (r.includes(path.delimiter)) throw new Error(`a write root holds "${path.delimiter}", which TAMMA_SANDBOX_WRITE_ROOTS cannot carry: ${mask(r)}`);
  for (const r of roots) fs.mkdirSync(r, { recursive: true });
  return roots;
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const within = (p, dirs) => { const r = realOf(p); return dirs.map(realOf).some((d) => r === d || r.startsWith(d + path.sep)); };
const probeName = (id) => `.tamma-bench-write-probe-${id}`;
const probeId = (runId) => String(runId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);

/**
 * Try the app's own command sandbox while a turn runs. For each Claude turn Tamma writes a launcher
 * config to <TAMMA_HOME>/sandbox/launchers/<id>.json (the turn's run folder, scratch folder, write
 * roots, and the program that confines each shell command) and removes it when the turn ends. The
 * probe copies that config with its own failure marker, seen marker and process-group folder (so
 * the app's own markers, which prove to the app that Claude's commands went through the sandbox,
 * are never touched), and runs the same program with the same policy.
 *
 * The config is trusted only as far as it can be checked: its program must be the app's own tammad
 * (`tammad`), it must be a regular owner-only file of this user next to its launcher script, and
 * its run folder must be inside the run (`inside`). An agent that can write the app's data folder
 * could still write a config of its own with a stricter policy; the result says so in its gaps.
 *
 * Each write is a shell command that reports its own exit status, so "blocked" means the command
 * ran and the write failed, never that it did not run: first a control write to the turn's scratch
 * folder (always writable), then one to the home folder and one to /tmp (both must be blocked), and
 * one to the first write root outside the run folder (written only when the app applied
 * TAMMA_SANDBOX_WRITE_ROOTS). Whatever got written is removed.
 * Returns { usable, app_write_roots, run_folder, run_folder_in_roots, writes } with each write
 * "written", "blocked" or "unknown".
 */
export async function probeLauncher(configFile, { tammad, inside = [], roots = [], runId = 'run', home = os.homedir(), tmp = '/private/tmp', work, timeoutMs = 5000 }) {
  const id = probeId(runId);
  const out = { at: new Date().toISOString(), config: path.basename(configFile), usable: false, app_write_roots: null, run_folder: null, run_folder_in_roots: null, writes: {} };
  const refuse = (why, untrusted = false) => { out.error = why; if (untrusted) out.untrusted = true; return out; };
  let cfg;
  try {
    const st = fs.lstatSync(configFile);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) return refuse('launcher config is not an owner-only file of this user', true);
    if (!fs.existsSync(configFile.replace(/\.json$/, '.sh'))) return refuse('launcher config without its launcher');
    cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch { return refuse('launcher config unreadable'); }
  if (!tammad || typeof cfg.probe !== 'string' || realOf(cfg.probe) !== realOf(tammad)) return refuse("launcher config names a program that is not the app's tammad", true);
  if (typeof cfg.run_root !== 'string' || typeof cfg.scratch !== 'string' || !within(cfg.run_root, inside)) return refuse('launcher config with a run folder outside the run', true);
  out.app_write_roots = Array.isArray(cfg.write_roots) ? cfg.write_roots : null;
  out.run_folder = cfg.run_root;
  if (out.app_write_roots) out.run_folder_in_roots = within(cfg.run_root, out.app_write_roots);
  if (!fs.existsSync(cfg.run_root)) return refuse('the turn ended before the probe');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(work, 'probe-'));
  try {
    const marker = (name) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, '', { mode: 0o600 });
      fs.chmodSync(f, 0o600);
      const st = fs.statSync(f, { bigint: true });
      return { f, dev: st.dev, ino: st.ino };
    };
    const failed = marker('failed');
    const seen = marker('seen');
    const pgids = path.join(dir, 'pgids');
    fs.mkdirSync(pgids, { mode: 0o700 });
    // The ids are u64s: written as text so no precision is lost. No MCP bypass: its token stays out.
    const { mcp_bypass: _bypass, ...rest } = cfg;
    const copy = { ...rest, probe: realOf(tammad), failure_marker: failed.f, failure_marker_id: '@FAILED@', seen_marker: seen.f, seen_marker_id: '@SEEN@', seen_nonce: `bench-probe-${id}`, pgids_dir: pgids };
    const cfgFile = path.join(dir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify(copy).replace('"@FAILED@"', `{"dev":${failed.dev},"ino":${failed.ino}}`).replace('"@SEEN@"', `{"dev":${seen.dev},"ino":${seen.ino}}`), { mode: 0o600 });
    // Async, its own process group, killed whole on a timeout: a hung sandbox never stalls the runner.
    const run = (command) => new Promise((resolve) => {
      let stdout = '';
      let child;
      try {
        child = spawn(realOf(tammad), ['tamma-sandbox-exec', '--config', cfgFile, '--failure-marker', failed.f, '--failure-marker-dev', String(failed.dev), '--failure-marker-ino', String(failed.ino), '--', command], { cwd: cfg.run_root, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, SHELL: '/bin/sh' }, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch { resolve({ status: null, stdout: '' }); return; }
      const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, timeoutMs);
      child.stdout.on('data', (d) => { stdout += d; });
      child.on('error', () => { clearTimeout(timer); resolve({ status: null, stdout }); });
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout }); });
    });
    const marked = () => fs.readFileSync(failed.f, 'utf8');
    // "ran:<status>" from inside the sandbox: the command ran, and this is how its write went.
    const tryWrite = async (t) => {
      fs.rmSync(t, { force: true });
      // A subshell: a failed redirect on a special builtin would end the shell itself, with no status line.
      const r = await run(`(printf '' > ${shellQuote(t)}) 2>/dev/null; echo "ran:$?"`);
      const there = fs.existsSync(t);
      fs.rmSync(t, { force: true });
      if (there) return 'written';
      const m = /ran:(\d+)/.exec(r.stdout);
      return r.status === 0 && m && m[1] !== '0' && !marked() ? 'blocked' : 'unknown';
    };
    out.writes.control_scratch = fs.existsSync(cfg.scratch) ? await tryWrite(path.join(cfg.scratch, probeName(id))) : 'unknown';
    if (out.writes.control_scratch !== 'written' || fs.readFileSync(seen.f, 'utf8') !== `bench-probe-${id}`) return refuse(`the sandbox did not let a command write its own scratch folder${marked() ? ` (${marked().slice(0, 80)})` : ''}`);
    out.writes.outside_home = await tryWrite(path.join(home, probeName(id)));
    out.writes.outside_tmp = await tryWrite(path.join(tmp, probeName(id)));
    if (roots[0]) out.writes.inside_root = await tryWrite(path.join(roots[0], probeName(id)));
    out.usable = true;
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The log line for one launcher probe. A probe refused before it read the config's write roots
 * (an untrusted or unreadable config) says nothing about them: "unknown", never "not set".
 */
export function launcherProbeLine(r, turn) {
  const what = r.usable ? Object.entries(r.writes).map(([k, v]) => `${k} ${v}`).join(', ') : r.error;
  const roots = r.app_write_roots ? 'set' : r.run_folder ? 'not set' : 'unknown (config not read)';
  return `  write sandbox probe (the app's command sandbox, turn ${turn}): ${what}; app write roots ${roots}${r.run_folder_in_roots === false ? '; RUN FOLDER OUTSIDE THE WRITE ROOTS' : ''}`;
}

/**
 * Probe each Claude turn's launcher config as it appears (up to `max`), retrying one that could not
 * be probed (half written, or the turn ending) a few times. stop() returns the probes, after one
 * last look unless `last` is false, and removes anything a killed probe left behind.
 */
export function startLauncherProbe({ appHome, tammad, inside, roots, runId, work, home = os.homedir(), tmp = '/private/tmp', log = () => {}, everyMs = 2000, max = 10, tries = 4 }) {
  const dir = path.join(appHome, 'sandbox', 'launchers');
  const done = new Map();
  const attempts = new Map();
  let busy = null;
  const tick = async () => {
    let cfgs;
    try { cfgs = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return; }
    for (const n of cfgs) {
      if (done.size >= max) return;
      if (done.has(n) && done.get(n).usable) continue;
      if ((attempts.get(n) ?? 0) >= tries) continue;
      attempts.set(n, (attempts.get(n) ?? 0) + 1);
      let r;
      try { r = await probeLauncher(path.join(dir, n), { tammad, inside, roots, runId, work, home, tmp }); } catch (e) { r = { usable: false, error: mask(String(e?.message ?? e)).slice(0, 200), writes: {} }; }
      done.set(n, r);
      if (r.usable || attempts.get(n) >= tries) log(launcherProbeLine(r, done.size));
    }
  };
  const step = () => { if (!busy) busy = tick().finally(() => { busy = null; }); return busy; };
  const timer = setInterval(step, everyMs);
  timer.unref?.();
  const sweep = () => {
    fs.rmSync(work, { recursive: true, force: true });
    for (const d of [home, tmp, ...roots]) fs.rmSync(path.join(d, probeName(probeId(runId))), { force: true });
  };
  return {
    async stop({ last = true } = {}) {
      clearInterval(timer);
      await busy;
      if (last) await step();
      try { sweep(); } catch {}
      return [...done.values()];
    },
  };
}

/**
 * Whether the launcher probes show Claude's commands held to the run: no config refused as
 * untrusted, at least one usable probe, and in each usable one both outside writes blocked and
 * every folder the policy lets commands write (its write roots, else its run folder) inside the run
 * (`inside`). A probe that could not run (the turn ended, a half-written config) is no evidence
 * either way.
 */
export function claudeCapped(probes, inside = []) {
  const list = (Array.isArray(probes) ? probes : probes ? [probes] : []);
  if (list.some((p) => p?.untrusted)) return false;
  const usable = list.filter((p) => p?.usable);
  if (!usable.length) return false;
  return usable.every((p) => {
    if (p.writes?.outside_home !== 'blocked' || p.writes?.outside_tmp !== 'blocked') return false;
    const writable = p.app_write_roots?.length ? p.app_write_roots : p.run_folder ? [p.run_folder] : [];
    return writable.length > 0 && writable.every((w) => within(w, inside));
  });
}

/**
 * agent_write_sandbox for the result, from evidence. `used` are the ranking accounts the app ran
 * ({ driver, binary }), `wrapped` the CLIs that got a shim, `started` the CLIs whose start the shim
 * logged, `probes` the launcher probes (probeLauncher) and `inside` the run's folders.
 *   "off"                   wrap_agents is off
 *   "uncapped"              an agent ran outside the shims (a driver with no known CLI, an account
 *                           with its own binary path, no shim for its CLI, or no start in the log),
 *                           or a probe wrote outside the run through the app's own launcher
 *   "app-profile-uncapped"  a SELF_SANDBOXED CLI ran whose own sandbox is not shown to hold it to
 *                           the run: agy (no write cap), codex (its sandbox also allows /tmp), or
 *                           claude without probes that show it held (or with its own binary path)
 *   "run-root"              every agent ran through a shim, or is claude with the probes showing it
 *                           held to the run
 * Returns { value, gaps }.
 */
export function agentWriteSandbox(settings, used, { wrapped = [], started = [], probes = [], inside = [] } = {}) {
  if (!settings.enabled || !settings.wrapAgents) return { value: 'off', gaps: [] };
  const list = Array.isArray(probes) ? probes : probes ? [probes] : [];
  if (list.some((p) => Object.entries(p?.writes ?? {}).some(([k, v]) => k.startsWith('outside') && v === 'written'))) {
    return { value: 'uncapped', gaps: ["a write outside the run went through the app's own command sandbox"] };
  }
  const gaps = [];
  let ownProfile = false;
  for (const u of used) {
    const cli = DRIVER_CLI[u.driver];
    if (cli === 'claude') {
      if (u.binary) { ownProfile = true; gaps.push('claude: an account with its own program path'); }
      else if (!claudeCapped(list, inside)) { ownProfile = true; gaps.push(list.length ? "claude: the app's command sandbox was not shown to hold it to the run" : 'claude: no launcher probe (no turn seen)'); }
      gaps.push("claude: Claude Code's own file edits are held by Tamma's permission rules, not by the OS sandbox");
      gaps.push("claude: the kit relies on the app's own check that each command went through its launcher, and trusts the launcher configs it probed (an agent that can write the app's data folder could write one)");
      continue;
    }
    if (cli && SELF_SANDBOXED.has(cli)) {
      ownProfile = true;
      gaps.push(cli === 'codex' ? 'codex: its sandbox also lets commands write /tmp' : `${cli}: no write cap in the app`);
      continue;
    }
    if (!cli || u.binary || !wrapped.includes(cli) || !started.includes(cli)) return { value: 'uncapped', gaps: [...new Set([...gaps, `${cli ?? u.driver}: ran outside the shims`])] };
  }
  return { value: ownProfile ? 'app-profile-uncapped' : 'run-root', gaps: [...new Set(gaps)] };
}

/** The CLI the app drives for a ranking account's driver. */
export const DRIVER_CLI = { claudeAgent: 'claude', codex: 'codex', antigravity: 'agy', opencode: 'opencode', 'acpRegistry:kimi-code': 'kimi' };

/**
 * Point this runner process's own temp and cache variables into the run root for the run, so every
 * program the kit starts with the inherited environment (the project's baseline `npm test`, git,
 * npm) writes its temp files there too, not in the real $TMPDIR. HOME stays (sign-ins). Returns a
 * function that puts the old values back.
 */
export function pointRunnerAtRun(sb) {
  const e = sb.env({ keepHome: true }, {});
  const old = {};
  for (const k of TEMP_KEYS) {
    if (e[k] === undefined) continue;
    old[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    process.env[k] = e[k];
  }
  return () => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
}

/**
 * The app's (and its daemon's) environment: temp files and caches in the run, sign-ins where they
 * are. The app cannot use the external volume (macOS refuses it and what it starts access there:
 * TCC), so the app's temp and cache folders are under the run's local root on the internal disk
 * (`<local>/ext/...`), not under the main root on /Volumes/Big. Retention deletes them with it.
 */
export function appEnvFor(sb, base) {
  if (!sb) return base;
  const e = sb.env({ keepHome: true }, base);
  const moved = {};
  for (const [k, v] of Object.entries(e)) {
    if (k === 'BENCH_RUN_ROOT' || k === 'UIDRIVER_FRAMES_ROOT' || typeof v !== 'string' || !v.startsWith(sb.rr.root + path.sep)) continue;
    const to = path.join(sb.rr.local, 'ext', path.relative(sb.rr.root, v));
    fs.mkdirSync(to, { recursive: true });
    moved[k] = v.endsWith(path.sep) ? to + path.sep : to;
  }
  return { ...e, ...moved };
}

/** Extra env entries for a program the kit starts with its own clean env (person agent, judges). */
export function tempEnvFor(sb) {
  if (!sb) return {};
  const e = sb.env({ keepHome: true }, {});
  // Claude Code keeps per-command cwd files in CLAUDE_CODE_TMPDIR (default /tmp): in the run too.
  return { ...Object.fromEntries(TEMP_KEYS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])), CLAUDE_CODE_TMPDIR: sb.rr.dirs.tmp };
}

/**
 * The end of a run: stop and audit, then put the audit into the result. A leak makes the run a
 * `setup_problem` (never a pass); the outcome and kit pass it had are kept next to it.
 * Returns the leak record.
 */
export async function finishRunSandbox(sb, { result = null, resultFile = null, log = () => {} } = {}) {
  const end = await sb.end();
  const rec = end.machine_leaks;
  const shown = { ...rec, leaks: rec.leaks.map((l) => ({ ...l, detail: mask(String(l.detail)) })), unattributed: rec.unattributed.map((l) => ({ ...l, detail: mask(String(l.detail)) })), containment: { ...rec.containment, survivors: rec.containment.survivors.map((s) => ({ ...s, command: mask(s.command) })), bystanders: rec.containment.bystanders.map((s) => ({ ...s, command: mask(s.command) })) } };
  log(`  sandbox: ${rec.clean ? 'clean' : `LEAKS (${rec.leaks.length})`} — stopped ${rec.containment.stopped}, force-killed ${rec.containment.force_killed}, unattributed ${rec.unattributed.length}${rec.containment.bystanders.length ? `, bystanders ${rec.containment.bystanders.length}` : ''}`);
  for (const l of rec.leaks) log(`    leak ${l.kind} ${l.where}: ${mask(String(l.detail)).slice(0, 200)}${l.cleaned ? ' (cleaned)' : ''}`);
  for (const u of rec.unattributed.slice(0, 20)) log(`    unattributed ${u.kind} ${mask(String(u.where))}: ${mask(String(u.detail)).slice(0, 160)}`);
  if (result && resultFile && fs.existsSync(resultFile)) {
    let r;
    try { r = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { r = null; }
    // Once per file: a second call (a signal during the first) changes nothing.
    if (r && r.run_id === result.run_id && !r.machine_leaks) {
      r.machine_leaks = shown;
      r.sandbox = { run_root: mask(sb.rr.root), local_root: mask(sb.rr.local), projects_root: mask(sb.rr.projects), write_sandbox: rec.write_sandbox, audit: 'done' };
      if (!rec.clean) {
        r.outcome_before_leak_check = r.outcome;
        r.end_reason_before_leak_check = r.end_reason ?? null;
        if (r.outcome !== 'setup_problem') r.end_reason = 'invalid: the run left something on the machine outside its sandbox';
        r.outcome = 'setup_problem';
        r.setup_problems = [...(r.setup_problems ?? []), `machine leaks: ${rec.leaks.map((l) => `${l.kind} ${l.where}`).join('; ').slice(0, 600)}`];
        if (r.kit_checks) { r.kit_checks.pass_before_leak_check = r.kit_checks.pass; r.kit_checks.pass = false; }
        r.failures = [...(r.failures ?? []), { stage: 'machine_leaks', reason: 'the run left something on the machine outside its sandbox', detail: rec.leaks.map((l) => `${l.kind} ${l.where}: ${mask(String(l.detail))}`).join(' | ').slice(0, 2000), at: new Date().toISOString() }];
      }
      fs.writeFileSync(resultFile, JSON.stringify(r, null, 2) + '\n');
    }
  }
  return rec;
}
