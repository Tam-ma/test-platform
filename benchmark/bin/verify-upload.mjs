#!/usr/bin/env node
// Upload a graded run, replay it, then verify the result and each artifact with a read key.
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

async function main() {
  const [dir, batch, ...extra] = process.argv.slice(2)
  const write = process.env.BENCH_API_KEY
  const read = process.env.BENCH_READ_KEY
  if (!dir || !batch || !write || !read || write === read || extra.length) throw new Error('Usage: verify-upload RUN_DIR BATCH_ID with BENCH_API_KEY and BENCH_READ_KEY')
  const base = new URL(process.env.BENCH_API_URL || 'http://localhost:3187')
  if (base.search || base.hash || base.username || base.password) throw new Error('Invalid API base URL')
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) throw new Error('Remote API URLs require HTTPS')
  base.pathname = base.pathname.replace(/\/+$/, '') + '/v1/bench/batches/' + encodeURIComponent(batch) + '/runs'
  async function request(key, suffix, options = {}) {
    const response = await fetch(base.href + suffix, { ...options, redirect: 'error', signal: AbortSignal.timeout(120000),
      headers: { ...options.headers, 'X-API-Key': key } })
    if (!response.ok) throw new Error(`Benchmark API HTTP ${response.status}`)
    return response
  }
  const body = await readFile(path.join(dir, 'result.json'), 'utf8')
  const local = JSON.parse(body)
  if (typeof local.kit_checks?.pass !== 'boolean') throw new Error('Grade the run before publishing')
  const artifacts = []
  for (const [kind, file] of [['diff', 'changes.diff'], ['timeline', 'timeline.jsonl'], ['video', 'video.mov']]) {
    const source = path.join(dir, file)
    const info = await stat(source)
    if (!info.isFile() || info.size > 16 * 1024 * 1024 || (!info.size && kind !== 'diff')) throw new Error('Invalid artifact size: ' + kind)
    const bytes = await readFile(source)
    artifacts.push({ kind, bytes, digest: createHash('sha256').update(bytes).digest('hex') })
  }
  const post = async () => (await (await request(write, '', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })).json()).data
  const result = await post()
  const replay = await post()
  if (result.id !== replay.id || replay.status !== 'unchanged') throw new Error('Result replay verification failed')
  const listing = await (await request(read, '')).json()
  if (!listing.data.some(r => r.id === result.id && r.runKey === local.run_id && r.compiles === local.kit_checks.pass)) throw new Error('Result readback failed')
  for (const { kind, bytes, digest } of artifacts) {
    const suffix = '/' + encodeURIComponent(result.id) + '/artifacts/' + kind
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(write, suffix, { method: 'PUT', body: bytes,
        headers: { 'Content-Length': String(bytes.length), 'X-Content-SHA256': digest } })
      const receipt = await response.json()
      if (receipt.sha256 !== digest || !(response.status === 200 && receipt.status === 'unchanged' ||
          !attempt && response.status === 201 && receipt.status === 'new')) throw new Error('Artifact receipt mismatch')
    }
    const downloaded = await request(read, suffix)
    if (!downloaded.body || downloaded.headers.get('x-content-sha256') !== digest) throw new Error('Invalid readback headers')
    const verified = createHash('sha256')
    for await (const chunk of downloaded.body) verified.update(chunk)
    if (verified.digest('hex') !== digest) throw new Error('Artifact readback failed')
    console.log(kind, digest, 'replay and readback verified')
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1 })
