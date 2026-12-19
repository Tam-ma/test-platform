// Captures platform credentials/config from process.env into module-private memory at kit startup
// and deletes them from process.env so NO child process (ax-server, xcui-server, strays,
// store-read, caffeinate, setups, daemon, person, agent, evaluation, judges) can inherit them.
// Only trusted platform pull calls (platform.mjs) and CLI-driver handoff read from here explicitly.

export const BENCH_SECRET_ENV_KEYS = [
  'BENCH_API_KEY',
  'BENCH_READ_KEY',
  'BENCH_API_URL',
  'BENCH_KEYS_FILE',
  'BENCH_PULL_CLI',
];

const captured = Object.create(null);

/**
 * Capture any BENCH_* secret/platform vars currently in process.env into module-private memory
 * and delete them from process.env. Safe to call repeatedly.
 */
export function captureAndScrubBenchEnv() {
  for (const k of BENCH_SECRET_ENV_KEYS) {
    if (process.env[k] !== undefined) {
      captured[k] = process.env[k];
      delete process.env[k];
    }
  }
}

/**
 * Read a platform env value: returns a live process.env override if present (e.g. unit tests),
 * otherwise the module-private value captured at startup before process.env was scrubbed.
 */
export function getBenchEnv(key) {
  if (process.env[key] !== undefined) return process.env[key];
  return captured[key];
}

/**
 * Return only the captured BENCH_* vars that are set, for explicit handoff to a trusted CLI
 * runner process (which immediately re-scrubs them on import line 1).
 */
export function getCapturedBenchEnv() {
  const out = {};
  for (const k of BENCH_SECRET_ENV_KEYS) {
    const v = getBenchEnv(k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}
