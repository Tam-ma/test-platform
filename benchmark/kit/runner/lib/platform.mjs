// Pulls frozen task bundles (ticket.md + starter.zip) from Tam-ma/test-platform via `bench pull TASK@VERSION`.
// Never falls back silently to local templates if the platform is down or verification fails.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KIT_DIR, readJson, run } from './util.mjs';
import { getBenchEnv } from './bench-env.mjs';

const DEFAULT_API_URL = 'http://localhost:3187';
// This kit lives at <repo>/benchmark/kit, so the pull CLI and the API package are found next to it.
const DEFAULT_BENCH_CLI = path.resolve(KIT_DIR, '..', 'bin', 'bench.mjs');
const DEFAULT_API_DIR = path.resolve(KIT_DIR, '..', '..', 'packages', 'api');
// The platform keys file holds API keys: it is never in the repo. Set BENCH_KEYS_FILE (see benchmark/kit/local.env.example).
const DEFAULT_KEYS_FILE = path.join(os.homedir(), 'Library', 'Application Support', 'Tamma', 'benchmark-proofs', 'keys.json');
const HEX64 = /^[a-f0-9]{64}$/;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function platformApiUrl() {
  return (getBenchEnv('BENCH_API_URL') || DEFAULT_API_URL).replace(/\/+$/, '');
}

export function benchPullCliPath() {
  return getBenchEnv('BENCH_PULL_CLI') || DEFAULT_BENCH_CLI;
}

function loadPinnedTasks() {
  const file = path.join(KIT_DIR, 'config', 'platform-tasks.json');
  if (!fs.existsSync(file)) throw new Error(`Missing platform task pin file: ${file}`);
  return readJson(file).tasks || {};
}

/** Parse `slug` or `slug@<64-hex>` into { slug, version, expectedSha256, acceptanceTotal, reference }. */
export function parseTaskRef(taskRef) {
  const raw = String(taskRef || '').trim();
  const pinned = loadPinnedTasks();
  const explicit = /^([a-z0-9-]+)@([a-f0-9]{64})$/.exec(raw);
  if (explicit) {
    const [, slug, version] = explicit;
    const pin = pinned[slug];
    return {
      slug,
      version,
      expectedSha256: pin && pin.version === version ? pin.sha256 : null,
      acceptanceTotal: pin && pin.version === version && typeof pin.acceptance_total === 'number' ? pin.acceptance_total : null,
      reference: `${slug}@${version}`,
    };
  }
  const pin = pinned[raw];
  if (!pin?.version) {
    throw new Error(
      `Refusing to start: task "${raw}" has no pinned platform version in config/platform-tasks.json (pass TASK@VERSION or add it to the platform).`,
    );
  }
  return {
    slug: raw,
    version: pin.version,
    expectedSha256: pin.sha256 ?? null,
    acceptanceTotal: typeof pin.acceptance_total === 'number' ? pin.acceptance_total : null,
    reference: `${raw}@${pin.version}`,
  };
}

/**
 * Checks whether an existing run JSON file matches the exact requested task version and verified
 * starter checksum. Requires a known 64-hex `expectedRef.expectedSha256`; if the expected
 * checksum cannot be established, refuses to reuse the existing result.
 */
export function matchesExpectedTaskVersion(existingResult, expectedRef) {
  if (!existingResult || typeof existingResult !== 'object') return false;
  if (!expectedRef?.version || !HEX64.test(expectedRef.version)) return false;
  if (typeof expectedRef.expectedSha256 !== 'string' || !HEX64.test(expectedRef.expectedSha256)) return false;

  const hasTopVer = existingResult.task_version !== undefined && existingResult.task_version !== null;
  const hasNestedVer = existingResult.task?.version !== undefined && existingResult.task?.version !== null;
  if (!hasTopVer && !hasNestedVer) return false;
  if (hasTopVer && hasNestedVer && existingResult.task_version !== existingResult.task.version) return false;
  const gotVersion = hasNestedVer ? existingResult.task.version : existingResult.task_version;
  if (gotVersion !== expectedRef.version) return false;

  const hasTopSha = existingResult.starter_sha256 !== undefined && existingResult.starter_sha256 !== null;
  const hasNestedSha = existingResult.task?.starter_sha256 !== undefined && existingResult.task?.starter_sha256 !== null;
  if (!hasTopSha && !hasNestedSha) return false;
  if (hasTopSha && hasNestedSha && existingResult.starter_sha256 !== existingResult.task.starter_sha256) return false;
  const gotSha = hasTopSha ? existingResult.starter_sha256 : existingResult.task.starter_sha256;
  if (typeof gotSha !== 'string' || !HEX64.test(gotSha)) return false;
  return gotSha === expectedRef.expectedSha256;
}

