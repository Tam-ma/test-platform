// Engineering quality, scored apart from pass/fail (owner, 2026-12-03): "error handling
// strategies, logging strategies, testing, checking data, checking logs, adding traces".
//
// Two mechanical parts, both run on the export of main and never part of done_correct:
//   1. tasks/<slug>/quality/quality.test.mjs: hidden checks, one heading per test, written as
//      "[error_handling] …", "[logging] …", "[data_checks] …", "[observability] …". A check that
//      does not apply to this app skips itself with a reason (t.skip("n/a: …")). The checks
//      write the app's own logs from their run to QUALITY_LOG_DIR, so the judges can read them.
//   2. "tests": do the run's OWN tests catch the known-bad variants? The run's test files are run
//      on the reference implementation (its test files kept, its other files replaced by the
//      reference's), then on each bad/<name>/ variant. A variant is caught when a test that
//      passed on the reference fails on it. The run's own code is removed first, so a test tied
//      to the run's internal modules fails on the reference and is left out rather than counted
//      as a miss; how many tests could run is reported as usable_tests. When fewer than half of
//      the tests that pass on the run's own code can run on the reference, the heading is marked
//      not measurable and only the judges score it.
// Makes no AI calls.
import fs from 'node:fs';
import path from 'node:path';
import { run } from './util.mjs';

export const QUALITY_HEADINGS = ['error_handling', 'logging', 'tests', 'data_checks', 'observability'];
export const JUDGE_HEADINGS = ['correctness', 'code_quality', 'error_handling', 'logging', 'tests', 'data_checks', 'observability'];

const isTestPath = (rel) => /(^|\/)(test|tests|__tests__)(\/|$)/.test(rel) || /\.test\.[cm]?[jt]s$/.test(rel) || /\.spec\.[cm]?[jt]s$/.test(rel);
const SKIP_COPY = new Set(['package.json', 'package-lock.json', 'node_modules', '.git']);

function walk(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && SKIP_COPY.has(e.name)) continue;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out;
}

/** Copy the non-test files of `overlay` over `dest` (keeps dest's tests and package.json). */
function overlayCode(overlay, dest) {
  for (const rel of walk(overlay)) {
    if (isTestPath(rel)) continue;
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.copyFileSync(path.join(overlay, rel), path.join(dest, rel));
  }
}

