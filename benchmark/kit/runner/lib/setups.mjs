// The nine setups: what each needs, whether it can run today, and how it is switched on.
//
// Since v0.1.22 every data folder is set up without Tamma Desktop, with the app's own
// unattended command-line setup (tamma-desktop #196, #220):
//
//   TAMMA_HOME=<new empty folder> tamma unattended init         before the daemon starts
//   tamma unattended automation-level 75                         every setup
//   tamma unattended tutorial --complete                         every setup
//   tamma unattended ranking --accept-suggested                  every setup (after the accounts)
//   (test seat put into TAMMA_HOME/brain, with its refresh value) Tamma AI setups (before the daemon)
//   tamma unattended brain-configure --tamma-ai on               Tamma AI setups
//   tamma unattended workflow-consent                            Tamma AI setups
//   tamma unattended decisions-key --key-file <batch key file>   Jev setups (owner's key, read once per batch)
//   tamma unattended decisions-consent                           Jev setups (consent version 2)
//
// All of it runs while setup is open: the first agent process seals the folder and every setup
// command is refused after that. Answering (`tamma unattended approvals ...`) stays open.
// Secrets never go on argv and are never written to the results or logs. The daemon is never
// given a Desktop session.
//
// Seats and keys:
// - Tamma AI setups sign in with the benchmark's own test seats (2026-12-04), never with the
//   owner's: state/seats/home-paid for the full-Brain setups, state/seats/home-free for the Lite
//   setups. Before each run the seat is locked and its three brain files (device.json, device.key,
//   session.dat, with the refresh value) are copied into the run's TAMMA_HOME/brain (0600), so the
//   run's app renews the seat itself. When the run ends, session.dat is saved back to the seat
//   folder, the run's copies are deleted and the lock is released. A lock left by a dead run is
//   recovered the same way before the next run. The kit never reads ~/.tamma/brain.
// - Jev setups use the owner's TypeSafe key from the Keychain (service app.tamma.desktop.jev,
//   account = hex SHA-256 of the real path of ~/.tamma). It is read ONCE per batch: `security ... -w`
//   writes it straight into one 0600 file under BENCH_ROOT (macOS asks once; click "Allow", not
//   "Always Allow"), each run's `tamma unattended decisions-key --key-file` reads that file, and
//   the file is overwritten and deleted when the batch ends, also on a crash or Ctrl-C. Each run
//   folder's own Keychain entry (written by tammad) keeps a copy.
//
// Jev setups (4-9) start each run with the benchmark run settings of #212 (`orc.chat` `jev`):
// every Jev point acts, with the per-point thresholds fitted by the eval harness (#213,
// `tamma-jev-eval run --live --thresholds-out`), context mode full (4-6) or abstract (7-9).
//
// Each setup is guarded: the runner refuses a real run until every need below is marked done
// in config/setups.json ("needs_done") AND its automatic check passes.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, readJson, run as execRun, scrubBenchSecrets } from './util.mjs';

export const NEEDS = {
  lite_on_cloudflare: {
    what: 'Tamma AI Lite (the playbook engine from TammaBrain, reference pack) deployed on Cloudflare and reachable.',
    // Desktop finds Lite by path on the seat's Brain origin (#274); an unauthenticated start must answer 401.
    check: () => probeHttp('POST', `${brainOrigin()}/v1/lite/workflows/start`, 401),
  },
  lite_endpoint_configured: {
    what: 'Desktop routes a free seat to the Lite endpoint (by seat tier), speaking the same protocol as the Brain.',
    check: () => null,
  },
  desktop_signed_in_free_seat: {
    what: "The benchmark's own free test seat, enrolled once in state/seats/home-free (TammaDesktop docs/guides/BENCH-TEST-SEAT.md). Its sign-in is in the keychain, scoped to that folder's path, so each Lite run locks it and runs in that folder (fresh from home-free.pristine); the folder moves to the run's data-folder name when the run ends.",
    check: () => testSeatStatus('free').problem ?? testSeatLive('free').problem,
  },
  elsa_pause_resume_client: {
    what: 'The Desktop client work for Elsa pause/resume (WaitForDesktopStep), so a Brain workflow can hand a step to the Desktop and continue.',
    check: () => null,
  },
  desktop_signed_in_paid_seat: {
    what: "The benchmark's own paid test seat, enrolled once in state/seats/home-paid (TammaDesktop docs/guides/BENCH-TEST-SEAT.md). Its sign-in is in the keychain, scoped to that folder's path, so each full-Brain run locks it and runs in that folder (fresh from home-paid.pristine); the folder moves to the run's data-folder name when the run ends.",
    check: () => testSeatStatus('paid').problem ?? testSeatLive('paid').problem,
  },
  brain_cell_reachable: {
    what: 'A Tamma Brain Elsa cell with the orchestrator workflows seeded, reachable from this computer.',
    check: () => probeHttp('GET', `${brainOrigin()}/readyz`, 200),
  },
  jev_wired_as_orchestrator_reasoning: {
    what: "Jev wired in as the orchestrator's reasoning step (`jev.decide`). In v0.1.22 the tool is offered only when the project's runtime setting project.jev_reasoning is true, and only Tamma Desktop may write it (config.set_local needs the Desktop session; no unattended command and no Settings switch exists). The fixed points P3-P7 act without it.",
    check: () => null,
  },
  desktop_unattended_start_and_done: {
    what: 'Daemon driver only. v0.1.22 has no unattended way to (1) approve a start that names a test or lint command (orc.approve_start is Desktop-only, and the orchestrator names the test command when it starts work), or (2) confirm the project test command, without which the completion check never says all_done (tests_on_base: "Confirm the project test_command"). Needs a Desktop change: both answerable by a plain client in a folder of unattended origin, like task.respond (#220).',
    check: () => null,
  },
  jev_thresholds: {
    what: 'Per-point Jev thresholds fitted by the eval harness (#213) on a live run: tamma-jev-eval run --live --thresholds-out <file>. Read from config/jev-thresholds.json (or JEV_THRESHOLDS_FILE).',
    check: () => {
      const t = loadThresholds();
      return t.ok ? null : t.problem;
    },
  },
  jev_api_key: {
    what: "The owner's Jev (TypeSafe) key from the Keychain (service app.tamma.desktop.jev, account = SHA-256 of ~/.tamma), handed to each run folder with `tamma unattended decisions-key --key-file`. The run folder's own Keychain entry is a separate one (SHA-256 of that folder).",
    check: () => ownerJevKeyPresent().problem,
  },
};

