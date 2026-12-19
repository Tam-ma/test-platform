// Bounded post-run helpers for benchmark runners:
//   - withStepTimeout: bounds any async cleanup/post-run step against a deadline
//   - runAsync: async process execution in its own process group (kills grandchildren on timeout)
//   - evaluateBounded: runs evaluate() out-of-process so even a synchronous kernel/TCC hang
//     inside fs.readFileSync or a stuck test server is killed at the deadline and returns cleanly
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubBenchSecrets } from './util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVAL_WORKER = path.join(HERE, 'eval-worker.mjs');

export class PostRunTimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`${label} timed out after ${Math.max(0, Math.round(timeoutMs / 1000))}s`);
    this.name = 'PostRunTimeoutError';
    this.code = 'POST_RUN_TIMEOUT';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

/** Default separate budget for post-run scoring (kit checks + judges): 10 minutes. */
export const SCORING_BUDGET_MS = 10 * 60_000;
/** Max share of the scoring budget spent on mechanical evaluation so judges always get time. */
export const SCORING_EVAL_MAX_MS = 5 * 60_000;
/** Default bounded grace window for post-run app/daemon/video cleanup after the run finishes. */
export const CLEANUP_BUDGET_MS = 3 * 60_000;

/**
 * Computes an independent post-run scoring deadline starting at `startedMs`.
 * The run's timeout cap applies only to the run itself; evaluation + judges get their own
 * bounded budget (default 10 min total, with at most 5 min for mechanical kit checks so judges
 * retain at least 5 min).
 */
export function createScoringBudget(startedMs = Date.now(), { totalMs = SCORING_BUDGET_MS, evalMaxMs = SCORING_EVAL_MAX_MS } = {}) {
  const budgetMs = Math.max(1_000, Number.isFinite(totalMs) ? totalMs : SCORING_BUDGET_MS);
  const deadlineMs = startedMs + budgetMs;
  const evalCapMs = Math.min(budgetMs, Math.max(1_000, evalMaxMs));
  return {
    startedMs,
    budgetMs,
    deadlineMs,
    evalTimeoutMs: (now = Date.now()) => Math.min(evalCapMs, Math.max(0, deadlineMs - now)),
    remainingMs: (now = Date.now()) => Math.max(0, deadlineMs - now),
  };
}

/** Remaining milliseconds before `deadlineMs`, clamped to [minMs, maxMs]. */
export function remainingBudgetMs(deadlineMs, { minMs = 0, maxMs = Infinity } = {}) {
  if (!Number.isFinite(deadlineMs)) return maxMs;
  return Math.min(maxMs, Math.max(minMs, deadlineMs - Date.now()));
}

/**
 * Race an async promise (or factory) against a wall-clock timeout.
 * Always clears the timer; rejects with PostRunTimeoutError if exceeded.
 */
