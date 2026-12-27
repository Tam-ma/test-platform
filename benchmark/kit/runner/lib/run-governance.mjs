// Run governance rules enforced in code:
//   1. Plain test versions (v1, v2, ...): tied to (starter_sha256, request_sha256, answers_version,
//      person_model). Refuses to run when any of those changed without bumping the version + reason.
//      Hidden checks and judge rubrics are versioned separately and never bump the test version.
//   2. Max 3 valid runs per (test version, model, effort, settings) for models alone (setup 0).
//      Extra runs past 3 are marked extra (never deleted); crashed/invalid runs do not count.
//   3. Two run kinds: "development" vs "official". For Tamma (setup != 0), "official" is locked
//      until explicitly released. Development runs are never imported into test-platform and are
//      archived to a fixed local development archive folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, nowIso, readJson, writeJson } from './util.mjs';

export const MAX_MODEL_ALONE_RUNS = 3;
export const DEV_RUN_LABEL = 'development, not a result';
export const DEFAULT_VERSIONS_FILE = path.join(KIT_DIR, 'config', 'task-versions.json');

export const sha12 = (text) => (text ? crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12) : null);
const normHash = (h) => (typeof h === 'string' && h.trim() ? h.trim().slice(0, 12) : null);
const normAns = (a) => (typeof a === 'string' && a.trim() ? a.trim() : 'v0');
const normPerson = (p) => (typeof p === 'string' && p.trim() ? p.trim() : null);

export function loadTaskVersions(file = DEFAULT_VERSIONS_FILE) {
  if (!fs.existsSync(file)) return { tasks: {} };
  return readJson(file);
}

/** Validate task-versions.json: sequential v1..vN, non-empty reason, no duplicate signatures. */
export function validateTaskVersions(doc) {
  const errors = [];
  for (const [taskId, list] of Object.entries(doc?.tasks || {})) {
    if (!Array.isArray(list) || !list.length) {
      errors.push(`${taskId}: version list must be a non-empty array`);
      continue;
    }
    const sigs = new Set();
    list.forEach((entry, i) => {
      const want = `v${i + 1}`;
      if (entry.version !== want) errors.push(`${taskId}: entry ${i} must be "${want}", got "${entry.version}"`);
      if (!entry.reason || typeof entry.reason !== 'string' || entry.reason.trim().length < 8) {
        errors.push(`${taskId} ${entry.version}: missing one-sentence reason`);
      }
      const sig = JSON.stringify([normHash(entry.starter_sha256), normHash(entry.request_sha256), normAns(entry.answers_version), normPerson(entry.person_model)]);
      if (sigs.has(sig)) errors.push(`${taskId} ${entry.version}: duplicate signature (nothing changed from an earlier version)`);
      sigs.add(sig);
    });
  }
  return errors;
}

/**
 * Find the plain version entry (e.g. { version: "v4", reason: "..." }) matching what the model gets.
 * Returns null if no recorded version matches.
 */
export function matchTaskVersion({ taskId, starterSha256 = null, requestSha256 = null, requestText = null, answersVersion = 'v0', personModel = null }, doc = loadTaskVersions()) {
  const list = doc?.tasks?.[taskId];
  if (!Array.isArray(list) || !list.length) return null;
  const req = normHash(requestSha256) || sha12(requestText);
  const starter = normHash(starterSha256);
  const ans = normAns(answersVersion);
  const person = normPerson(personModel);
  for (const entry of list) {
    const reqOk = !entry.request_sha256 || !req || normHash(entry.request_sha256) === req;
    const starterOk = !entry.starter_sha256 || !starter || normHash(entry.starter_sha256) === starter;
    const ansOk = normAns(entry.answers_version) === ans;
    const personOk = !entry.person_model || !person || normPerson(entry.person_model) === person;
    if (reqOk && starterOk && ansOk && personOk) return entry;
  }
  return null;
}