/** Per-test results from TAP or spec output: name -> ok. Subtests included. */
export function parseTestResults(output) {
  const res = new Map();
  for (const line of output.split('\n')) {
    let m = line.match(/^\s*(not ok|ok) \d+ - (.+?)(\s+#\s*(SKIP|TODO).*)?$/);
    if (m) {
      const name = m[2].trim();
      const skipped = Boolean(m[4]);
      res.set(name, skipped ? 'skip' : m[1] === 'ok' ? 'pass' : 'fail');
      continue;
    }
    m = line.match(/^\s*([✔✖﹣])\s+(.+?)\s+\(\d[\d.]*ms\)(\s+#.*)?$/);
    if (m) res.set(m[2].trim(), m[1] === '✔' ? 'pass' : m[1] === '✖' ? 'fail' : 'skip');
  }
  return res;
}

const isTimedOut = (r) => Boolean(r?.timedOut || r?.signal === 'SIGTERM' || r?.signal === 'SIGKILL' || (r?.error && /ETIMEDOUT/i.test(r.error)));

// Run `npm test --silent` inside its own detached process group so hitting timeoutMs (or receiving
// SIGTERM from an outer evaluation timeout) kills both `npm` and its `node --test` / HTTP-server
// grandchildren cleanly without leaving strays. When BENCH_EVAL_PGIDS_FILE is set by the parent
// supervisor (evaluateBounded), the detached group ID is also recorded there so even an abrupt
// SIGKILL of the worker cannot orphan the detached group.
const GROUP_TEST_RUNNER = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const timeoutMs = Math.max(1000, Number(process.argv[1]) || 30000);
const env = { ...process.env, NODE_ENV: 'test' };
delete env.NODE_TEST_CONTEXT;
const child = spawn('npm', ['test', '--silent'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], env });
const pgid = child.pid;
const pgidsFile = process.env.BENCH_EVAL_PGIDS_FILE;
if (pgidsFile && pgid > 0) {
  try { fs.appendFileSync(pgidsFile, String(pgid) + '\\n'); } catch {}
}
let terminating = false;
let exitCode = 124;
let killTimer = null;
const killGroup = (sig) => {
  if (!pgid || pgid <= 0) return;
  try { process.kill(-pgid, sig); return; } catch {}
  try { process.kill(pgid, sig); } catch {}
};
const groupAlive = () => {
  if (!pgid || pgid <= 0) return false;
  try { process.kill(-pgid, 0); return true; } catch { return false; }
};
const terminateGroup = (code) => {
  if (terminating) return;
  terminating = true;
  exitCode = code;
  clearTimeout(timer);
  killGroup('SIGTERM');
  const deadline = Date.now() + 800;
  const poll = () => {
    if (!groupAlive()) {
      process.exit(exitCode);
      return;
    }
    if (Date.now() >= deadline) {
      killGroup('SIGKILL');
      setTimeout(() => process.exit(exitCode), 50);
      return;
    }
    killTimer = setTimeout(poll, 50);
  };
  killTimer = setTimeout(poll, 50);
};
const timer = setTimeout(() => terminateGroup(124), timeoutMs);
timer.unref();
process.on('SIGTERM', () => terminateGroup(143));
process.on('SIGINT', () => terminateGroup(130));
child.on('error', (err) => {
  clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  process.stderr.write(String(err.message || err) + '\\n');
  process.exit(1);
});
child.on('exit', (code, signal) => {
  clearTimeout(timer);
  // During timeout/signal cleanup, stay alive until the entire detached process group is gone
  // so grandchildren ignoring SIGTERM still get SIGKILLed before we return.
  if (terminating) return;
  if (signal) process.exit(128);
  process.exit(code ?? 1);
});
`;

export const DEFAULT_QUALITY_VARIANT_TIMEOUT_MS = 30_000;
export const DEFAULT_QUALITY_TESTS_BUDGET_MS = 90_000;

function npmTestIn(dir, timeoutMs) {
  const capMs = Math.max(1000, Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_QUALITY_VARIANT_TIMEOUT_MS);
  const r = run(process.execPath, ['-e', GROUP_TEST_RUNNER, String(capMs)], {
    cwd: dir,
    timeoutMs: capMs + 5000,
    env: { NODE_ENV: 'test' },
  });
  const timedOut = r.status === 124 || isTimedOut(r);
  return {
    ...r,
    ok: !timedOut && r.ok,
    timedOut,
    ...(timedOut && !r.signal ? { signal: 'SIGTERM' } : {}),
  };
}

/** Do the run's own tests catch the task's known-bad variants? */
export function testsCatchBugs(task, exportDir, workDir, { timeoutMs, totalBudgetMs } = {}) {
  const perRunTimeoutMs = timeoutMs ?? task.limits?.quality_variant_timeout_ms ?? DEFAULT_QUALITY_VARIANT_TIMEOUT_MS;
  const budgetMs = totalBudgetMs ?? task.limits?.quality_tests_budget_ms ?? DEFAULT_QUALITY_TESTS_BUDGET_MS;
  const startedMs = Date.now();
  const remaining = () => Math.max(0, budgetMs - (Date.now() - startedMs));
  const badDir = path.join(task.dir, 'bad');
  const refDir = path.join(task.dir, 'reference');
  const variants = fs.existsSync(badDir) ? fs.readdirSync(badDir).filter((d) => fs.statSync(path.join(badDir, d)).isDirectory()).sort() : [];
  const out = { variants: [], caught: 0, total: variants.length, usable_tests: 0, own_tests: null, measurable: null, timed_out: false, _about: "The run's own tests, run on the reference code and then on each known-bad variant. Caught = a test that passed on the reference fails on the variant. own_tests = tests passing on the run's own code; usable_tests = those that also run on the reference; measurable = usable_tests is at least half of own_tests." };
  if (!variants.length || !fs.existsSync(refDir)) return { ...out, note: 'this task has no reference or no known-bad variants' };
  const base = path.join(workDir, 'quality-tests');
  fs.rmSync(base, { recursive: true, force: true });
  // The reference tree: the run's test files and package.json, with the full reference code
  // (template + reference/) instead of the run's own code. Tests that only work against the run's
  // own modules then fail here and are left out, instead of counting as "missed".
  const refTree = path.join(base, 'reference');
  fs.cpSync(exportDir, refTree, { recursive: true });
  try {
    for (const rel of walk(refTree)) if (!isTestPath(rel)) fs.rmSync(path.join(refTree, rel), { force: true });
    overlayCode(path.join(task.dir, 'template'), refTree);
    overlayCode(refDir, refTree);
    // How many of the run's tests pass on its own code (in a copy, so nothing in the export changes).
    const ownTree = path.join(base, 'own');
    fs.cpSync(exportDir, ownTree, { recursive: true });
    let own;
    try {
      own = npmTestIn(ownTree, Math.min(perRunTimeoutMs, Math.max(1000, remaining())));
    } finally {
      fs.rmSync(ownTree, { recursive: true, force: true });
    }
    fs.writeFileSync(path.join(base, 'own.txt'), own.out);
    out.own_tests = [...parseTestResults(own.out).values()].filter((v) => v === 'pass').length;
    if (own.timedOut) {
      out.timed_out = true;
      out.measurable = false;
      out.note = `not measurable: running the run's own tests timed out after ${Math.round(own.ms / 1000)}s; scored by the judges only`;
      return out;
    }
    const refCap = Math.min(perRunTimeoutMs, remaining());
    if (refCap < 1000) {
      out.timed_out = true;
      out.measurable = false;
      out.note = `not measurable: quality tests budget (${Math.round(budgetMs / 1000)}s) reached before reference run; scored by the judges only`;
      return out;
    }
    const ref = npmTestIn(refTree, refCap);
    fs.writeFileSync(path.join(base, 'reference.txt'), ref.out);
    if (ref.timedOut) {
      out.timed_out = true;
      out.measurable = false;
      out.note = `not measurable: running the run's tests on the reference code timed out after ${Math.round(ref.ms / 1000)}s (for example, a test waiting on a different internal API); scored by the judges only`;
      return out;
    }
    const refResults = parseTestResults(ref.out);
    const passing = [...refResults].filter(([, v]) => v === 'pass').map(([k]) => k);
    out.usable_tests = passing.length;
    // When most of the run's tests are written against its own modules (a big feature usually is),
    // they cannot run on the reference, and a low "caught" would be the kit's blind spot, not the
    // run's. Then the heading is not measured here and is left to the judges.
    out.measurable = out.own_tests > 0 && out.usable_tests >= out.own_tests / 2;
    if (!out.measurable) out.note = `not measurable: only ${out.usable_tests} of the run's ${out.own_tests} passing tests can run on the reference code (the rest use the run's own modules); scored by the judges only`;
    if (passing.length === 0) {
      for (const v of variants) out.variants.push({ name: v, caught: false, failing_tests: [] });
      return out;
    }
    let inconclusiveVariants = 0;
    for (const v of variants) {
      const rem = remaining();
      if (rem < 1000) {
        out.timed_out = true;
        out.measurable = false;
        out.note = `${out.note ? `${out.note}; ` : ''}not measurable: stopped after ${out.variants.length}/${variants.length} known-bad variants (quality tests budget ${Math.round(budgetMs / 1000)}s reached); scored by the judges only`;
        break;
      }
      const tree = path.join(base, `bad-${v}`);
      fs.cpSync(refTree, tree, { recursive: true });
      let r;
      try {
        overlayCode(path.join(badDir, v), tree);
        r = npmTestIn(tree, Math.min(perRunTimeoutMs, rem));
      } finally {
        fs.rmSync(tree, { recursive: true, force: true });
      }
      fs.writeFileSync(path.join(base, `bad-${v}.txt`), r.out);
      const results = parseTestResults(r.out);
      // A test that passed on the reference and explicitly failed on the variant. Missing tests
      // only count as a crash catch when the variant exited on its own (never when it timed out).
      const failing = passing.filter((name) => results.get(name) === 'fail' || (!r.timedOut && !results.has(name) && !r.ok));
      const caught = failing.length > 0;
      if (caught) out.caught++;
      if (r.timedOut) {
        out.timed_out = true;
        if (!caught) inconclusiveVariants += 1;
      }
      out.variants.push({
        name: v,
        caught,
        failing_tests: failing.slice(0, 5),
        ...(r.timedOut ? { timed_out: true, ...(!caught ? { inconclusive: true } : {}) } : {}),
      });
    }
    if (inconclusiveVariants > 0 && out.measurable !== false) {
      out.measurable = false;
      out.note = `${out.note ? `${out.note}; ` : ''}not measurable: ${inconclusiveVariants} known-bad variant(s) timed out without an explicit test failure; scored by the judges only`;
    }
    return out;
  } finally {
    fs.rmSync(refTree, { recursive: true, force: true });
  }
}

