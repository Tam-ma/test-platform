/**
 * Push a folder of the kit's results files to the platform (B2.4).
 *
 *   BENCH_API_KEY=ak_... npx tsx src/cli/bench-ingest.ts --dir <results folder> --batch <label> [--url http://localhost:3187] [--dry]
 *   ... --batch-id <id>   add to an existing batch instead of starting one
 *
 * When called with `--batch <label>`, the created batch ID is persisted to `<dir>/.tp-batch-id`
 * (or `--batch-id-file <path>`) and reused on subsequent runs so re-importing the same folder
 * reports `unchanged` instead of creating duplicate batches. On a clean import of one or more
 * v2 run files, `<dir>/.tp-imported.json` records each imported file's SHA-256 and batch ID.
 *
 * Reads every `*.json` with schema tamma-benchmark-run/2 (other files are skipped) and reports
 * what was new, replaced, unchanged or refused. The platform redacts each file before storing it.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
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

  let batchId = arg('batch-id')
  let reused = false
  if (!batchId && fs.existsSync(batchIdFile)) {
    const saved = fs.readFileSync(batchIdFile, 'utf8').trim()
    if (saved) {
      batchId = saved
      reused = true
    }
  }
  if (!batchId) {
    const res = await fetch(`${base}/v1/bench/batches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ label: arg('batch'), dryRun: process.argv.includes('--dry') }),
    })
    if (!res.ok) throw new Error(`could not start a batch: ${res.status} ${await res.text()}`)
    batchId = ((await res.json()) as { data: { id: string } }).data.id
    fs.writeFileSync(batchIdFile, `${batchId}\n`)
  }
  console.log(`batch ${batchId}${reused ? ' (reused)' : ''}`)

  const counts: Record<string, number> = {}
  const importedRuns: Record<string, { id: string; status: string; sha256: string }> = {}
  for (const f of fs.readdirSync(dir).filter((x) => !x.startsWith('.') && x.endsWith('.json')).sort()) {
    let raw: string
    let body: unknown
    try {
      raw = fs.readFileSync(path.join(dir, f), 'utf8')
      body = JSON.parse(raw)
    } catch {
      continue
    }
    if ((body as { schema?: string })?.schema !== 'tamma-benchmark-run/2') continue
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
  if (counts.refused) process.exit(1)
  if (Object.keys(importedRuns).length > 0) {
    fs.writeFileSync(
      path.join(dir, '.tp-imported.json'),
      JSON.stringify({ batch_id: batchId, imported_at: new Date().toISOString(), runs: importedRuns }, null, 2) + '\n',
    )
  } else if (process.argv.includes('--require-runs')) {
    console.error(`no tamma-benchmark-run/2 files found in ${dir}`)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
