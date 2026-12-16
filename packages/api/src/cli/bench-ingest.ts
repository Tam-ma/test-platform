/**
 * Push a folder of the kit's results files to the platform (B2.4).
 *
 *   BENCH_API_KEY=ak_... npx tsx src/cli/bench-ingest.ts --dir <results folder> --batch <label> [--url http://localhost:3187] [--dry]
 *   ... --batch-id <id>   add to an existing batch instead of starting one
 *
 * When called with `--batch <label>`, batch creation is serialized per directory via a PID-owned
 * atomic mkdir lock and the created batch ID is persisted to `<dir>/.tp-batch-id` (or
 * `--batch-id-file`) so concurrent or repeated imports reuse the same batch ID and report
 * `unchanged`. A live owner's lock is never broken regardless of age; only a dead PID's lock is
 * reclaimed, and lock ownership is re-verified before writing `.tp-batch-id`.
 *
 * Expected run files (`s<N>__*.json`, `daemon-s<N>__*.json`, `result.json`) that fail to read,
 * parse, or carry schema `tamma-benchmark-run/2` are reported loudly and cause a non-zero exit
 * without writing `<dir>/.tp-imported.json`.
 */
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isExpectedRunFile, isIgnoredResultJson } from '../services/bench/run-file'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

async function withDirLock<T>(lockDir: string, fn: (ownsLock: () => boolean) => Promise<T>): Promise<T> {
  const ownerFile = path.join(lockDir, 'owner.json')
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`
  const ownsLock = (): boolean => {
    try {
      const data = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as { pid?: number; token?: string }
      return data.pid === process.pid && data.token === token
    } catch {
      return false
    }
  }

  const deadline = Date.now() + 120_000
  while (true) {
    try {
      fs.mkdirSync(lockDir)
      const tmpOwner = `${ownerFile}.tmp-${process.pid}`
      fs.writeFileSync(tmpOwner, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }))
      fs.renameSync(tmpOwner, ownerFile)
      break
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw e
      let canReclaim = false
      try {
        if (fs.existsSync(ownerFile)) {
          const data = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as { pid?: number }
          if (typeof data.pid === 'number' && !pidAlive(data.pid)) {
            canReclaim = true
          }
        } else {
          // Process crashed between mkdirSync and writing owner.json; give it a brief grace window.
          const st = fs.statSync(lockDir)
          if (Date.now() - st.mtimeMs > 5_000) canReclaim = true
        }
      } catch {
        // Re-check on next tick if lock vanished or is mid-write.
      }
      if (canReclaim) {
        fs.rmSync(lockDir, { recursive: true, force: true })
        continue
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for batch lock ${lockDir}`)
      await sleep(50)
    }
  }
  try {
    return await fn(ownsLock)
  } finally {
    if (ownsLock()) {
      fs.rmSync(lockDir, { recursive: true, force: true })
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
  const lockDir = path.join(dir, '.tp-batch-id.lock')
  return withDirLock(lockDir, async (ownsLock) => {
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
  if (!dir || !key || (!arg('batch') && !arg('batch-id'))) {
    console.error('usage: BENCH_API_KEY=... bench-ingest --dir <folder> (--batch <label> | --batch-id <id>) [--url <api>] [--dry]')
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
  console.log(`batch ${batchId}${reused ? ' (reused)' : ''}`)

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
    const res = await fetch(`${base}/v1/bench/batches/${batchId}/runs`, { method: 'POST', headers, body: JSON.stringify(body) })
    const out = (await res.json().catch(() => ({}))) as { data?: { id: string; status: string }; error?: string }
    const status = res.ok ? out.data!.status : 'refused'
    counts[status] = (counts[status] ?? 0) + 1
    if (res.ok && out.data) {
      importedRuns[f] = {
        id: out.data.id,
        status: out.data.status,
        sha256: createHash('sha256').update(raw).digest('hex'),
      }
    }
    console.log(`${status.padEnd(9)} ${f}${res.ok ? '' : ` (${res.status}: ${out.error ?? ''})`}`)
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

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
