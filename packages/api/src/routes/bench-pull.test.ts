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

it('pulls every core kit task version under a URL prefix and rejects a modified ticket', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-pull-'))
  let tamperGridcalc = false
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
    const payload = tamperGridcalc && found.task === 'gridcalc-sort' ? { ...found, ticket: found.ticket + 'altered' } : found
    res.end(JSON.stringify(payload))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const cli = fileURLToPath(new URL('../../../../benchmark/bin/bench.mjs', import.meta.url))
    const pull = (ref: string, dest: string) => promisify(execFile)(process.execPath, [cli, 'pull', ref, dest], {
      cwd: dir, env: { BENCH_API_URL: `http://127.0.0.1:${address.port}/api`, BENCH_API_KEY: 'fixture' },
    })
    for (const name of ['tabby-currency', 'gridcalc-sort', 'roombook-move']) {
      const task = FROZEN_TASKS.find((t) => t.task === name)!
      await pull(`${task.task}@${task.version}`, name)
      expect(await readFile(path.join(dir, name, 'ticket.md'), 'utf8')).toBe(task.ticket)
      expect(await readFile(path.join(dir, name, 'starter.zip'))).toEqual(Buffer.from(task.archive, 'base64'))
    }
    await expect(pull(`gridcalc-sort@${bundle.version}`, 'gridcalc-sort')).rejects.toThrow()
    tamperGridcalc = true
    await expect(pull(`gridcalc-sort@${bundle.version}`, 'bad')).rejects.toThrow(/integrity check failed/)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
