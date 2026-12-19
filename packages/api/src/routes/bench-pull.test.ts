import { it, expect } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FROZEN_TASKS, getFrozenTask } from '../services/bench/tasks'
import bundle from '../services/bench/tasks/gridcalc-sort.json'

it('pulls all eight frozen tasks under a URL prefix and rejects a modified ticket, tampered archive, or unreachable platform', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-pull-'))
  let tamperMode: 'none' | 'ticket' | 'archive' = 'none'
  const server = createServer((req, res) => {
    const match = /^\/api\/v1\/bench\/tasks\/([a-z0-9-]+)\/([a-f0-9]{64})$/.exec(req.url || '')
    if (!match || req.headers['x-api-key'] !== 'fixture') {
      res.writeHead(403).end()
      return
    }
    const found = getFrozenTask(match[1], match[2])
    if (!found) {
      res.writeHead(404).end()
      return
    }
    let payload = found
    if (tamperMode === 'ticket' && found.task === 'gridcalc-sort') {
      payload = { ...found, ticket: found.ticket + 'altered' }
    } else if (tamperMode === 'archive' && found.task === 'gridcalc-sort') {
      const bytes = Buffer.from(found.archive, 'base64')
      bytes[bytes.length - 1] ^= 0xff
      payload = { ...found, archive: bytes.toString('base64') }
    }
    res.end(JSON.stringify(payload))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const cli = fileURLToPath(new URL('../../../../benchmark/bin/bench.mjs', import.meta.url))
    const pull = (ref: string, dest: string, baseUrl = `http://127.0.0.1:${address.port}/api`) =>
      promisify(execFile)(process.execPath, [cli, 'pull', ref, dest], {
        cwd: dir,
        env: { BENCH_API_URL: baseUrl, BENCH_API_KEY: 'fixture' },
      })

    expect(FROZEN_TASKS).toHaveLength(8)
    for (const task of FROZEN_TASKS) {
      await pull(`${task.task}@${task.version}`, task.task)
      expect(await readFile(path.join(dir, task.task, 'ticket.md'), 'utf8')).toBe(task.ticket)
      expect(await readFile(path.join(dir, task.task, 'starter.zip'))).toEqual(Buffer.from(task.archive, 'base64'))
      const manifest = JSON.parse(await readFile(path.join(dir, task.task, 'manifest.json'), 'utf8'))
      expect(manifest).toEqual({ task: task.task, version: task.version, sha256: task.sha256 })
    }

    // Refuses to overwrite an existing destination directory.
    await expect(pull(`gridcalc-sort@${bundle.version}`, 'gridcalc-sort')).rejects.toThrow()

    // Rejects a tampered ticket.
    tamperMode = 'ticket'
    await expect(pull(`gridcalc-sort@${bundle.version}`, 'bad-ticket')).rejects.toThrow(/integrity check failed/)

    // Rejects a tampered archive.
    tamperMode = 'archive'
    await expect(pull(`gridcalc-sort@${bundle.version}`, 'bad-archive')).rejects.toThrow(/integrity check failed/)

    // Refuses cleanly when the platform is down / unreachable.
    tamperMode = 'none'
    server.close()
    await expect(pull(`gridcalc-sort@${bundle.version}`, 'platform-down')).rejects.toThrow()
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