/** Read a pull-capable API key into memory without ever logging or returning it in error text. */
function resolveApiKey() {
  const fromEnv = getBenchEnv('BENCH_API_KEY');
  if (fromEnv) return fromEnv;
  const keysFile = getBenchEnv('BENCH_KEYS_FILE') || DEFAULT_KEYS_FILE;
  if (fs.existsSync(keysFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].length > 0) return parsed[0];
    } catch {
      /* handled below */
    }
  }
  throw new Error(
    `Test platform unavailable (${platformApiUrl()}): BENCH_API_KEY is not set and no saved key was found. Refusing to start without falling back to local template.`,
  );
}

/**
 * Fetch and cryptographically verify one TASK@VERSION from the platform, returning its verified
 * `expectedSha256` (so even explicit unpinned `@VERSION` refs have a verified checksum for resume).
 */
export async function resolveVerifiedTaskRef(taskRef) {
  const url = platformApiUrl();
  const ref = parseTaskRef(taskRef);
  const key = resolveApiKey();
  let res;
  try {
    res = await fetch(`${url}/v1/bench/tasks/${ref.slug}/${ref.version}`, {
      headers: { 'X-API-Key': key },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new Error(
      `Test platform unavailable (${url}): could not reach platform (${detail}). Start the API (screen -dmS tp-api) and retry. Refusing to start without falling back to local template.`,
    );
  }
  if (!res.ok) {
    throw new Error(
      `Test platform unavailable (${url}): GET /v1/bench/tasks/${ref.slug}/${ref.version} returned HTTP ${res.status} (check platform status, task version, and bench:pull scope). Refusing to start without falling back to local template.`,
    );
  }
  const body = await res.json().catch(() => null);
  if (!body || ['task', 'version', 'ticket', 'sha256', 'archive'].some((k) => typeof body[k] !== 'string')) {
    throw new Error(
      `Test platform unavailable (${url}): invalid payload for ${ref.reference}. Refusing to start without falling back to local template.`,
    );
  }
  const archive = Buffer.from(body.archive, 'base64');
  const archiveSha = sha256(archive);
  const ticketSha = sha256(body.ticket);
  const computedVersion = sha256(JSON.stringify([ref.slug, ticketSha, archiveSha]));
  if (body.task !== ref.slug || body.version !== ref.version || body.sha256 !== archiveSha || computedVersion !== ref.version) {
    throw new Error(
      `Task pull failed for ${ref.reference}: platform payload failed integrity check. Refusing to start.`,
    );
  }
  if (ref.expectedSha256 && archiveSha !== ref.expectedSha256) {
    throw new Error(
      `Task pull failed for ${ref.reference}: platform starter sha256 (${archiveSha}) does not match pinned checksum (${ref.expectedSha256}). Refusing to start.`,
    );
  }
  return { ...ref, expectedSha256: archiveSha };
}

/**
 * Preflight check that the test platform is reachable, accepts our pull key, and serves each
 * requested TASK@VERSION with valid cryptographic checksums.
 */
export async function checkPlatformReachable(taskRefs = []) {
  const url = platformApiUrl();
  const cli = benchPullCliPath();
  if (!fs.existsSync(cli)) {
    throw new Error(`Test platform unavailable (${url}): bench CLI not found at ${cli}. Refusing to start.`);
  }
  const verified = [];
  for (const taskRef of taskRefs) {
    verified.push(await resolveVerifiedTaskRef(taskRef));
  }
  return verified;
}

/**
 * Pull `TASK@VERSION` via `benchmark/bin/bench.mjs pull`, verify its checksum and version identity,
 * and return the verified ticket text, starter zip path, and hashes.
 */
export function pullTaskFromPlatform(taskRef, destDir) {
  const url = platformApiUrl();
  const cli = benchPullCliPath();
  if (!fs.existsSync(cli)) {
    throw new Error(`Test platform unavailable (${url}): bench CLI not found at ${cli}. Refusing to start.`);
  }
  const { slug, version, expectedSha256, acceptanceTotal, reference } = parseTaskRef(taskRef);
  const key = resolveApiKey();
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });

  const r = run(process.execPath, [cli, 'pull', reference, destDir], {
    env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', BENCH_API_URL: url, BENCH_API_KEY: key },
    exactEnv: true,
    allowBenchEnv: true,
    timeoutMs: 30000,
  });
  if (!r.ok) {
    const why = (r.stderr || r.stdout || r.error || `exit ${r.status}`).trim().slice(0, 400);
    throw new Error(
      `Test platform unavailable (${url}): bench pull ${reference} failed (${why}). Refusing to start without falling back to local template.`,
    );
  }

  const ticketPath = path.join(destDir, 'ticket.md');
  const zipPath = path.join(destDir, 'starter.zip');
  const manifestPath = path.join(destDir, 'manifest.json');
  for (const f of [ticketPath, zipPath, manifestPath]) {
    if (!fs.existsSync(f)) {
      throw new Error(`Task pull failed for ${reference}: missing pulled file ${path.basename(f)}. Refusing to start.`);
    }
  }

  const ticket = fs.readFileSync(ticketPath, 'utf8');
  const archive = fs.readFileSync(zipPath);
  const manifest = readJson(manifestPath);
  const starterSha256 = sha256(archive);
  const ticketSha256 = sha256(ticket);
  const computedVersion = sha256(JSON.stringify([slug, ticketSha256, starterSha256]));

  if (
    manifest.task !== slug ||
    manifest.version !== version ||
    manifest.sha256 !== starterSha256 ||
    computedVersion !== version ||
    (expectedSha256 && starterSha256 !== expectedSha256)
  ) {
    throw new Error(
      `Task pull failed for ${reference}: checksum verification mismatch (got sha256=${starterSha256}, version=${computedVersion}). Refusing to start.`,
    );
  }

  return {
    task: slug,
    version,
    reference,
    starter_sha256: starterSha256,
    ticket_sha256: ticketSha256,
    acceptance_total: acceptanceTotal,
    ticket,
    zipPath,
    ticketPath,
    manifestPath,
    dir: destDir,
  };
}

