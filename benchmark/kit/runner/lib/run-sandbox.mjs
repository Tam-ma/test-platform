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
//                         their own): macOS cannot nest two profiles. Those runs record
//                         agent_write_sandbox "app-profile-uncapped".
//   wrap_kit_agents true  the person agent and the judges run under the write sandbox, with their
//                         sign-in folders writable
//   app_write_roots true  the app caps its own command sandboxes (Claude's shell commands, Codex's
//                         writable roots) to the run: TAMMA_SANDBOX_WRITE_ROOTS (Tamma Desktop
//                         with tamma-desktop#895; an older app ignores it)
//   agent_writable []     folders the agents may write besides the run roots (their sign-ins)
//   ignore        []      audit entries never counted, as "<label>/<glob>" (e.g. "home/Library/Caches/<bundle id>")
import { spawnSync } from 'node:child_process';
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
 * project lives in the run's projects folder; both are inside the run. Not the main root on the
 * external volume (the app cannot reach it, and an unreachable root makes the app refuse the run)
 * and not a sign-in folder (the CLIs write their sign-ins themselves, outside this sandbox; a root
 * there would only let their commands write it). The folders are made here: a missing root is
 * refused. `appHome` is the app's data folder (TAMMA_HOME).
 */
export function appWriteRoots(sb, appHome) {
  const roots = [path.join(appHome, 'worktrees'), sb.rr.projects];
  for (const r of roots) fs.mkdirSync(r, { recursive: true });
  return roots;
}

/**
 * Try the app's own command sandbox while a turn runs. For each Claude turn Tamma writes a launcher
 * config to <TAMMA_HOME>/sandbox/launchers/<id>.json (the turn's run folder, scratch folder, write
 * roots, and the program that confines each shell command) and removes it when the turn ends. The
 * probe copies that config with its own failure marker, seen marker and process-group folder (so
 * the app's own markers, which prove to the app that Claude's commands went through the sandbox,
 * are never touched), and runs the same program with the same policy: one write outside the run in
 * the home folder, one in /tmp, and one in the first write root outside the run folder (written
 * only when the app applied TAMMA_SANDBOX_WRITE_ROOTS), after a control write to the turn's scratch
 * folder (always writable: if it is not written, the probe proves nothing). Whatever got written is
 * removed. `work` is
 * a folder of the kit's own for the copy and the markers.
 * Returns { usable, app_write_roots, run_folder, writes: { outside_home, outside_tmp, inside_root } }
 * with each write "blocked" or "written".
 */
