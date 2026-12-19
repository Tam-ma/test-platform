// The UI driver's use of the sandbox library (lib/sandbox): one sandbox per run, its environment for
// the app and the programs the kit starts, and what a leak does to the result.
//
// Settings (config/ui-driver.json `sandbox`, all optional):
//   enabled       true    one sandbox root per run (BENCH_SANDBOX=0 turns it off for a run)
//   wrap_checks   true    the kit's own checks (evaluation worker: npm test, hidden checks, dev
//                         servers) run under the write sandbox
//   wrap_agents   false   the coding agents the app starts run under the write sandbox, through PATH
//                         shims (needs `agent_writable` for their sign-in folders; see the README)
//   agent_writable []     folders the agents may write besides the run roots (their sign-ins)
//   ignore        []      audit entries never counted, as "<label>/<glob>" (e.g. "home/Library/Caches/<bundle id>")
import fs from 'node:fs';
import path from 'node:path';
import { beginRun } from './sandbox/index.mjs';
import { profileText, writeShims } from './sandbox/seatbelt.mjs';
import { expandHome } from './app.mjs';
import { mask } from './util.mjs';

export const sandboxSettings = (ui) => {
  const s = ui?.sandbox ?? {};
  return {
    enabled: process.env.BENCH_SANDBOX !== '0' && s.enabled !== false,
    wrapChecks: s.wrap_checks !== false,
    wrapAgents: s.wrap_agents === true,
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

const AGENT_TOOLS = ['claude', 'codex', 'opencode', 'agy', 'gemini'];

/**
 * wrap_agents: PATH shims that run each coding agent the app starts under a write sandbox that
 * also allows its sign-in folders (agent_writable). Returns the app env with the shims first on PATH.
 */
export function writeAgentShims(sb, settings, env) {
  const profile = path.join(sb.rr.dirs.sandbox, 'agents.sb');
  const protect = [sb.rr.dirs.sandbox, sb.rr.dirs.leaks, ...['.bench-run.json', '.alive', '.ended', '.retained', 'machine-leaks.json'].map((n) => path.join(sb.rr.root, n))];
  fs.writeFileSync(profile, profileText({ writable: [...sb.rr.roots, ...settings.agentWritable], protect }));
  const dirs = String(env.PATH || '').split(':').filter((d) => d && d !== sb.rr.dirs.shims);
  const tools = {};
  for (const t of AGENT_TOOLS) {
    const hit = dirs.map((d) => path.join(d, t)).find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } });
    if (hit) tools[t] = fs.realpathSync(hit);
  }
  writeShims(sb.rr, profile, tools);
  return { ...env, PATH: [sb.rr.dirs.shims, ...dirs].join(':') };
}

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
  return Object.fromEntries(TEMP_KEYS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));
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