/**
 * Import a finished results directory into Tam-ma/test-platform via `bench-ingest.ts`.
 * Persists/reuses `<dir>/.tp-batch-id` and throws on unreachable platform or non-zero exit so
 * benchmark runs never stay local silently.
 */
export function importResultsToPlatform({ dir, label }) {
  const pendingMarker = path.join(dir, '.tp-pending');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pendingMarker, `${new Date().toISOString()}\n`);
  const url = platformApiUrl();
  const key = resolveApiKey();
  const apiDir = getBenchEnv('BENCH_PLATFORM_API_DIR') || DEFAULT_API_DIR;
  const tsxBin = path.join(apiDir, 'node_modules', '.bin', 'tsx');
  const script = path.join(apiDir, 'src', 'cli', 'bench-ingest.ts');
  if (!fs.existsSync(tsxBin) || !fs.existsSync(script)) {
    throw new Error(`TEST PLATFORM IMPORT FAILED (${url}): bench-ingest.ts not found under ${apiDir}`);
  }
  const r = run(tsxBin, [script, '--dir', dir, '--batch', label, '--url', url, '--require-runs'], {
    cwd: apiDir,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
      BENCH_API_URL: url,
      BENCH_API_KEY: key,
    },
    exactEnv: true,
    allowBenchEnv: true,
    timeoutMs: 120000,
  });
  if (!r.ok) {
    const why = (r.stderr || r.stdout || r.error || `exit ${r.status}`).trim().slice(0, 600);
    throw new Error(`TEST PLATFORM IMPORT FAILED for ${dir} (${url}): ${why}`);
  }
  fs.rmSync(pendingMarker, { force: true });
  return { ok: true, output: r.out.trim() };
}
