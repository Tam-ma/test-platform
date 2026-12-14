#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

async function main() {
  const [command, reference, destination, ...extra] = process.argv.slice(2)
  const match = /^([a-z0-9-]+)@([a-f0-9]{64})$/.exec(reference || '')
  if (command !== 'pull' || !match || extra.length || destination === '' || destination?.startsWith('-')) throw new Error('Usage: bench pull TASK@VERSION [new-directory]')
  const [, task, version] = match
  const key = process.env.BENCH_API_KEY
  if (!key) throw new Error('Set BENCH_API_KEY to a key with bench:pull')
  const url = new URL(process.env.BENCH_API_URL || 'http://localhost:3187')
  url.pathname = url.pathname.replace(/\/+$/, '') + `/v1/bench/tasks/${task}/${version}`
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Remote API URLs require HTTPS')
  }
  const response = await fetch(url, { headers: { 'X-API-Key': key }, redirect: 'error', signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`Task pull failed (HTTP ${response.status})`)
  const data = await response.json()
  if (!data || ['task', 'version', 'ticket', 'sha256', 'archive'].some(field => typeof data[field] !== 'string')) {
    throw new Error('Invalid task response')
  }
  const archive = Buffer.from(data.archive, 'base64')
  const checksum = createHash('sha256').update(archive).digest('hex')
  const ticketHash = createHash('sha256').update(data.ticket).digest('hex')
  const identity = createHash('sha256').update(JSON.stringify([task, ticketHash, checksum])).digest('hex')
  if (identity !== version || checksum !== data.sha256 || data.task !== task || data.version !== version) {
    throw new Error('Task integrity check failed')
  }
  const dir = destination || reference
  await mkdir(dir)
  try {
    await writeFile(path.join(dir, 'ticket.md'), data.ticket)
    await writeFile(path.join(dir, 'starter.zip'), archive)
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ task, version, sha256: checksum }, null, 2))
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  console.log(`Verified ${reference} in ${dir}`)
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
