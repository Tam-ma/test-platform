// Small shared helpers for the benchmark kit. No dependencies.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BENCH_SECRET_ENV_KEYS } from './bench-env.mjs';

export { BENCH_SECRET_ENV_KEYS };

export const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Everything large (work folders, clones, app data folders, results) lives under BENCH_ROOT.
// The default is the Big SSD; the internal disk is small.
export const BENCH_ROOT = process.env.BENCH_ROOT || '/Volumes/Big/Tamma-media/benchmark';

export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

/** Platform/harness secrets and URLs scrubbed from child processes unless explicitly requested. */
export function scrubBenchSecrets(env) {
  const out = { ...(env || {}) };
  for (const k of BENCH_SECRET_ENV_KEYS) delete out[k];
  return out;
}

/**
 * Run a program and capture its output. Never throws on a non-zero exit; check `.status`.
 * `cmd` is the program, `args` its arguments (no shell, so nothing is interpolated).
 * Sanitizes BENCH_* platform secrets/URLs by default; pass `allowBenchEnv: true` only when
 * intentionally invoking the trusted platform pull CLI.
 */
export function run(cmd, args = [], opts = {}) {
  const started = Date.now();
  const rawEnv = opts.exactEnv ? { ...(opts.env || {}) } : { ...process.env, ...(opts.env || {}) };
  const env = opts.allowBenchEnv ? rawEnv : scrubBenchSecrets(rawEnv);
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 120000,
    maxBuffer: 32 * 1024 * 1024,
    input: opts.input,
  });
  return {
    status: r.status,
    signal: r.signal,
    ok: r.status === 0,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    out: `${r.stdout || ''}${r.stderr || ''}`,
    ms: Date.now() - started,
    error: r.error ? String(r.error.message || r.error) : null,
  };
}

export const git = (cwd, ...args) => run('git', args, { cwd });

export function gitOrThrow(cwd, ...args) {
  const r = git(cwd, ...args);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.out.trim()}`);
  return r.stdout.trim();
}

/** Safe for file names: lower case, digits, dot, dash. */
export const slug = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * One name for a run, used for its work folder, its results file and its row in the summary.
 * The orchestrator model is part of it so runs for other orchestrator models sit side by side.
 */
export function runId({ setup, orchestratorModel, task, run }) {
  return `s${setup}__orch-${slug(orchestratorModel)}__task-${task}__run-${run}`;
}

export const nowIso = () => new Date().toISOString();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parse `--key value`, `--key=value` and bare `--flag` arguments. */
export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[++i];
    } else {
      out[a.slice(2)] = true;
    }
  }
  return out;
}

/** Hide home-folder paths and email addresses in text that ends up in results files. */
export const mask = (text) =>
  String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\/Users\/[A-Za-z0-9._-]+/g, '~');

export function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}