export function loadSetups(file) {
  return readJson(file || path.join(KIT_DIR, 'config', 'setups.json'));
}

export function findSetup(setups, id) {
  const s = setups.setups.find((x) => String(x.id) === String(id));
  if (!s) throw new Error(`unknown setup "${id}" (1-9)`);
  return s;
}

/** Why a setup cannot run right now. Empty list = it can. */
export function unmetNeeds(setups, setup, { driver = null } = {}) {
  const done = new Set(setups.needs_done || []);
  const unmet = [];
  for (const need of [...(setup.needs || []), ...((driver && setups._driver_needs?.[driver]) || [])]) {
    const def = NEEDS[need];
    if (!def) {
      unmet.push({ need, why: 'unknown need in config/setups.json' });
      continue;
    }
    if (!done.has(need)) {
      unmet.push({ need, why: `not marked done in config/setups.json "needs_done": ${def.what}` });
      continue;
    }
    const problem = def.check();
    if (problem) unmet.push({ need, why: problem });
  }
  return unmet;
}

/** The seat's Brain origin (from a test seat's session.dat; the default when there is none). */
function brainOrigin() {
  for (const kind of Object.keys(SEAT_KINDS)) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(seatsDir(), SEAT_KINDS[kind], 'brain', 'session.dat'), 'utf8'));
      if (typeof d.brain_origin === 'string' && /^https:\/\//.test(d.brain_origin)) return d.brain_origin.replace(/\/+$/, '');
    } catch {}
  }
  return 'https://brain.tamma.dev';
}
/** The live Tamma AI backend's /version JSON (no credentials), or { error }. */
export function brainVersion() {
  const r = spawnSync('/usr/bin/curl', ['-s', '--max-time', '15', `${brainOrigin()}/version`], { encoding: 'utf8' });
  try { return { at: new Date().toISOString(), ...JSON.parse(r.stdout) }; } catch { return { at: new Date().toISOString(), error: (r.stdout || r.stderr || 'no answer').slice(0, 200) }; }
}
/** null when `method url` answers `want` (no body, no credentials), else why not. */
function probeHttp(method, url, want) {
  const r = spawnSync('/usr/bin/curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-X', method, '--max-time', '15', url], { encoding: 'utf8' });
  const code = Number((r.stdout || '').trim());
  return code === want ? null : `${method} ${url} answered ${code || 'nothing'} (expected ${want})`;
}

// ---- secrets: from the environment or a file, never argv -----------------------------------------

const OWNER_HOME = path.join(os.homedir(), '.tamma');
export const JEV_KEY_LABEL = 'owner (copied from keychain)';
const JEV_KEYCHAIN_SERVICE = 'app.tamma.desktop.jev';
// ---- The benchmark's own test seats ---------------------------------------------------------------
// Two enrolled test seats: state/seats/home-paid and home-free (made once with `tamma unattended
// init` + `enroll`, see TammaDesktop docs/guides/BENCH-TEST-SEAT.md). Since TammaDesktop #645 the
// seat token, refresh value and device key live in the OS keychain (service
// app.tamma.desktop.brain), under an account scoped to the data folder's PATH (hex SHA-256 of the
// path string). They can't be copied to another folder, so a Tamma AI run uses the seat folder
// itself as its data folder:
//   - `<seat>.pristine` is a copy of the seat folder taken right after enrolment (settings such as
//     Tamma AI on and workflow consent live in tamma.db, so the folder can't just be emptied);
//   - prepare: lock, move the seat folder aside, copy the pristine one into its place;
//   - finish: move the seat folder to the run's own data-folder name (the run's record), copy the
//     pristine one back, unlock.
// The keychain items stay with the path, so the app renews the seat in place and the next run
// gets the renewed seat. Seat, refresh and key values never touch a file the kit reads.
const BRAIN_KEYCHAIN_SERVICE = 'app.tamma.desktop.brain';
const SEAT_SESSION_ITEM = 'seat-session';

/** Where the test seats' persistent folders live (BENCH_SEATS_DIR only for the selftest). */
// Resolve links: kit-link.sh links state/ in, and a seat's keychain scope is its real path.
export const seatsDir = () => {
  if (process.env.BENCH_SEATS_DIR) return process.env.BENCH_SEATS_DIR;
  const p = path.join(KIT_DIR, 'state', 'seats');
  try { return fs.realpathSync(p); } catch { return p; }
};
export const SEAT_KINDS = { paid: 'home-paid', free: 'home-free' };
/** The seat's data folder: a Tamma AI run's data folder is exactly this path. */
export const seatHome = (kind) => path.join(seatsDir(), SEAT_KINDS[kind]);
const seatPristine = (kind) => `${seatHome(kind)}.pristine`;
const seatLockFile = (kind) => path.join(seatsDir(), `${kind}.lock`);
const seatLabel = (kind) => `test seat (${kind})`;
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
/** The app's keychain scope for a data folder: hex SHA-256 of the path string (tammad decisions::keychain::scope). */
export const seatKeychainScope = (home) => crypto.createHash('sha256').update(home).digest('hex');
/** Is the seat's sign-in in the keychain? Attributes only: no secret is read, no prompt. BENCH_SEAT_KEYCHAIN=skip for the selftest. */
function seatInKeychain(kind) {
  if (process.env.BENCH_SEAT_KEYCHAIN === 'skip') return true;
  const r = spawnSync('/usr/bin/security', ['find-generic-password', '-s', BRAIN_KEYCHAIN_SERVICE, '-a', `${seatKeychainScope(seatHome(kind))}/${SEAT_SESSION_ITEM}`], { encoding: 'utf8', timeout: 30000 });
  return r.status === 0;
}