export function probeLauncher(configFile, { roots = [], runId = 'run', home = os.homedir(), tmp = '/private/tmp', work }) {
  const id = String(runId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
  const out = { at: new Date().toISOString(), usable: false, app_write_roots: null, run_folder: null, writes: {} };
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { out.error = 'launcher config unreadable'; return out; }
  out.app_write_roots = Array.isArray(cfg.write_roots) ? cfg.write_roots : null;
  out.run_folder = cfg.run_root ?? null;
  if (!cfg.probe || !path.isAbsolute(cfg.probe) || !cfg.run_root || !fs.existsSync(cfg.run_root)) { out.error = 'launcher config without a program or run folder'; return out; }
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(work, 'probe-'));
  try {
    const marker = (name) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, '', { mode: 0o600 });
      fs.chmodSync(f, 0o600);
      const st = fs.statSync(f, { bigint: true });
      return { f, id: `{"dev":${st.dev},"ino":${st.ino}}` };
    };
    const failed = marker('failed');
    const seen = marker('seen');
    const pgids = path.join(dir, 'pgids');
    fs.mkdirSync(pgids, { mode: 0o700 });
    // The ids are u64s: written as text so no precision is lost on the way.
    const copy = { ...cfg, failure_marker: failed.f, failure_marker_id: '@FAILED@', seen_marker: seen.f, seen_marker_id: '@SEEN@', seen_nonce: `bench-probe-${id}`, pgids_dir: pgids };
    const cfgFile = path.join(dir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify(copy).replace('"@FAILED@"', failed.id).replace('"@SEEN@"', seen.id), { mode: 0o600 });
    const { dev, ino } = fs.statSync(failed.f, { bigint: true });
    const run = (command) => spawnSync(cfg.probe, ['tamma-sandbox-exec', '--config', cfgFile, '--failure-marker', failed.f, '--failure-marker-dev', String(dev), '--failure-marker-ino', String(ino), '--', command], { cwd: cfg.run_root, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, SHELL: '/bin/sh' }, encoding: 'utf8', timeout: 30000 });
    const ok = run('true');
    out.usable = ok.status === 0 && fs.readFileSync(seen.f, 'utf8') === `bench-probe-${id}`;
    if (!out.usable) { out.error = `the sandbox did not run a command (exit ${ok.status ?? ok.signal}${fs.readFileSync(failed.f, 'utf8') ? `, ${fs.readFileSync(failed.f, 'utf8').slice(0, 80)}` : ''})`; return out; }
    // The control: the turn's scratch folder is always writable. Not written means the probe proves nothing.
    if (cfg.scratch && fs.existsSync(cfg.scratch)) {
      const c = path.join(cfg.scratch, `.tamma-bench-write-probe-${id}`);
      run(`: > ${shellQuote(c)}`);
      out.writes.control_scratch = fs.existsSync(c) ? 'written' : 'blocked';
      fs.rmSync(c, { force: true });
    }
    if (out.writes.control_scratch !== 'written') { out.usable = false; out.error = 'the sandbox did not let a command write its own scratch folder'; return out; }
    const targets = { outside_home: path.join(home, `.tamma-bench-write-probe-${id}`), outside_tmp: path.join(tmp, `tamma-bench-write-probe-${id}`), ...(roots[0] ? { inside_root: path.join(roots[0], `.tamma-bench-write-probe-${id}`) } : {}) };
    for (const [k, t] of Object.entries(targets)) {
      fs.rmSync(t, { force: true });
      run(`: > ${shellQuote(t)}`);
      out.writes[k] = fs.existsSync(t) ? 'written' : 'blocked';
      fs.rmSync(t, { force: true });
    }
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Watch for the first Claude turn's launcher config and probe it once. stop() returns what was found. */
export function startLauncherProbe({ appHome, roots, runId, work, log = () => {}, everyMs = 2000 }) {
  const dir = path.join(appHome, 'sandbox', 'launchers');
  let found = null;
  const tick = () => {
    if (found) return;
    let cfgs;
    try { cfgs = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return; }
    if (!cfgs.length) return;
    try { found = probeLauncher(path.join(dir, cfgs[0]), { roots, runId, work }); } catch (e) { found = { usable: false, error: mask(String(e?.message ?? e)).slice(0, 200), writes: {} }; }
    log(`  write sandbox probe (the app's command sandbox): ${found.usable ? Object.entries(found.writes).map(([k, v]) => `${k} ${v}`).join(', ') : found.error}; app write roots ${found.app_write_roots ? 'set' : 'not set'}`);
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return { stop({ last = true } = {}) { clearInterval(timer); if (last) tick(); return found; } };
}

/**
 * Whether the launcher probe shows Claude's commands held to the run: usable, both outside writes
 * blocked, and every folder the policy lets them write (its write roots, else its run folder) inside
 * one of the run's folders `inside`.
 */
export function claudeCapped(probe, inside = []) {
  if (!probe?.usable || probe.writes?.outside_home !== 'blocked' || probe.writes?.outside_tmp !== 'blocked') return false;
  const writable = probe.app_write_roots?.length ? probe.app_write_roots : probe.run_folder ? [probe.run_folder] : [];
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const homes = inside.map(real);
  return writable.length > 0 && writable.every((w) => homes.some((h) => real(w) === h || real(w).startsWith(h + path.sep)));
}

/**
 * agent_write_sandbox for the result, from evidence. `used` are the ranking accounts the app ran
 * ({ driver, binary }), `wrapped` the CLIs that got a shim, `started` the CLIs whose start the shim
 * logged, `probe` the launcher probe (probeLauncher) and `inside` the run's folders.
 *   "off"                   wrap_agents is off
 *   "uncapped"              an agent ran outside the shims (a driver with no known CLI, an account
 *                           with its own binary path, no shim for its CLI, or no start in the log),
 *                           or the probe wrote outside the run through the app's own launcher
 *   "app-profile-uncapped"  a SELF_SANDBOXED CLI ran whose own sandbox is not shown to hold it to
 *                           the run: agy (no write cap), codex (its sandbox also allows /tmp), or
 *                           claude without a probe that shows it held
 *   "run-root"              every agent ran through a shim, or is claude with the probe showing it
 *                           held to the run
 * Returns { value, gaps }.
 */
export function agentWriteSandbox(settings, used, { wrapped = [], started = [], probe = null, inside = [] } = {}) {
  if (!settings.enabled || !settings.wrapAgents) return { value: 'off', gaps: [] };
  const gaps = [];
  if (probe?.writes && Object.entries(probe.writes).some(([k, v]) => k.startsWith('outside') && v === 'written')) {
    return { value: 'uncapped', gaps: ["a write outside the run went through the app's own command sandbox"] };
  }
  let ownProfile = false;
  for (const u of used) {
    const cli = DRIVER_CLI[u.driver];
    if (cli === 'claude') {
      if (!claudeCapped(probe, inside)) { ownProfile = true; gaps.push(probe ? "claude: the app's command sandbox was not shown to hold it to the run" : 'claude: no launcher probe (no turn seen)'); }
      gaps.push("claude: Claude Code's own file edits are held by Tamma's permission rules, not by the OS sandbox");
      continue;
    }
    if (cli && SELF_SANDBOXED.has(cli)) {
      ownProfile = true;
      gaps.push(cli === 'codex' ? 'codex: its sandbox also lets commands write /tmp' : `${cli}: no write cap in the app`);
      continue;
    }
    if (!cli || u.binary || !wrapped.includes(cli) || !started.includes(cli)) return { value: 'uncapped', gaps: [...gaps, `${cli ?? u.driver}: ran outside the shims`] };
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
