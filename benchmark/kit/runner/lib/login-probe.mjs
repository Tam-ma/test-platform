// One-turn login probe for the CLIs a run depends on: the person agent, the judges, and the account
// the app's orchestrator runs on (probed through the same CLI the app drives). A login that cannot
// answer (signed out, payment past due, out of quota) stops the run before the app starts, as a
// setup problem with the CLI's own error and, when the CLI says, when the limit resets, instead of a
// run that ends `not_started` or unjudged after the app has run.
import os from 'node:os';
import { cleanEnv, expandHome } from './app.mjs';
import { mask, run } from './util.mjs';

const PROMPT = 'Reply with the single word OK.';
const CACHE_MS = 15 * 60 * 1000;
const cache = new Map();

/** The command for one probe turn. `who` is a person config ({cli, model, env, extra_args}) or a judge. */
export function probeCommand(who) {
  const cli = who.cli || 'claude';
  const bin = who.bin || cli;
  // The kind comes from the named CLI; `bin` may be any path to it.
  const base = String(who.cli || bin).split('/').pop();
  if (base === 'codex') return { cmd: bin, args: ['exec', '--json', '-m', who.model, '--skip-git-repo-check', '-'], input: PROMPT, kind: 'codex' };
  if (base === 'agy') return { cmd: bin, args: ['--print', PROMPT, '--model', who.model, '--output-format', 'json'], input: undefined, kind: 'agy' };
  // --standalone: a private server, never the background `opencode serve --service` (as the app's shim does).
  if (base === 'opencode') return { cmd: bin, args: ['run', '--standalone', '-m', who.model, '--format', 'json', '--archived', PROMPT], input: '', kind: 'opencode' };
  if (base === 'kimi') return { cmd: bin, args: ['-p', PROMPT, '--output-format', 'stream-json', ...(who.model ? ['-m', who.model] : [])], input: '', kind: 'kimi' };
  return {
    cmd: bin,
    args: ['-p', '--model', who.model, '--output-format', 'json', '--max-turns', '1', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--settings', JSON.stringify({ disableAllHooks: true })],
    input: PROMPT,
    kind: 'claude',
  };
}

const jsonDocs = (text) => {
  const docs = [];
  const whole = String(text || '').trim();
  try { docs.push(JSON.parse(whole)); return docs; } catch { /* JSON lines */ }
  for (const line of whole.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try { docs.push(JSON.parse(l)); } catch { /* not JSON */ }
  }
  return docs;
};

const DUR = { d: 86_400_000, h: 3_600_000, m: 60_000 };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** How far `zone`'s wall clock is ahead of UTC at instant `ms`, in ms. Throws RangeError for an unknown zone. */
const zoneOffset = (ms, zone) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]),
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ms / 1000) * 1000;
};

/**
 * The next instant after `now` at which the wall clock in `zone` reads hour:minute, as an ISO (UTC) time,
 * or null for an unknown zone. A time repeated when the clocks go back is its first occurrence; a time the
 * clocks skip when they go forward moves forward by the gap (2:30am on that day is 3:30am).
 */
function nextWallClock(hour, minute, zone, now) {
  let offset;
  try { offset = zoneOffset(now, zone); } catch { return null; }
  const today = new Date(now + offset); // the zone's calendar date, read with the UTC getters
  for (let add = 0; add <= 2; add += 1) {
    const local = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + add, hour, minute);
    // The zone's offsets either side of that day; on a DST day they differ, on any other day they are the same.
    const candidates = [...new Set([local - 14 * 3_600_000, local + 14 * 3_600_000].map((t) => local - zoneOffset(t, zone)))].sort((a, b) => a - b);
    const exact = candidates.find((utc) => utc + zoneOffset(utc, zone) === local);
    const utc = exact ?? candidates.at(-1);
    if (utc > now) return new Date(utc).toISOString();
  }
  return null;
}

/**
 * When a refused account gets its limit back, from what the CLI said: "resets in 1d 21h",
 * "Resets in ~20h49m", "resets 12am (America/New_York)" (the next time that wall clock comes round in that zone),
 * "try again at Dec 21st, 2026 6:23 PM", or a retry-after in ms. An ISO time, or null when the CLI did not say.
 */