/** Which test seat a setup uses: 'paid', 'free', or null (no Tamma AI). */
export function seatKindFor(setup) {
  const needs = setup?.needs || [];
  if (needs.includes('desktop_signed_in_paid_seat')) return 'paid';
  if (needs.includes('desktop_signed_in_free_seat')) return 'free';
  if (setup?.tamma_ai === 'full') return 'paid';
  if (setup?.tamma_ai === 'lite') return 'free';
  return null;
}

/**
 * A test seat's folders and keychain item, offline. problem = why a run cannot use it now (null
 * when it can). Whether the server still takes the seat is testSeatLive().
 */
export function testSeatStatus(kind) {
  if (!SEAT_KINDS[kind]) return { ok: false, problem: `unknown test seat "${kind}" (paid or free)` };
  const where = `state/seats/${SEAT_KINDS[kind]}`;
  const how = 'enroll it (TammaDesktop docs/guides/BENCH-TEST-SEAT.md), then copy the folder to <folder>.pristine before any run';
  const info = { kind };
  const lockHeld = (() => { try { return JSON.parse(fs.readFileSync(seatLockFile(kind), 'utf8')); } catch { return null; } })();
  // During a run the folder is being swapped: the pristine copy and the lock are what count.
  const runningNow = lockHeld && pidAlive(lockHeld.pid);
  if (!runningNow && !fs.existsSync(path.join(seatHome(kind), 'brain', 'device.json'))) return { ok: false, ...info, problem: `the ${kind} test seat's folder is missing or not enrolled (${where}/brain/device.json): ${how}` };
  if (!fs.existsSync(path.join(seatPristine(kind), 'brain', 'device.json'))) return { ok: false, ...info, problem: `the ${kind} test seat has no pristine copy (${where}.pristine): copy ${where} to ${where}.pristine right after enrolling, before any run` };
  if (!seatInKeychain(kind)) return { ok: false, ...info, problem: `the ${kind} test seat is not signed in (no ${SEAT_SESSION_ITEM} item in the keychain for ${where}): ${how}` };
  return { ok: true, ...info, problem: null };
}

/**
 * Ask the app whether the server still takes the seat: `tamma --json ai status` on the seat folder
 * (daemon started and stopped around it). Needs BENCH_CLI; skipped (null problem) without it or
 * while a run holds the seat. Never prints the seat, refresh or key value: only status fields.
 */