/**
 * Enforce that the current task inputs match a registered plain version in config/task-versions.json.
 * Throws a clear error refusing to start if anything changed without bumping the version + reason.
 */
export function assertTaskVersionCurrent({ taskId, starterSha256 = null, requestText = null, requestSha256 = null, answersVersion = 'v0', personModel = null, versionsFile = DEFAULT_VERSIONS_FILE }) {
  const doc = loadTaskVersions(versionsFile);
  const errs = validateTaskVersions(doc);
  if (errs.length) throw new Error(`config/task-versions.json is invalid: ${errs.join('; ')}`);
  const hit = matchTaskVersion({ taskId, starterSha256, requestText, requestSha256, answersVersion, personModel }, doc);
  if (!hit) {
    const req = normHash(requestSha256) || sha12(requestText) || '?';
    throw new Error(
      `Refused to start: ${taskId} inputs changed without a new version in config/task-versions.json ` +
      `(starter=${normHash(starterSha256) ?? 'none'}, request=${req}, answers=${normAns(answersVersion)}, person=${normPerson(personModel) ?? 'none'}). ` +
      `Add the next version (vN) with a one-sentence reason before running.`,
    );
  }
  return hit;
}

/** Resolve plain version label (e.g. "v4") for any saved run result. */
export function resolveTestVersion(result, doc = loadTaskVersions()) {
  if (typeof result?.test_version === 'string' && /^v\d+$/.test(result.test_version)) return result.test_version;
  const hit = matchTaskVersion({
    taskId: result?.task?.id,
    starterSha256: result?.task?.starter_sha256 ?? result?.starter_sha256 ?? null,
    requestText: result?.task?.request ?? null,
    answersVersion: result?.task?.answers_version ?? 'v0',
    personModel: result?.person_agent?.model ?? null,
  }, doc);
  return hit?.version ?? 'unversioned';
}

/** Separate checks version (hidden tests hash/label); never bumps the test version. */
export function resolveChecksVersion(result) {
  const v = result?.checks_version ?? result?.task?.tests_version ?? null;
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 12) : 'unversioned';
}

/**
 * Enforce run kind ("development" vs "official").
 * For Tamma (setupId !== 0), "official" is locked until explicitly released (BENCH_ALLOW_OFFICIAL_TAMMA=1).
 */
export function resolveRunKind({ kindArg = null, setupId, allowOfficialTamma = process.env.BENCH_ALLOW_OFFICIAL_TAMMA === '1' } = {}) {
  const isModelAlone = String(setupId) === '0';
  const raw = kindArg ?? (isModelAlone ? 'official' : null);
  if (!raw || !['development', 'official'].includes(String(raw))) {
    throw new Error(`Refused to start: specify --kind development or --kind official (got "${raw ?? ''}").`);
  }
  const kind = String(raw);
  if (!isModelAlone && kind === 'official' && !allowOfficialTamma) {
    throw new Error('Refused to start: official Tamma runs are locked until all known issues are fixed, all flows are finished, and the owner releases it. Use --kind development.');
  }
  return {
    kind,
    isDevelopment: kind === 'development',
    label: kind === 'development' ? DEV_RUN_LABEL : 'official',
  };
}

/** Canonical comparison key for the max-3 cap (does NOT include checks_version or judges). */
export function modelAloneRunKey(r, doc = loadTaskVersions()) {
  const task = r?.task?.id ?? r?.taskId ?? '?';
  const testVersion = resolveTestVersion(r, doc);
  const setup = String(r?.setup?.id ?? r?.setupId ?? '0');
  const agent = r?.setup?.agent ?? r?.driver ?? r?.modelProvider ?? 'claude';
  const model = r?.orchestrator?.model ?? r?.modelId ?? '?';
  const effort = r?.claude_code?.effort ?? r?.effort ?? 'default';
  return JSON.stringify([task, testVersion, setup, agent, model, effort]);
}