export async function withStepTimeout(promiseOrFn, timeoutMs, label = 'post-run step') {
  if (!Number.isFinite(timeoutMs)) {
    return typeof promiseOrFn === 'function' ? await promiseOrFn() : await promiseOrFn;
  }
  const ms = Math.max(0, timeoutMs);
  if (ms === 0) throw new PostRunTimeoutError(label, 0);
  let timer = null;
  const work = Promise.resolve().then(() => (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn));
  // Avoid unhandled rejections if work rejects after timeout wins.
  work.catch(() => {});
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new PostRunTimeoutError(label, ms)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Kill a detached child's entire process group (POSIX), falling back to the pid alone. */
export function killProcessGroup(pid, signal = 'SIGTERM') {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to direct pid if not a process group leader.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Async counterpart to util.mjs `run()`, running the child in its own process group (`detached`)
 * so that hitting `timeoutMs` kills both the child and any grandchild servers holding stdout/stderr
 * pipes open, without blocking the parent's event loop.
 */
export function runAsync(cmd, args = [], opts = {}) {
  const started = Date.now();
  const rawEnv = opts.exactEnv ? { ...(opts.env || {}) } : { ...process.env, ...(opts.env || {}) };
  const env = opts.allowBenchEnv ? rawEnv : scrubBenchSecrets(rawEnv);
  const timeoutMs = opts.timeoutMs ?? 120000;
  const maxBuffer = opts.maxBuffer ?? 32 * 1024 * 1024;
  const killGraceMs = opts.killGraceMs ?? 5000;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    let spawnErr = null;

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env,
      detached: true,
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      resolve({
        status,
        signal,
        ok: !timedOut && !spawnErr && status === 0,
        timedOut,
        stdout,
        stderr,
        out: `${stdout}${stderr}`,
        ms: Date.now() - started,
        error: spawnErr ? String(spawnErr.message || spawnErr) : timedOut ? `ETIMEDOUT after ${Math.round(timeoutMs / 1000)}s` : null,
      });
    };

    const append = (cur, chunk) => {
      const s = chunk.toString('utf8');
      if (cur.length >= maxBuffer) return cur;
      return cur.length + s.length <= maxBuffer ? cur + s : cur + s.slice(0, maxBuffer - cur.length);
    };

    child.stdout?.on('data', (c) => { stdout = append(stdout, c); });
    child.stderr?.on('data', (c) => { stderr = append(stderr, c); });

    child.on('error', (err) => {
      spawnErr = err;
      finish(null, null);
    });

    child.on('exit', (code, signal) => {
      // Wait briefly for buffered stdout/stderr flush unless we already timed out.
      if (timedOut) {
        finish(code, signal);
        return;
      }
      const flushTimer = setTimeout(() => finish(code, signal), 200);
      flushTimer.unref?.();
      child.once('close', () => {
        clearTimeout(flushTimer);
        finish(code, signal);
      });
    });

    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input);
    }

    if (Number.isFinite(timeoutMs)) {
      const ms = Math.max(1, timeoutMs);
      timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, 'SIGKILL');
          // Even if the child is stuck in uninterruptible sleep, never hang the parent.
          finish(null, 'SIGKILL');
        }, killGraceMs);
        killTimer.unref?.();
      }, ms);
      timer.unref?.();
    }
  });
}

/**
 * Run `evaluate()` inside a short-lived detached worker child process with a hard wall-clock cap.
 * If the worker hangs (e.g. kernel/TCC syscall stall or stuck test server), its process group is
 * terminated at `timeoutMs` and `{ ok: false, timedOut: true, error }` is returned.
 */
/**
 * `env` replaces the worker's environment (the run sandbox's: temp files and caches in the run
 * root); `wrap(cmd, args)` returns [cmd, args] that run it under the run's write sandbox.
 */
export async function evaluateBounded({ task, projectDir, baseline, workDir, timeoutMs, skipQuality = false, workerPath = EVAL_WORKER, env = undefined, wrap = null }) {
  if (Number.isFinite(timeoutMs) && timeoutMs <= 0) {
    return { ok: false, timedOut: true, error: 'post-run time cap reached before evaluation started', evaluation: null };
  }
  fs.mkdirSync(workDir, { recursive: true });
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const inFile = path.join(workDir, `.eval-in-${stamp}.json`);
  const outFile = path.join(workDir, `.eval-out-${stamp}.json`);
  fs.writeFileSync(inFile, JSON.stringify({ task, projectDir, baseline, workDir, options: { skipQuality } }));

  try {
    const [cmd, cmdArgs] = wrap ? wrap(process.execPath, [workerPath, inFile, outFile]) : [process.execPath, [workerPath, inFile, outFile]];
    const r = await runAsync(cmd, cmdArgs, {
      cwd: workDir,
      ...(env ? { env, exactEnv: true } : {}),
      timeoutMs,
      killGraceMs: 5000,
    });
    if (r.timedOut) {
      return {
        ok: false,
        timedOut: true,
        error: `evaluation timed out after ${Math.round(r.ms / 1000)}s`,
        evaluation: null,
      };
    }
    if (!r.ok || !fs.existsSync(outFile)) {
      const detail = (r.stderr || r.stdout || r.error || `exit ${r.status ?? r.signal}`).trim().slice(-1200);
      return {
        ok: false,
        timedOut: false,
        error: `evaluation worker failed: ${detail}`,
        evaluation: null,
      };
    }
    const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    if (parsed.error) {
      return { ok: false, timedOut: false, error: parsed.error, evaluation: null };
    }
    return { ok: true, timedOut: false, error: null, evaluation: parsed.evaluation };
  } finally {
    try { fs.rmSync(inFile, { force: true }); } catch {}
    try { fs.rmSync(outFile, { force: true }); } catch {}
  }
}
