/**
 * Push a folder of the kit's results files to the platform (B2.4).
 *
 *   BENCH_API_KEY=ak_... npx tsx src/cli/bench-ingest.ts --dir <results folder> --batch <label> [--url http://localhost:3187] [--dry] [--backfill]
 *   ... --batch-id <id>   add to an existing batch instead of starting one
 *
 * When called with `--batch <label>`, batch creation is serialized per directory via a single-step
 * atomic lock file (`link(2)` from a pre-populated temp file containing pid+token, so no ownerless
 * window ever exists) and the created batch ID is persisted to `<dir>/.tp-batch-id` (or
 * `--batch-id-file`) so concurrent or repeated imports reuse the same batch ID and report
 * `unchanged`. If a lock already exists with a live owner, we wait; if its owner is dead or it is
 * an old-style directory lock, we fail loudly naming the path to delete and NEVER delete or rename
 * another process's lock automatically.
 *
 * Passing `--backfill` explicitly re-posts all v2 run files against the persisted batch ID so the
 * server backfills NULL aggregate and per-check columns (via COALESCE guarded by raw_ref) and
 * refreshes `.tp-imported.json`.
 *
 * Expected run files (`s<N>__*.json`, `daemon-s<N>__*.json`, `result.json`) that fail to read,
 * parse, or carry schema `tamma-benchmark-run/2` are reported loudly and cause a non-zero exit
 * without writing `<dir>/.tp-imported.json`.
 */
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isExpectedRunFile, isIgnoredResultJson } from '../services/bench/run-file'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface LockOwner {
  pid: number
  token: string
  createdAt: number
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function readLockOwner(filePath: string): LockOwner | null {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<LockOwner>
    if (
      typeof data.pid === 'number' &&
      Number.isInteger(data.pid) &&
      data.pid > 0 &&
      typeof data.token === 'string' &&
      data.token.length > 0
    ) {
      return { pid: data.pid, token: data.token, createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0 }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Create `targetPath` containing `payload` in a single atomic link(2) step, failing with false on
 * EEXIST. Because `tmp` already holds the complete JSON before linking, `targetPath` is never
 * observed empty or ownerless.
 */
function atomicCreateFile(targetPath: string, payload: string): boolean {
  const tmp = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  fs.writeFileSync(tmp, payload)
  try {
    fs.linkSync(tmp, targetPath)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') return false
    throw e
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

export async function withBatchLock<T>(
  lockFile: string,
  fn: (ownsLock: () => boolean) => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const token = `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n'
  const ownsLock = (): boolean => {
    const cur = readLockOwner(lockFile)
    return cur !== null && cur.pid === process.pid && cur.token === token
  }

  const deadline = Date.now() + (opts.timeoutMs ?? 120_000)
  while (!atomicCreateFile(lockFile, payload)) {
    let st: fs.Stats
    try {
      st = fs.lstatSync(lockFile)
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      throw e
    }
    if (st.isDirectory()) {
      throw new Error(`Stale directory batch lock found at ${lockFile}; inspect and remove ${lockFile} manually before retrying`)
    }
    const observed = readLockOwner(lockFile)
    if (!observed) {
      if (!fs.existsSync(lockFile)) continue
      throw new Error(`Unreadable batch lock at ${lockFile}; inspect and remove ${lockFile} manually before retrying`)
    }
    if (!pidAlive(observed.pid)) {
      throw new Error(`Stale batch lock held by dead pid ${observed.pid} at ${lockFile}; remove ${lockFile} manually and retry`)
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for batch lock ${lockFile} (held by live pid ${observed.pid})`)
    await sleep(50)
  }

  try {
    return await fn(ownsLock)
  } finally {
    if (ownsLock()) {
      fs.rmSync(lockFile, { force: true })
    }
  }
}

async function resolveBatchId(
  dir: string,
  batchIdFile: string,
  explicitBatchId: string | undefined,
  label: string | undefined,
  dryRun: boolean,
  base: string,
  headers: Record<string, string>,
): Promise<{ batchId: string; reused: boolean }> {
  if (explicitBatchId) return { batchId: explicitBatchId, reused: false }
  const lockFile = path.join(dir, '.tp-batch-id.lock')
  return withBatchLock(lockFile, async (ownsLock) => {
    if (fs.existsSync(batchIdFile)) {
      const saved = fs.readFileSync(batchIdFile, 'utf8').trim()
      if (saved) return { batchId: saved, reused: true }
    }
    const res = await fetch(`${base}/v1/bench/batches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ label, dryRun }),
    })
    if (!res.ok) throw new Error(`could not start a batch: ${res.status} ${await res.text()}`)
    const batchId = ((await res.json()) as { data: { id: string } }).data.id
    if (!ownsLock()) {
      throw new Error(`Lost batch lock ownership before saving ${batchIdFile}`)
    }
    const tmpFile = `${batchIdFile}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmpFile, `${batchId}\n`)
    fs.renameSync(tmpFile, batchIdFile)
    return { batchId, reused: false }
  })
}

async function main() {
  const dir = arg('dir')
  const key = process.env.BENCH_API_KEY
  const base = (arg('url') ?? process.env.BENCH_API_URL ?? 'http://localhost:3187').replace(/\/$/, '')
  const backfill = process.argv.includes('--backfill')
  if (!dir || !key || (!arg('batch') && !arg('batch-id'))) {
    console.error('usage: BENCH_API_KEY=... bench-ingest --dir <folder> (--batch <label> | --batch-id <id>) [--url <api>] [--dry] [--backfill]')
    process.exit(2)
  }
  const headers = { 'X-API-Key': key, 'Content-Type': 'application/json' }
  const batchIdFile = arg('batch-id-file') ?? path.join(dir, '.tp-batch-id')

  const { batchId, reused } = await resolveBatchId(
    dir,
    batchIdFile,
    arg('batch-id'),
    arg('batch'),
    process.argv.includes('--dry'),
    base,
    headers,
  )
  console.log(`batch ${batchId}${reused ? ' (reused)' : ''}${backfill ? ' [backfill]' : ''}`)

  const counts: Record<string, number> = {}
  const importedRuns: Record<string, { id: string; status: string; sha256: string }> = {}
  const candidates = fs.readdirSync(dir).filter((x) => !isIgnoredResultJson(x) && x.endsWith('.json')).sort()

  for (const f of candidates) {
    const expected = isExpectedRunFile(f)
    let raw: string
    let body: unknown
    try {
      raw = fs.readFileSync(path.join(dir, f), 'utf8')
      body = JSON.parse(raw)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      counts.bad = (counts.bad ?? 0) + 1
      console.error(`bad       ${f} (read/parse failed: ${msg})`)
      continue
    }
    if ((body as { schema?: string })?.schema !== 'tamma-benchmark-run/2') {
      if (expected) {
        counts.bad = (counts.bad ?? 0) + 1
        console.error(`bad       ${f} (expected schema tamma-benchmark-run/2, got ${String((body as { schema?: unknown })?.schema ?? 'missing')})`)
      }
      continue
    }
    let res: Response
    try {
      res = await fetch(`${base}/v1/bench/batches/${batchId}/runs`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      counts.refused = (counts.refused ?? 0) + 1
      console.log(`${'refused'.padEnd(9)} ${f} (request failed: ${msg})`)
      continue
    }

    let rawResp = ''
    let bodyReadErr: string | null = null
    try {
      rawResp = await res.text()
    } catch (e) {
      bodyReadErr = e instanceof Error ? e.message : String(e)
    }

    let out: { data?: { id?: string; status?: string }; error?: string } = {}
    if (!bodyReadErr && rawResp) {
      try {
        const parsed: unknown = JSON.parse(rawResp)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out = parsed as typeof out
        }
      } catch {
        out = {}
      }
    }

    const validOk =
      res.ok &&
      !bodyReadErr &&
      typeof out.data?.id === 'string' &&
      typeof out.data?.status === 'string'
    const status = validOk ? out.data!.status! : 'refused'
    counts[status] = (counts[status] ?? 0) + 1
    if (validOk) {
      importedRuns[f] = {
        id: out.data!.id!,
        status: out.data!.status!,
        sha256: createHash('sha256').update(raw).digest('hex'),
      }
    }
    const errText = bodyReadErr
      ? `response body read failed: ${bodyReadErr}`
      : (typeof out.error === 'string' ? out.error : undefined) ??
        (rawResp.trim().slice(0, 300) || (res.ok ? 'invalid response JSON' : ''))
    console.log(`${status.padEnd(9)} ${f}${validOk ? '' : ` (${res.status}: ${errText})`}`)
  }
  console.log(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'no results files found')
  if (counts.refused || counts.bad) process.exit(1)
  if (Object.keys(importedRuns).length > 0) {
    const markerFile = path.join(dir, '.tp-imported.json')
    const tmpMarker = `${markerFile}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(
      tmpMarker,
      JSON.stringify({ batch_id: batchId, imported_at: new Date().toISOString(), runs: importedRuns }, null, 2) + '\n',
    )
    fs.renameSync(tmpMarker, markerFile)
  } else if (process.argv.includes('--require-runs')) {
    console.error(`no tamma-benchmark-run/2 files found in ${dir}`)
    process.exit(1)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  })
}