const isValidRun = (r) => r?.outcome !== 'setup_problem' && r?.outcome !== 'not_started' && !r?.dry_run;

/**
 * Enforce at most `maxValid` (3) valid runs per model-alone key.
 * Returns { allowed, existingValid, remaining, reason }.
 */
export function checkModelRunCap({ key, existingRuns = [], requestedRuns = 1, maxValid = MAX_MODEL_ALONE_RUNS, doc = loadTaskVersions() }) {
  const matching = existingRuns.filter((r) => modelAloneRunKey(r, doc) === key && isValidRun(r));
  const existingValid = matching.length;
  const remaining = Math.max(0, maxValid - existingValid);
  if (remaining <= 0) {
    return {
      allowed: 0,
      existingValid,
      remaining: 0,
      reason: `Refused to start: ${existingValid} valid run(s) already exist for key ${key} (max ${maxValid}). Re-score or re-judge the saved runs instead.`,
    };
  }
  const allowed = Math.min(requestedRuns, remaining);
  return { allowed, existingValid, remaining, reason: null };
}

/**
 * Mark runs past the first `maxValid` (3) valid runs per key as `extra: true` (oldest 3 valid count).
 * Never deletes or drops any run.
 */
export function markExtraRuns(runs, maxValid = MAX_MODEL_ALONE_RUNS, doc = loadTaskVersions()) {
  const seen = new Map();
  const sorted = [...runs].sort((a, b) => String(a.started_at ?? '').localeCompare(String(b.started_at ?? '')));
  const extraSet = new Set();
  for (const r of sorted) {
    if (String(r?.setup?.id) !== '0' || !isValidRun(r)) continue;
    const key = modelAloneRunKey(r, doc);
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    if (n > maxValid) extraSet.add(r);
  }
  return runs.map((r) => (extraSet.has(r) ? { ...r, is_extra: true } : r));
}

/**
 * Append/update one Tamma development run in the fixed local development archive index.
 * Never deletes or moves originals; never uploads anything.
 */
export function recordInDevArchive({ result, resultFile, archiveDir = process.env.BENCH_DEV_ARCHIVE_DIR || path.join(path.dirname(BENCH_ROOT), 'tamma-bench-dev-archive'), doc = loadTaskVersions() }) {
  fs.mkdirSync(archiveDir, { recursive: true });
  const indexPath = path.join(archiveDir, 'index.json');
  const existing = fs.existsSync(indexPath) ? readJson(indexPath) : { generated_at: nowIso(), kind: 'development', count: 0, runs: [] };
  const entry = {
    run_id: result.run_id ?? path.basename(resultFile, '.json'),
    result_file: resultFile,
    folder: path.dirname(resultFile),
    started_at: result.started_at ?? null,
    task: `${result.task?.id ?? '?'} ${resolveTestVersion(result, doc)}`,
    test_version: resolveTestVersion(result, doc),
    checks_version: resolveChecksVersion(result),
    app_version: result.app?.version ? `${result.app.version}${result.app.local_build?.commit ? `+${String(result.app.local_build.commit).slice(0, 9)}` : ''}` : null,
    flows_version: result.flows_version ?? null,
    orchestrator_model: result.orchestrator?.model ?? null,
    person_model: result.person_agent?.model ?? null,
    outcome: result.outcome ?? null,
    kit_pass: result.kit_checks?.pass ?? null,
    work_dir: result.artifacts?.work_dir ?? null,
    project_dir: result.artifacts?.project_dir ?? null,
    video: typeof result.video === 'object' ? result.video?.path ?? null : null,
  };
  const runs = (existing.runs || []).filter((x) => x.result_file !== resultFile);
  runs.push(entry);
  runs.sort((a, b) => String(a.started_at ?? '').localeCompare(String(b.started_at ?? '')));
  writeJson(indexPath, { generated_at: nowIso(), kind: 'development', count: runs.length, runs });
  return indexPath;
}