export function testSeatLive(kind) {
  const cli = process.env.BENCH_CLI;
  const base = { kind, checked: false };
  if (!cli || !fs.existsSync(cli)) return { ...base, problem: null, note: 'BENCH_CLI not set: live seat check skipped' };
  let held = null;
  try { held = JSON.parse(fs.readFileSync(seatLockFile(kind), 'utf8')); } catch {}
  if (held && pidAlive(held.pid)) return { ...base, problem: null, note: `in use by run pid ${held.pid}: live seat check skipped` };
  const home = seatHome(kind);
  const opts = { encoding: 'utf8', timeout: 60000 };
  const running = stopSeatDaemon(kind);
  if (running) return { ...base, problem: running };
  // The seat's keychain items belong to the APP's tammad (the one every run uses): a daemon the
  // CLI starts itself is another binary, and macOS would ask the person to allow it.
  const tammad = process.env.BENCH_APP ? path.join(process.env.BENCH_APP, 'Contents', 'MacOS', 'tammad') : null;
  if (!tammad || !fs.existsSync(tammad)) return { ...base, problem: null, note: "BENCH_APP not set: live seat check skipped (it must use the app's tammad)" };
  const sock = path.join(home, 'daemon.sock');
  const d0 = spawn(tammad, ['run', '--home', home], { stdio: 'ignore', env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', TAMMA_HOME: home }, detached: false });
  for (let i = 0; i < 120 && !fs.existsSync(sock); i++) spawnSync('/bin/sleep', ['0.25']);
  const r = fs.existsSync(sock) ? execRun(cli, ['--home', home, '--json', 'ai', 'status'], { timeoutMs: 60000 }) : { status: null, stdout: '' };
  try { d0.kill('SIGTERM'); } catch {}
  // (A child is only reaped when the event loop runs, so wait for its pid file to go instead.)
  for (let i = 0; i < 80 && fs.existsSync(path.join(home, 'daemon.pid')); i++) spawnSync('/bin/sleep', ['0.25']);
  let d = null;
  try { d = JSON.parse(r.stdout); d = d?.data ?? d; } catch {}
  if (!d) return { ...base, problem: `the ${kind} test seat's status could not be read (tamma ai status exit ${r.status})` };
  const st = { ...base, checked: true, signed_in: d.signed_in ?? null, seat_tier: d.seat_tier ?? null, engine: d.engine ?? null, seat_refreshable: d.seat_refreshable ?? null, seat_expires_at_ms: d.seat_expires_at_ms ?? null };
  const how = 'make a new one (TammaDesktop docs/guides/BENCH-TEST-SEAT.md) and enroll it in this folder';
  if (d.signed_in !== true) return { ...st, problem: `the ${kind} test seat is not signed in: ${how}` };
  if (d.seat_refreshable !== true) return { ...st, problem: `the ${kind} test seat can no longer be renewed (expired ${d.seat_expires_at_ms ? new Date(d.seat_expires_at_ms).toISOString() : '?'}): ${how}` };
  const isFree = d.seat_tier === 'free';
  if ((kind === 'free') !== isFree) return { ...st, problem: `the ${kind} test seat's tier is "${d.seat_tier ?? '?'}": it must be ${kind === 'free' ? 'free' : 'a paid tier'}` };
  const engine = kind === 'free' ? 'lite' : 'full';
  if (d.engine !== engine) return { ...st, problem: `the ${kind} test seat's engine is "${d.engine ?? '?'}": it must be ${engine}` };
  return { ...st, problem: null };
}

/**
 * Stop a tammad left running on the seat's own folder (the CLI starts one for `ai status`, `enroll`
 * and the like). Only a process whose command line names this seat folder is ever signalled.
 * null when none is left.
 */
function stopSeatDaemon(kind) {
  const home = seatHome(kind);
  let pid = null;
  try { pid = JSON.parse(fs.readFileSync(path.join(home, 'daemon.pid'), 'utf8')).pid ?? null; } catch {}
  if (!pidAlive(pid)) return null;
  const cmd = spawnSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '';
  if (!cmd.includes(home)) return null; // the pid file is stale and the number belongs to something else
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const end = Date.now() + 20000;
  while (pidAlive(pid) && Date.now() < end) spawnSync('/bin/sleep', ['0.25']);
  return pidAlive(pid) ? `a tammad (pid ${pid}) is running on the ${kind} test seat's own folder and did not stop; stop it first (two apps on one seat break it)` : null;
}

/** Move the seat folder to `to` (never deleted) and put a fresh copy of the pristine folder in its place. */
function swapSeatFolder(kind, to) {
  const home = seatHome(kind);
  if (fs.existsSync(home)) {
    if (fs.existsSync(to)) throw Object.assign(new Error(`${to} already exists`), { code: 'EEXIST' });
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(home, to);
  }
  fs.cpSync(seatPristine(kind), home, { recursive: true, preserveTimestamps: true });
  fs.chmodSync(home, 0o700);
}

/** Take the seat's lock for this run, or say who holds it. A lock left by a dead run is recovered first. */
function lockSeat(kind, archive) {
  const file = seatLockFile(kind);
  let recovered = null;
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, home: seatHome(kind), archive, kind, at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
      return { ok: true, recovered };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let held = null;
    try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (held && held.pid !== process.pid && pidAlive(held.pid)) {
      return { ok: false, problem: `the ${kind} test seat is in use by another run (pid ${held.pid}, since ${held.at}): runs on one seat are serial. Wait for it to end (lock: ${file})` };
    }
    // A dead run's lock: keep what it left as its record and restore the pristine folder.
    const to = held?.archive ? `${held.archive}` : `${seatHome(kind)}.leftover-${Date.now().toString(36)}`;
    try { stopSeatDaemon(kind); swapSeatFolder(kind, fs.existsSync(to) ? `${to}.leftover-${Date.now().toString(36)}` : to); recovered = { from_dead_run: true, archived_to: to, problem: null }; }
    catch (e) { recovered = { from_dead_run: true, archived_to: null, problem: `could not restore the seat folder: ${e.code || e.message}` }; }
    fs.rmSync(file, { force: true });
  }
  return { ok: false, problem: `could not lock the ${kind} test seat (${file})` };
}

/**
 * Start of a Tamma AI run: lock the seat and give it a fresh copy of the pristine folder. The
 * run's data folder must be seatHome(kind) (the keychain items are scoped to that path); at the
 * end finishTestSeat() moves it to `archive`, the run's own data-folder name. Call before `tamma
 * unattended init` and the daemon; ALWAYS call finishTestSeat() when the run ends.
 */
export function prepareTestSeat(home, kind, archive) {
  const base = { seat: seatLabel(kind), test_seat: true, seat_kind: kind };
  if (home !== seatHome(kind)) return { ok: false, problem: `a ${kind} test seat run must use the seat folder as its data folder (${seatHome(kind)}), not ${home}`, record: base };
  const st = testSeatStatus(kind);
  if (!st.ok) return { ok: false, problem: st.problem, record: base };
  const lock = lockSeat(kind, archive);
  if (!lock.ok) return { ok: false, problem: lock.problem, record: base };
  try {
    const running = stopSeatDaemon(kind);
    if (running) { fs.rmSync(seatLockFile(kind), { force: true }); return { ok: false, problem: running, record: base }; }
    // Whatever status checks did to the folder since the last run is kept next to the run's record.
    swapSeatFolder(kind, `${archive}.before`);
  } catch (e) {
    fs.rmSync(seatLockFile(kind), { force: true });
    return { ok: false, problem: `could not give the ${kind} test seat a fresh folder: ${e.code || e.message}`, record: base };
  }
  return { ok: true, problem: null, record: { ...base, data_folder: home, archive, prepared_at: new Date().toISOString(), ...(lock.recovered ? { recovered_from_dead_run: lock.recovered } : {}) } };
}

/**
 * End of a run (after the daemon and the app have stopped): move the seat folder to the run's
 * archive name, put a fresh pristine copy back, release the lock. Does nothing unless this run
 * holds the seat's lock.
 */
export function finishTestSeat(home, kind) {
  const file = seatLockFile(kind);
  let held = null;
  try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!held || held.pid !== process.pid || held.home !== home) return { held: false, archived_to: null, problem: null };
  try { stopSeatDaemon(kind); swapSeatFolder(kind, held.archive); }
  catch (e) { return { held: true, archived_to: null, problem: `could not move the seat folder to ${held.archive}: ${e.code || e.message} (the lock is kept; the next run recovers it)` }; }
  fs.rmSync(file, { force: true });
  return { held: true, archived_to: held.archive, problem: null, at: new Date().toISOString() };
}

/** Keychain account for a data folder, as tamma-jev-eval key.rs: hex SHA-256 of its real path. */
export function jevKeychainAccount(root) {
  return crypto.createHash('sha256').update(fs.realpathSync(root)).digest('hex');
}

/** Is the owner's Jev key in the Keychain? Reads the item's attributes only (no secret, no prompt). */
export function ownerJevKeyPresent() {
  if (!fs.existsSync(OWNER_HOME)) return { ok: false, problem: 'no ~/.tamma: the owner has no Tamma data folder' };
  const r = spawnSync('/usr/bin/security', ['find-generic-password', '-s', JEV_KEYCHAIN_SERVICE, '-a', jevKeychainAccount(OWNER_HOME)], { encoding: 'utf8', timeout: 30000 });
  if (r.status === 0) return { ok: true, problem: null };
  return { ok: false, problem: "the owner's Jev key is not in the Keychain (service app.tamma.desktop.jev for ~/.tamma): save it once in Tamma Desktop (Settings > Fast decisions)" };
}