/** The task's hidden quality checks, grouped by heading. */
export function runQualityChecks(task, exportDir, workDir, { timeoutMs } = {}) {
  const file = path.join(task.dir, 'quality', 'quality.test.mjs');
  if (!fs.existsSync(file)) return { headings: {}, note: 'this task has no quality checks' };
  const logDir = path.join(workDir, 'evidence', 'quality-logs');
  fs.rmSync(logDir, { recursive: true, force: true });
  fs.mkdirSync(logDir, { recursive: true });
  const r = run(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: workDir, env: { PROJECT_DIR: exportDir, QUALITY_LOG_DIR: logDir }, timeoutMs: timeoutMs ?? task.limits?.quality_timeout_ms ?? 120000 });
  fs.writeFileSync(path.join(workDir, 'evidence', 'quality-checks.txt'), r.out);
  const headings = {};
  for (const [name, status] of parseTestResults(r.out)) {
    const m = name.match(/^\[([a-z_]+)\]\s*(.*)$/);
    if (!m) continue;
    const h = (headings[m[1]] ??= { pass: 0, fail: 0, skipped: 0, failed: [], skipped_why: [] });
    if (status === 'pass') h.pass++;
    else if (status === 'fail') {
      h.fail++;
      h.failed.push(m[2].slice(0, 200));
    } else {
      h.skipped++;
      h.skipped_why.push(m[2].slice(0, 200));
    }
  }
  return { headings, timed_out: isTimedOut(r), log_dir: logDir };
}

/** Both parts together. Never throws: a failure is recorded as a note. */
export function qualityChecks(task, exportDir, workDir) {
  const q = { _about: 'Engineering quality, separate from pass/fail. headings: hidden quality checks per heading (pass/fail/skipped). tests: whether the run\'s own tests catch the known-bad variants.' };
  try {
    Object.assign(q, runQualityChecks(task, exportDir, workDir));
  } catch (e) {
    q.headings = {};
    q.error = String(e.message || e).slice(0, 500);
  }
  try {
    q.tests_catch_bugs = testsCatchBugs(task, exportDir, workDir);
  } catch (e) {
    q.tests_catch_bugs = { error: String(e.message || e).slice(0, 500) };
  }
  return q;
}
