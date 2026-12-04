/**
 * Push a folder of the kit's results files to the platform (B2.4).
 *
 *   BENCH_API_KEY=ak_... npx tsx src/cli/bench-ingest.ts --dir <results folder> --batch <label> [--url http://localhost:3187] [--dry]
 *   ... --batch-id <id>   add to an existing batch instead of starting one
 *
 * Reads every `*.json` with schema tamma-benchmark-run/2 (other files are skipped) and reports
 * what was new, replaced, unchanged or refused. The platform redacts each file before storing it.
 */
import fs from 'node:fs'
import path from 'node:path'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

async function main() {
  const dir = arg('dir')
  const key = process.env.BENCH_API_KEY
  const base = (arg('url') ?? 'http://localhost:3187').replace(/\/$/, '')
  if (!dir || !key || (!arg('batch') && !arg('batch-id'))) {
    console.error('usage: BENCH_API_KEY=... bench-ingest --dir <folder> (--batch <label> | --batch-id <id>) [--url <api>] [--dry]')
    process.exit(2)
  }
  const headers = { 'X-API-Key': key, 'Content-Type': 'application/json' }

  let batchId = arg('batch-id')
  if (!batchId) {
    const res = await fetch(`${base}/v1/bench/batches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ label: arg('batch'), dryRun: process.argv.includes('--dry') }),
    })
    if (!res.ok) throw new Error(`could not start a batch: ${res.status} ${await res.text()}`)
    batchId = ((await res.json()) as { data: { id: string } }).data.id
    console.log(`batch ${batchId}`)
  }

  const counts: Record<string, number> = {}
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    let body: unknown
    try {
      body = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    } catch {
      continue
    }
    if ((body as { schema?: string })?.schema !== 'tamma-benchmark-run/2') continue
    const res = await fetch(`${base}/v1/bench/batches/${batchId}/runs`, { method: 'POST', headers, body: JSON.stringify(body) })
    const out = (await res.json().catch(() => ({}))) as { data?: { status: string }; error?: string }
    const status = res.ok ? out.data!.status : 'refused'
    counts[status] = (counts[status] ?? 0) + 1
    console.log(`${status.padEnd(9)} ${f}${res.ok ? '' : ` (${res.status}: ${out.error ?? ''})`}`)
  }
  console.log(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'no results files found')
  if (counts.refused) process.exit(1)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