// ---- The owner's Jev key: read ONCE per batch -------------------------------------------------------
// The Keychain item trusts only the installed app's tammad, so every `security -w` read makes
// macOS ask the person at the computer. The key is therefore read once per batch: `security -w`
// writes it straight into one 0600 file under BENCH_ROOT (never through this process), each run's
// `tamma unattended decisions-key --key-file` reads that file, and the file is overwritten and
// deleted when the batch ends, also on a crash or Ctrl-C. Click "Allow" (not "Always Allow",
// which would let anything that calls /usr/bin/security read the key).
let batchKey = null; // { file } | { problem }

// The selftest replaces the Keychain with a stand-in, so it never reads the real key or shows a
// Keychain prompt. The stand-in gets the open 0600 file descriptor and writes a fake key into it.
let testKeyReader = null;
export function useStandInJevKeyReader(reader) {
  testKeyReader = reader;
  batchKey = null;
}

function dropKeyFile(file) {
  try {
    fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size));
  } catch {
    // still delete it
  }
  fs.rmSync(file, { force: true });
}

/** Overwrite and delete the batch's key file (end of batch; also runs on exit, crash, Ctrl-C). */
export function dropOwnerJevKey() {
  if (batchKey?.file && !batchKey.borrowed) dropKeyFile(batchKey.file);
  batchKey = null;
}

let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', dropOwnerJevKey);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      dropOwnerJevKey();
      process.exit(128 + (os.constants.signals[sig] ?? 1));
    });
  }
  process.on('uncaughtException', (e) => {
    dropOwnerJevKey();
    console.error(e);
    process.exit(1);
  });
}

/** Read the owner's Jev key from the Keychain into the batch's key file (once). */
export function readOwnerJevKeyOnce({ log = console.log, dir = BENCH_ROOT } = {}) {
  if (batchKey) return batchKey;
  // A run started by runner/batch.mjs uses the key file the batch read once (only its path is passed).
  const borrowed = process.env.BENCH_JEV_KEY_FILE;
  if (borrowed) {
    const ok = fs.existsSync(borrowed) && fs.statSync(borrowed).size > 0;
    return (batchKey = ok ? { file: borrowed, borrowed: true } : { problem: "the batch's Jev key file is missing or empty (the batch reads the key once; run the batch again)" });
  }
  const present = testKeyReader ? { ok: true } : ownerJevKeyPresent();
  if (!present.ok) return (batchKey = { problem: present.problem });
  hookExit();
  const file = path.join(dir, `.jev-key-batch-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(file, 'wx', 0o600);
  // The item's access list may trust /usr/bin/security, so macOS may show no prompt at all (Desktop
  // security bug, 2026-12-03). Never claim a prompt happened.
  if (!testKeyReader) log('  reading the Jev key from the Keychain with /usr/bin/security (macOS may or may not ask; if it asks, click "Allow").');
  let problem = null;
  try {
    const r = testKeyReader ? testKeyReader(fd) : spawnSync('/usr/bin/security', ['find-generic-password', '-s', JEV_KEYCHAIN_SERVICE, '-a', jevKeychainAccount(OWNER_HOME), '-w'], { stdio: ['ignore', fd, 'pipe'], timeout: 180000 });
    fs.closeSync(fd);
    if (r.error?.code === 'ETIMEDOUT' || r.signal) problem = 'reading the Jev key from the Keychain timed out: macOS asked for Keychain access and nobody answered. Click "Allow" for "security" (/usr/bin/security) when the prompt shows, then run again.';
    else if (r.status !== 0) problem = `reading the Jev key from the Keychain failed (security exit ${r.status}: ${String(r.stderr || '').trim().slice(0, 200)}). If macOS asked for access, click "Allow" for "security" (/usr/bin/security).`;
    else if (fs.statSync(file).size === 0) problem = 'the Keychain returned an empty Jev key';
  } catch (e) {
    problem = `reading the Jev key failed: ${e.message}`;
  }
  if (problem) {
    dropKeyFile(file);
    return (batchKey = { problem });
  }
  return (batchKey = { file });
}

/**
 * Remove the run folder's own Jev Keychain entry (written by tammad on decisions-key), so no copy
 * of the key stays in the Keychain after the run. Never touches the owner's entry (~/.tamma).
 * Returns what happened; never throws.
 */
export function removeRunJevKey(home) {
  let account;
  try {
    account = jevKeychainAccount(home);
  } catch (e) {
    return { removed: false, problem: `run folder not found: ${e.message}` };
  }
  if (account === jevKeychainAccount(OWNER_HOME)) return { removed: false, problem: "refused: that is the owner's entry" };
  const r = spawnSync('/usr/bin/security', ['delete-generic-password', '-s', JEV_KEYCHAIN_SERVICE, '-a', account], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'ignore', 'pipe'] });
  if (r.status === 0) return { removed: true, problem: null };
  if (r.status === 44) return { removed: false, problem: null, note: 'no entry for this run folder' };
  return { removed: false, problem: `security delete exit ${r.status ?? r.signal}: ${String(r.stderr || '').trim().slice(0, 200)}` };
}

/** Give one run's folder the owner's Jev key (from the batch's key file). */
export function copyOwnerJevKey({ cli, env, log }) {
  const k = readOwnerJevKeyOnce({ log });
  if (k.problem) return { ok: false, problem: k.problem };
  const step = unattended(cli, env, 'decisions-key', ['--key-file', k.file]);
  const problem = step.ok ? null : `${step.command.replace(k.file, '<batch key file>')}: exit ${step.exit} (${step.meaning}) ${step.output}`;
  step.command = step.command.replace(k.file, '<batch key file>');
  return { ok: !problem, problem, step, record: { jev_key: JEV_KEY_LABEL } };
}

const scrub = (text, secrets) => {
  let out = String(text || '');
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join('<secret>');
  return out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<jwt>').trim().slice(0, 600);
};

// Exit codes documented in `tamma unattended --help` (v0.1.22).
const EXIT_MEANING = { 0: 'success', 2: 'usage error', 4: 'bad token or key / entitlement', 5: 'daemon unavailable', 9: 'refused (not unattended, default home, sealed, or agent)', 13: 'network error', 14: 'keychain unavailable' };

/**
 * Run one `tamma unattended <sub>` against the folder. `secret` goes on stdin only.
 * `env` is the complete environment (the daemon's clean one): nothing from the runner's shell,
 * so no stray secret variables reach the command. --no-bootstrap: talk only to the daemon the
 * runner started; never start a second one.
 */
export function unattended(cli, env, sub, flags = [], secret = null) {
  const words = sub.split(' ');
  const r = spawnSync(cli, ['unattended', ...words, ...(sub === 'init' ? [] : ['--no-bootstrap', '--json']), ...flags], { env: scrubBenchSecrets(env), input: secret ?? '', encoding: 'utf8', timeout: 60000 });
  const secrets = [secret].filter(Boolean);
  let json = null;
  try {
    json = JSON.parse(String(r.stdout || '').trim().split('\n').at(-1));
  } catch {
    // human output, or nothing
  }
  return {
    command: `tamma unattended ${[sub, ...flags].join(' ')}`,
    ok: r.status === 0,
    exit: r.status,
    meaning: EXIT_MEANING[r.status] ?? (r.error ? `could not run: ${r.error.message}` : 'unknown'),
    output: scrub(`${r.stdout || ''}${r.stderr || ''}`, secrets),
    // Parsed output only for commands that were given no secret (none of them prints one).
    ...(json && !secret ? { json } : {}),
  };
}

/** `tamma --version`, e.g. "tamma 0.1.22" -> "0.1.22". */
export function cliVersion(cli) {
  if (!cli) return null;
  const r = execRun(cli, ['--version'], { timeoutMs: 20000 });
  const m = /(\d+\.\d+\.\d+)/.exec(String(r.stdout || ''));
  return m ? m[1] : null;
}

/** Extra arguments for the daemon, per setup. None since v0.1.21. */
export function daemonArgs() {
  return [];
}

/**
 * Before the daemon starts: create the new, empty data folder and mark it unattended.
 * Every setup, since v0.1.22 (the kit no longer has a Desktop session for anything).
 * `env` is the clean environment the daemon will get (TAMMA_HOME = home).
 */
export function initUnattended({ cli, home, env, seatKind = null }) {
  if (!cli) return { ok: false, problem: 'no `tamma` command-line tool next to the app build (run: sh runner/get-app.sh <tag>)' };
  // A test seat's folder was set up with `unattended init` when it was enrolled, and
  // prepareTestSeat() has just made it fresh from its pristine copy: no agent has run in it.
  if (seatKind) {
    const ready = home === seatHome(seatKind) && fs.existsSync(path.join(home, 'unattended.json'));
    return ready ? { ok: true, steps: [], problem: null } : { ok: false, problem: `the ${seatKind} test seat's folder ${home} was not set up with \`tamma unattended init\`` };
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(home).length > 0) return { ok: false, problem: `data folder ${home} is not empty` };
  const step = unattended(cli, env, 'init');
  return { ok: step.ok, steps: [step], problem: step.ok ? null : `${step.command} failed: exit ${step.exit} (${step.meaning}) ${step.output}` };
}

