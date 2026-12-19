// One-turn login probe for the CLIs a run depends on outside the app: the person agent and the
// judges. A login that cannot answer (signed out, payment past due, out of quota) stops the run
// before the app starts, as a setup problem with the CLI's own error, instead of a run that ends
// `not_started` or unjudged after the app has run.
import os from 'node:os';
import { cleanEnv, expandHome } from './app.mjs';
import { mask, run } from './util.mjs';

const PROMPT = 'Reply with the single word OK.';
const OK_RE = /\bok\b/i;
const CACHE_MS = 15 * 60 * 1000;
const cache = new Map();

/** The command for one probe turn. `who` is a person config ({cli, model, env, extra_args}) or a judge. */
export function probeCommand(who) {
  const cli = who.cli || 'claude';
  const bin = who.bin || cli;
  const base = String(bin).split('/').pop();
  if (base === 'codex') return { cmd: bin, args: ['exec', '--json', '-m', who.model, '--skip-git-repo-check', '-'], input: PROMPT, kind: 'codex' };
  if (base === 'agy') return { cmd: bin, args: ['--print', PROMPT, '--model', who.model, '--output-format', 'json'], input: undefined, kind: 'agy' };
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

/** Read one probe's output: { ok, error }. Pure, for tests. */
export function readProbe(kind, r) {
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  const clip = (s) => mask(String(s || '').replace(/\s+/g, ' ').trim()).slice(0, 400);
  if (r.error && /ETIMEDOUT|timed out/i.test(r.error)) return { ok: false, error: 'no answer within the probe time limit' };
  if (r.error) return { ok: false, error: clip(r.error) };
  const docs = jsonDocs(r.stdout);
  if (kind === 'codex') {
    const bad = docs.find((d) => d.type === 'error' || d.type === 'turn.failed');
    if (bad) return { ok: false, error: clip(bad.message ?? bad.error?.message ?? JSON.stringify(bad)) };
    const said = docs.some((d) => d.type === 'item.completed' && OK_RE.test(String(d.item?.text ?? '')));
    if (r.status === 0 && said) return { ok: true, error: null };
    return { ok: false, error: clip(r.stderr || r.stdout || `exit ${r.status}`) };
  }
  const doc = docs.find((d) => d && typeof d === 'object' && ('result' in d || 'is_error' in d || 'error' in d)) ?? null;
  if (doc?.is_error || doc?.error) return { ok: false, error: clip(doc.result ?? doc.error?.message ?? doc.error ?? text) };
  if (r.status !== 0) return { ok: false, error: clip(doc?.result ?? (r.stderr || r.stdout) ?? `exit ${r.status}`) };
  const reply = String(doc?.result ?? doc?.response ?? doc?.text ?? r.stdout ?? '');
  if (OK_RE.test(reply)) return { ok: true, error: null };
  return { ok: false, error: clip(`unexpected reply: ${reply || text}`) };
}

/**
 * Probe one CLI login. `who` is { name?, cli, bin?, model, env? }. The probe runs in its own clean
 * environment (the same one the person agent and judges get) and in `cwd` (a scratch folder).
 */
export function probeLogin(who, { cwd = os.tmpdir(), timeoutMs = 120_000, runner = run, useCache = true } = {}) {
  const env = cleanEnv(os.tmpdir(), Object.fromEntries(Object.entries(who.env || {}).map(([k, v]) => [k, expandHome(v)])));
  delete env.TAMMA_HOME;
  const spec = probeCommand(who);
  const key = JSON.stringify([spec.cmd, who.model, who.env || {}]);
  const hit = useCache ? cache.get(key) : null;
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.result, cached: true };
  const started = Date.now();
  const r = runner(spec.cmd, spec.args, { cwd, env, exactEnv: true, input: spec.input, timeoutMs });
  const result = { ...readProbe(spec.kind, r), cli: spec.cmd, model: who.model, ms: Date.now() - started };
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
    const p = probeLogin(who, opts);
    const account = who.env?.CLAUDE_CONFIG_DIR ? mask(String(who.env.CLAUDE_CONFIG_DIR)) : '(tool default)';
    probes.push({ role, cli: p.cli, model: who.model, account, ok: p.ok, error: p.error, ms: p.ms, cached: Boolean(p.cached) });
    if (!p.ok) problems.push(`login probe: the ${role} (${p.cli} / ${who.model}, account ${account}) cannot run: ${p.error}`);
  };
  one('person agent', person);
  for (const j of judges) one(`judge "${j.name}"`, j);
  return { ok: problems.length === 0, problems, probes };
}
