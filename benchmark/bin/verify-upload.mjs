// Upload a graded run, replay it, then verify the result and each artifact with a read key.
import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import path from 'node:path'

async function main() {
  const [dir, batch] = process.argv.slice(2)
  const write = process.env.BENCH_API_KEY
  const read = process.env.BENCH_READ_KEY
  if (!dir || !batch || !write || !read) throw new Error('Usage: verify-upload RUN_DIR BATCH_ID with BENCH_API_KEY and BENCH_READ_KEY')
  const base = new URL(process.env.BENCH_API_URL || 'http://localhost:3187')
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) throw new Error('Remote API URLs require HTTPS')
  base.pathname = base.pathname.replace(/\/+$/, '') + '/v1/bench/batches/' + encodeURIComponent(batch) + '/runs'
  async function request(key, suffix, options = {}) {
    const response = await fetch(base.href + suffix, { ...options, redirect: 'error', duplex: 'half',
      headers: { ...options.headers, 'X-API-Key': key } })
    if (!response.ok) throw new Error(`Benchmark API HTTP ${response.status}`)
    return response
  }
  const body = await readFile(path.join(dir, 'result.json'), 'utf8')
  const local = JSON.parse(body)
  if (typeof local.kit_checks?.pass !== 'boolean') throw new Error('Grade the run before publishing')
  const post = async () => (await (await request(write, '', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })).json()).data
  const result = await post()
  const replay = await post()
  if (result.id !== replay.id || replay.status !== 'unchanged') throw new Error('Result replay verification failed')
  const listing = await (await request(read, '')).json()
  if (!listing.data.some(r => r.id === result.id && r.runKey === local.run_id && r.compiles === local.kit_checks.pass)) throw new Error('Result readback failed')
  for (const [kind, file] of [['diff', 'changes.diff'], ['timeline', 'timeline.jsonl'], ['video', 'video.mov']]) {
    const source = path.join(dir, file)
    const handle = await open(source)
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream()) hash.update(chunk)
    const digest = hash.digest('hex')
    const suffix = '/' + encodeURIComponent(result.id) + '/artifacts/' + kind
    for (let attempt = 0; attempt < 2; attempt++) {
      const upload = await open(source)
      try {
        const response = await request(write, suffix, { method: 'PUT', body: upload.createReadStream(),
          headers: { 'Content-Length': String((await upload.stat()).size), 'X-Content-SHA256': digest } })
        const status = (await response.json()).status
        if (attempt && status !== 'unchanged') throw new Error('Artifact replay verification failed')
      } finally { await upload.close() }
    }
    const downloaded = await request(read, suffix)
    const verified = createHash('sha256')
    for await (const chunk of downloaded.body) verified.update(chunk)
    if (verified.digest('hex') !== digest) throw new Error('Artifact readback failed')
    console.log(kind, digest, 'replay and readback verified')
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1 })