/**
 * After the daemon is up and BEFORE anything can start an agent (the first agent seals the
 * folder): the automation level and tutorial (every setup), the seat sign-in and Tamma AI
 * (Tamma AI setups), the Jev key and consent (Jev setups). The ranking is saved later, by
 * configure(), once the accounts are in.
 *
 * In a dry run a step that needs a real secret (seat token, Jev key) is skipped when the
 * secret is not set, and recorded as skipped: dry runs never use real secrets.
 */
export function unattendedSetup({ cli, env, setup, level, dry = false, workDir = null, log = console.log }) {
  const steps = [];
  const problems = [];
  const skipped = [];
  const go = (sub, flags = [], secret = null) => {
    const st = unattended(cli, env, sub, flags, secret);
    steps.push(st);
    if (!st.ok) problems.push(`${st.command}: exit ${st.exit} (${st.meaning}) ${st.output}`);
    return st;
  };
  go('automation-level', [String(level)]);
  go('tutorial', ['--complete', '--level', String(level)]);
  if (setup.tamma_ai !== 'off') {
    // The seat is the benchmark's test seat, put in before the daemon started (prepareTestSeat). A
    // dry run never uses it: it checks the not-signed-in path instead.
    if (dry) skipped.push({ command: 'test seat', why: 'dry run: no real sign-in is used' });
    go('brain-configure', ['--tamma-ai', 'on']);
    // Consent before the engine choice: the device registers with Tamma AI once both are set.
    go('workflow-consent');
    if (setup.tamma_ai === 'lite' || setup.tamma_ai === 'full') {
      // Desktop #274 (v0.1.26+): the engine choice. A free seat always uses Lite, so a full setup
      // on a free seat is refused here (it would run on Lite) rather than recorded as full.
      const e = go('engine', [setup.tamma_ai]);
      const now = e.json?.engine;
      if (e.ok && now && now !== setup.tamma_ai) problems.push(`tamma unattended engine ${setup.tamma_ai}: the app says new runs use ${now} (seat tier ${e.json?.seat_tier ?? '?'}), but this setup needs ${setup.tamma_ai}`);
    }
  }
  let jevKey = null;
  if (setup.jev) {
    if (dry) skipped.push({ command: 'tamma unattended decisions-key', why: "dry run: the owner's Jev key is not used (nothing is sent to Jev)" });
    else {
      const k = copyOwnerJevKey({ cli, env, log });
      if (k.step) steps.push(k.step);
      if (!k.ok) problems.push(k.problem);
      else jevKey = k.record.jev_key;
    }
    go('decisions-consent');
  }
  return { steps, problems, skipped, jev_key: jevKey };
}

// ---- Jev run settings (#212) ----------------------------------------------------------------------

const DRY_THRESHOLDS = path.join(KIT_DIR, 'runner', 'dryrun', 'jev-thresholds.dry.json');