export function resetFrom(text, { retryAfterMs = null, now = Date.now() } = {}) {
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return new Date(now + retryAfterMs).toISOString();
  const m = /resets?\s+in\s+~?\s*((?:\d+\s*[dhm]\s*)+)/i.exec(String(text || ''));
  if (m) {
    let ms = 0;
    for (const [, n, u] of m[1].matchAll(/(\d+)\s*([dhm])/gi)) ms += Number(n) * DUR[u.toLowerCase()];
    if (ms > 0) return new Date(now + ms).toISOString();
  }
  const at = /resets?\s+(?:at|on)\s+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z?)/i.exec(String(text || ''));
  if (at && Number.isFinite(Date.parse(at[1]))) return new Date(Date.parse(at[1])).toISOString();
  // Claude: "resets 12am (America/New_York)", "resets 3:30pm (Europe/London)": a wall-clock time in a named zone.
  const wall = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([A-Za-z][\w+-]*(?:\/[\w+-]+)*)\)/i.exec(String(text || ''));
  if (wall) {
    const [, hh, mm = '0', ampm, zone] = wall;
    const hour = (Number(hh) % 12) + (/pm/i.test(ampm) ? 12 : 0);
    const iso = nextWallClock(hour, Number(mm), zone, now);
    if (iso) return iso;
  }
  // Codex: "try again at Dec 21st, 2026 6:23 PM" (local time, no zone).
  const tryAt = /try again (?:at|on)\s+([A-Z][a-z]{2,8})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*([AP]M)?/i.exec(String(text || ''));
  if (tryAt) {
    const [, mon, day, year, hh, mm, ampm] = tryAt;
    const month = MONTHS.indexOf(mon.slice(0, 3).toLowerCase());
    let hour = Number(hh) % (ampm ? 12 : 24);
    if (/pm/i.test(ampm || '')) hour += 12;
    const d = new Date(Number(year), month, Number(day), hour, Number(mm));
    if (month >= 0 && Number.isFinite(d.getTime())) return d.toISOString();
  }
  return null;
}

/** Read one probe's output: { ok, error, resets_at? }. Pure, for tests. */
export function readProbe(kind, r, { now = Date.now() } = {}) {
  const res = readProbeInner(kind, r);
  if (res.ok !== false) return { ok: res.ok, error: res.error };
  const resets = resetFrom(`${res.error} ${res.rawError ?? ''}`, { retryAfterMs: res.retryAfterMs, now });
  return { ok: false, error: res.error, ...(resets ? { resets_at: resets } : {}) };
}

