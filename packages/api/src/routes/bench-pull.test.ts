import { it, expect } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import bundle from '../services/bench/tasks/gridcalc-sort.json'

it('pulls the frozen version under a URL prefix and rejects a modified ticket', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-pull-'))
  let ticket = bundle.ticket
  const server = createServer((req, res) => {
    if (req.url !== `/api/v1/bench/tasks/gridcalc-sort/${bundle.version}` || req.headers['x-api-key'] !== 'fixture') {
      res.writeHead(403).end()
      return
    }
    res.end(JSON.stringify({ ...bundle, ticket }))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const cli = fileURLToPath(new URL('../../../../benchmark/bin/bench.mjs', import.meta.url))
    const pull = (dest: string) => promisify(execFile)(process.execPath, [cli, 'pull', `gridcalc-sort@${bundle.version}`, dest], {
      cwd: dir, env: { BENCH_API_URL: `http://127.0.0.1:${address.port}/api`, BENCH_API_KEY: 'fixture' },
    })
    await pull('ok')
    expect(await readFile(path.join(dir, 'ok/ticket.md'), 'utf8')).toBe(ticket)
    expect(await readFile(path.join(dir, 'ok/starter.zip'))).toEqual(Buffer.from(bundle.archive, 'base64'))
    await expect(pull('ok')).rejects.toThrow()
    ticket += 'altered'
    await expect(pull('bad')).rejects.toThrow(/integrity check failed/)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