/**
 * The eval harness's frozen thresholds (`tamma-jev-thresholds/1`, #213). Real runs read
 * config/jev-thresholds.json (or JEV_THRESHOLDS_FILE); dry runs read the stand-in file of the
 * same shape. Its `runs.<context mode>` is exactly the `orc.chat` `jev` parameter.
 */
export function loadThresholds({ dry = false } = {}) {
  const file = dry ? DRY_THRESHOLDS : process.env.JEV_THRESHOLDS_FILE || path.join(KIT_DIR, 'config', 'jev-thresholds.json');
  if (!fs.existsSync(file)) return { ok: false, file, problem: `no fitted Jev thresholds at ${file}: run the eval harness live (tamma-jev-eval run --live --thresholds-out ${file})` };
  let t;
  try {
    t = readJson(file);
  } catch (e) {
    return { ok: false, file, problem: `${file} is not JSON: ${e.message}` };
  }
  if (t.format !== 'tamma-jev-thresholds/1') return { ok: false, file, problem: `${file} has format ${t.format}; the kit reads tamma-jev-thresholds/1 (#213)` };
  if (!dry && (t.model === 'stand-in' || t.case_set?.sha256 === 'stand-in')) return { ok: false, file, problem: `${file} is the dry-run stand-in, not a live harness run` };
  for (const mode of ['full', 'abstract']) {
    const run = t.runs?.[mode];
    if (!run || run.context_mode !== mode || typeof run.thresholds !== 'object') return { ok: false, file, problem: `${file} has no runs.${mode} (run the harness with both modes)` };
    const bad = validateThresholds(run.thresholds);
    if (bad) return { ok: false, file, problem: `${file} runs.${mode}: ${bad}` };
  }
  return { ok: true, file, data: t, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12) };
}

// tamma-decide run.rs BENCHMARK_POINTS. P1 (chat intent) and P2 (clarity check) were added by
// tamma-desktop #239, after v0.1.22: the v0.1.22 daemon refuses a run whose thresholds name them
// ("unknown point"), so a file with P1/P2 needs a release that has #239.
const BENCHMARK_POINTS = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'jev'];

/** The daemon's own rules for a run's thresholds (tamma-decide RunJev::validate). Unknown points fail. */
export function validateThresholds(thresholds) {
  for (const [point, actions] of Object.entries(thresholds || {})) {
    if (!BENCHMARK_POINTS.includes(point)) return `unknown point ${point}`;
    for (const [action, p] of Object.entries(actions || {})) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(action)) return `bad action name ${point}.${action}`;
      if (typeof p !== 'number' || p < 0 || p > 1 || (action === 'noul_certainty' && p <= 0.5)) return `bad threshold ${point}.${action}=${p}`;
    }
  }
  return null;
}

// Which Jev points each Tamma Desktop version's daemon accepts in a run's thresholds (tamma-decide
// run.rs BENCHMARK_POINTS). A version takes the row of the newest `since` at or below it. Older
// than the first row: no Jev run settings at all. Add a row when a release adds points.
export const JEV_POINTS_BY_VERSION = [
  { since: '0.1.22', points: ['P3', 'P4', 'P5', 'P6', 'P7', 'jev'], from: 'tamma-desktop #212' },
  { since: '0.1.23', points: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'jev'], from: 'tamma-desktop #239' },
  { since: '0.1.24', points: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'jev'], from: 'unchanged: crates/tamma-decide/src/run.rs BENCHMARK_POINTS at v0.1.24' },
  { since: '0.1.26', points: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'jev'], from: 'unchanged: crates/tamma-decide/src/run.rs BENCHMARK_POINTS at v0.1.26' },
];

const versionParts = (v) => String(v).replace(/^v/, '').split('.').map((x) => Number.parseInt(x, 10) || 0);
const versionCmp = (a, b) => {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};

/**
 * Does this app version accept every point in the thresholds file (all context modes)? Returns
 * null when it does, else a message naming the points and the first version that has them.
 */
export function jevPointsProblem(thresholdsData, appVersion) {
  const used = [...new Set(Object.values(thresholdsData?.runs || {}).flatMap((r) => Object.keys(r?.thresholds || {})))];
  const row = [...JEV_POINTS_BY_VERSION].reverse().find((r) => versionCmp(appVersion, r.since) >= 0);
  const missing = used.filter((p) => !row?.points.includes(p));
  if (!missing.length) return null;
  const needs = (p) => JEV_POINTS_BY_VERSION.find((r) => r.points.includes(p))?.since;
  const min = missing.map(needs).filter(Boolean).sort(versionCmp).pop();
  return `the Jev thresholds file names point${missing.length > 1 ? 's' : ''} ${missing.join(', ')}, which Tamma Desktop ${appVersion} does not accept${min ? `; needs ${min} or later (sh runner/get-app.sh v${min})` : ' (unknown to the kit: add it to JEV_POINTS_BY_VERSION in runner/lib/setups.mjs)'}`;
}

/** The `jev` parameter of the run's first `orc.chat`, or null for a Jev-off setup. */
export function jevRunParam(setup, { dry = false } = {}) {
  if (!setup.jev) return null;
  const t = loadThresholds({ dry });
  if (!t.ok) return { error: t.problem };
  const run = t.data.runs[setup.jev_context];
  return {
    param: { context_mode: run.context_mode, thresholds: run.thresholds },
    source: { file: path.relative(KIT_DIR, t.file), sha256: t.sha256, model: t.data.model ?? null, frozen_on: t.data.frozen_on ?? null, target_precision: t.data.target_precision ?? null, stand_in: dry },
  };
}

/** What the results record about Jev's settings for this run (before the run's read-back). */
export function jevContextRecord(setup, jev = null) {
  if (!setup.jev) return { wanted: null, applied: null };
  return {
    wanted: setup.jev_context,
    applied: jev?.param ? 'run_param' : 'not_applied',
    how: 'orc.chat jev {context_mode, thresholds}: every Jev point in act mode with the run\'s thresholds (#212, benchmark folders only)',
    thresholds: jev?.param?.thresholds ?? null,
    thresholds_source: jev?.source ?? null,
    ...(jev?.error ? { problem: jev.error } : {}),
    jev_decide: 'off: project.jev_reasoning can only be set by Tamma Desktop in v0.1.22',
  };
}