function readProbeInner(kind, r) {
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  // Links in provider errors can carry account or workspace ids: never kept.
  const clip = (s) => mask(String(s || '').replace(/https?:\/\/\S+/g, '<link>').replace(/\s+/g, ' ').trim()).slice(0, 400);
  // Only the error's type, message and status: never a whole object (headers, cookies, ids).
  const errText = (e) => (e == null ? '' : typeof e === 'string' ? e : [e.type ?? e.name, e.message ?? e.data?.message, e.status ?? e.statusCode].filter((x) => x != null && x !== '').join(': ') || 'error');
  if (r.error && /ENOENT/.test(r.error)) return { ok: null, error: 'the CLI is not installed or not on PATH (not probed)' };
  if (r.error && /ETIMEDOUT|timed out/i.test(r.error)) return { ok: false, error: 'no answer within the probe time limit' };
  if (r.error) return { ok: false, error: clip(r.error) };
  const docs = jsonDocs(r.stdout);
  const answered = (t) => String(t ?? '').trim().length > 0;
  if (kind === 'codex') {
    // Codex prints passing notices (reconnecting) as "error" events: only a failed turn or a non-zero exit is a refusal.
    const failed = docs.find((d) => d.type === 'turn.failed');
    const said = docs.some((d) => d.type === 'item.completed' && answered(d.item?.text));
    if (r.status === 0 && said && !failed) return { ok: true, error: null };
    const bad = failed ?? docs.findLast((d) => d.type === 'error');
    return { ok: false, error: clip(bad ? errText(bad.error ?? bad) : r.stderr || r.stdout || `exit ${r.status}`) };
  }
  if (kind === 'opencode') {
    // JSON events; a refusal is {"type":"error","error":{"type":"provider.go-limit","message":...,"retryAfterMs":...}}.
    const bad = docs.find((d) => d.type === 'error');
    if (bad) {
      const e = bad.error ?? {};
      return { ok: false, error: clip(errText(e)), rawError: clip(typeof e.response?.body === 'string' ? (/resets?\s+(in|at)[^)",]*/i.exec(e.response.body)?.[0] ?? '') : ''), retryAfterMs: Number(e.retryAfterMs) || null };
    }
    const said = docs.some((d) => d.type === 'text' && answered(d.part?.text ?? d.text));
    if (r.status === 0 && said) return { ok: true, error: null };
    return { ok: false, error: clip(r.stderr || `no reply (exit ${r.status})`) };
  }
  if (kind === 'kimi') {
    const bad = docs.find((d) => d.type === 'error' || d.error);
    if (bad) return { ok: false, error: clip(errText(bad.error ?? bad)) };
    if (r.status === 0 && answered(r.stdout)) return { ok: true, error: null };
    return { ok: false, error: clip(r.stderr || r.stdout || `exit ${r.status}`) };
  }
  const doc = docs.find((d) => d && typeof d === 'object' && ('result' in d || 'response' in d || 'is_error' in d || 'error' in d)) ?? null;
  if (doc?.is_error || doc?.error || (doc?.status && doc.status !== 'SUCCESS')) return { ok: false, error: clip(typeof doc.result === 'string' && doc.result ? doc.result : typeof doc.response === 'string' && doc.response ? doc.response : errText(doc.error ?? doc.status)) };
  if (r.status !== 0) return { ok: false, error: clip((typeof doc?.result === 'string' && doc.result) || r.stderr || r.stdout || `exit ${r.status}`) };
  const reply = doc ? (doc.result ?? doc.response ?? doc.text) : r.stdout;
  if (answered(typeof reply === 'string' ? reply : '')) return { ok: true, error: null };
  return { ok: false, error: clip(`no reply: ${text}`) };
}

/**
 * Probe one CLI login. `who` is { name?, cli, bin?, model, env? }. The probe runs in its own clean
 * environment (the same one the person agent and judges get) and in `cwd` (a scratch folder).
 */
export function probeLogin(who, { cwd = os.tmpdir(), timeoutMs = 120_000, runner = run, useCache = true, wrap = null } = {}) {
  const env = cleanEnv(os.tmpdir(), Object.fromEntries(Object.entries(who.env || {}).map(([k, v]) => [k, expandHome(v)])));
  delete env.TAMMA_HOME;
  const spec = probeCommand(who);
  const key = JSON.stringify([spec.cmd, who.model, who.env || {}, Boolean(wrap)]);
  const hit = useCache ? cache.get(key) : null;
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.result, cached: true };
  const started = Date.now();
  // wrap: the same write sandbox the CLI runs under in the run, so the probe also checks the profile.
  const [cmd, argv] = wrap ? wrap(spec.cmd, spec.args) : [spec.cmd, spec.args];
  const r = runner(cmd, argv, { cwd, env, exactEnv: true, input: spec.input, timeoutMs });
  const result = { ...readProbe(spec.kind, r), cli: String(spec.cmd).split('/').pop(), model: who.model, ms: Date.now() - started };
  if (result.ok && useCache) cache.set(key, { at: Date.now(), result });
  return result;
}

/**
 * Probe the person agent and each judge. Returns { ok, problems: [string], probes: [...] }.
 * `problems` read like the kit's other setup problems.
 */
export function probeLogins({ person, judges = [] }, opts = {}) {
  const probes = [];
  const problems = [];
  const one = (role, who) => {
    if (!who?.model) return;
    const p = probeLogin(who, { ...opts, wrap: who.wrap ?? null });
    const account = who.env?.CLAUDE_CONFIG_DIR ? mask(String(who.env.CLAUDE_CONFIG_DIR)) : '(tool default)';
    probes.push({ role, cli: p.cli, model: who.model, account, ok: p.ok, error: p.error, ms: p.ms, cached: Boolean(p.cached) });
    probes.at(-1).resets_at = p.resets_at ?? null;
    if (p.ok === false) problems.push(`login probe: the ${role} (${p.cli} / ${who.model}, account ${account}) cannot run: ${p.error}${p.resets_at ? ` (resets ${p.resets_at})` : ''}`);
  };
  one('person agent', person);
  for (const j of judges) one(`judge "${j.name}"`, j);
  return { ok: problems.length === 0, problems, probes };
}

/** The CLI the app drives for a ranking account's driver, or null when there is no probe for it. */
const DRIVER_CLI = { claudeAgent: 'claude', codex: 'codex', antigravity: 'agy', opencode: 'opencode', 'acpRegistry:kimi-code': 'kimi' };
const HOME_ENV = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };

/**
 * Probe the account the app's orchestrator runs on (config/ranking.json account + the chosen model)
 * with one cheap call through the same CLI. `home` is the account's own sign-in folder (a custom
 * account_home), or null for the system login. Returns { ok, problem, probe }.
 */
export function probeAccount({ account, driver, model, home = null, binary = null }, opts = {}) {
  const cli = DRIVER_CLI[driver];
  if (!cli) return { ok: true, problem: null, probe: { role: 'orchestrator account', account, driver, model, ok: null, error: `no probe for driver "${driver}"` } };
  // opts.env: extra variables for the probe (the run's temp and cache folders when it is sandboxed).
  const env = { ...(opts.env || {}), ...(home && HOME_ENV[cli] ? { [HOME_ENV[cli]]: home } : {}) };
  const p = probeLogin({ cli, ...(binary ? { bin: binary } : {}), model, env }, opts);
  const probe = { role: 'orchestrator account', account, driver, cli, model, ok: p.ok, error: p.error, resets_at: p.resets_at ?? null, ms: p.ms, cached: Boolean(p.cached) };
  const problem = p.ok !== false ? null : `account probe: the app's orchestrator account "${account}" (${driver} / ${model}) cannot run: ${p.error}${p.resets_at ? ` (resets ${p.resets_at})` : ''}`;
  return { ok: p.ok !== false, problem, probe };
}