/** Per-run Jev record from `decision.jev_calls` (also `tamma ai run jev-calls RUN_ID`). */
/** Mean Jev cost per answered call in the 2026-12-03 live fit ($0.010560228 / 492 calls). */
export const JEV_COST_PER_CALL_FALLBACK = 0.010560228 / 492;
const REJECTED = /confidence_mismatch|choice_not_argmax|invalid_response|unmapped_answer|model_mismatch|returned an error/;
/**
 * Jev calls that reached the API but were rejected by the client's answer checks and carry no cost:
 * an estimate of what Jev billed for them. `calls`: [{cost_usd, error?|fallback_reason?}].
 */
export function estimateRejectedJevCost(calls) {
  const billed = calls.filter((c) => typeof c.cost_usd === 'number' && c.cost_usd > 0);
  const per = billed.length ? billed.reduce((a, c) => a + c.cost_usd, 0) / billed.length : JEV_COST_PER_CALL_FALLBACK;
  const rejected = calls.filter((c) => !(c.cost_usd > 0) && REJECTED.test(String(c.error ?? c.fallback_reason ?? '')));
  return { rejected_unbilled_calls: rejected.length, per_call_usd: per, estimated_usd: rejected.length * per, estimated: rejected.length > 0 };
}

export function jevCallsRecord(raw, wanted) {
  const calls = (raw?.calls || []).map((c) => ({
    point: c.point ?? null,
    mode: c.mode ?? null,
    context_mode: c.context_mode ?? null,
    answer: c.answer ?? null,
    chosen_action: c.chosen_action ?? null,
    fallback_reason: c.fallback_reason ?? null,
    changed_outcome: c.changed_outcome === true,
    model: c.model ?? null,
    input_tokens: c.input_tokens ?? 0,
    output_tokens: c.output_tokens ?? 0,
    cost_usd: c.cost_usd ?? null,
    latency_ms: c.latency_ms ?? null,
  }));
  const s = raw?.settings ?? null;
  const settingsMatch = Boolean(wanted) && s !== null && s.context_mode === wanted.context_mode && JSON.stringify(sortKeys(s.thresholds)) === JSON.stringify(sortKeys(wanted.thresholds));
  return {
    run_id: raw?.run_id ?? null,
    settings_recorded_by_app: s ? { context_mode: s.context_mode, thresholds: s.thresholds } : null,
    settings_match: wanted ? settingsMatch : null,
    calls,
    totals: raw?.totals ?? { calls: 0, changed: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 },
    // Rejected calls recorded at $0 (estimated; see estimateRejectedJevCost), and the real-money total.
    rejected_cost: estimateRejectedJevCost(calls),
    real_money_usd: (Number(raw?.totals?.cost_usd) || 0) + estimateRejectedJevCost(calls).estimated_usd,
    by_point: Object.values(
      calls.reduce((acc, c) => {
        const k = c.point ?? '?';
        acc[k] ??= { point: k, calls: 0, changed: 0, fallbacks: 0, cost_usd: 0 };
        acc[k].calls++;
        if (c.changed_outcome) acc[k].changed++;
        if (c.fallback_reason) acc[k].fallbacks++;
        acc[k].cost_usd += c.cost_usd ?? 0;
        return acc;
      }, {}),
    ),
  };
}

const sortKeys = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);

/**
 * Read back what the app says its Tamma AI mode is, after the unattended setup.
 * @returns a record for the results file
 */
export async function applySetup(client, setup, prepared = null, { dry = false } = {}) {
  const record = {
    tamma_ai: setup.tamma_ai,
    jev: setup.jev,
    unattended: prepared,
    verified: false,
    problems: [...(prepared?.problems || [])],
  };
  const status = await client.tryCall('brain.status', {});
  if (status.ok) {
    const s = status.result;
    record.app_reports = {
      tamma_ai_enabled: s.tamma_ai_enabled ?? s.enabled ?? null,
      mode: s.mode ?? null,
      signed_in: s.signed_in ?? (s.session ? true : null),
      seat_tier: s.seat_tier ?? s.tier ?? null,
      workflow_consent: s.workflow_consent ?? s.consent ?? null,
      device_registered: s.device_registered ?? null,
      active_runs: s.active_runs ?? null,
      // Desktop #274: the engine new runs use, the stored choice, and the full-Brain registration.
      engine: s.engine ?? null,
      engine_choice: s.engine_choice ?? null,
      engine_choosable: s.engine_choosable ?? null,
      full_registered: s.full_registered ?? null,
    };
    const on = record.app_reports.tamma_ai_enabled === true || record.app_reports.mode === 'tamma_ai';
    record.verified = setup.tamma_ai === 'off' ? !on : on;
    if (!record.verified) record.problems.push(`the app reports Tamma AI ${on ? 'on' : 'off'}, but setup ${setup.id} needs it ${setup.tamma_ai === 'off' ? 'off' : 'on'}`);
    if (on && (setup.tamma_ai === 'lite' || setup.tamma_ai === 'full') && record.app_reports.engine && record.app_reports.engine !== setup.tamma_ai) {
      record.verified = false;
      record.problems.push(`the app says new Tamma AI runs use ${record.app_reports.engine}, but setup ${setup.id} needs ${setup.tamma_ai}`);
    }
  } else {
    record.problems.push(`could not read the app's Tamma AI status: ${status.error}`);
  }
  if (setup.jev) {
    const d = await client.tryCall('decision.settings.get', {});
    record.jev_settings = d.ok ? { consented: d.result.consented ?? d.result.consent ?? null, consent_version: d.result.consent_version ?? null, key_saved: d.result.key?.saved ?? d.result.key_saved ?? null, context_mode: d.result.context_mode ?? null } : { error: d.error };
  }
  return record;
}
