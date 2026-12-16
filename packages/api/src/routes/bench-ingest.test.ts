import { it, expect } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { nanoid } from 'nanoid'
import { createTestDb } from '../test-utils/db'
import { benchmarkRuns, organizations, users } from '../db/schema'
import { APIKeyService } from '../services/api-key.service'
import { FROZEN_TASKS } from '../services/bench/tasks'
import { v1Routes } from './v1.routes'

async function startFixtureServer() {
  const h = createTestDb()
  const app = new Hono<{ Bindings: Record<string, unknown>; Variables: Record<string, unknown> }>()
  app.use('*', async (c, next) => {
    c.set('db', h.db)
    await next()
  })
  app.route('/v1', v1Routes)

  const userId = nanoid()
  const orgId = nanoid()
  await h.db.insert(users).values({ id: userId, email: `${userId}@e.com`, passwordHash: 'x' })
  await h.db.insert(organizations).values({ id: orgId, name: 'Acme', slug: `acme-${orgId}` })
  const { plainKey } = await new APIKeyService({ db: h.db }).generateKey({
    userId,
    organizationId: orgId,
    name: 'ingest',
    scopes: ['bench:ingest', 'bench:read'],
  })

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const body = chunks.length ? Buffer.concat(chunks) : undefined
    const response = await app.request(
      `http://127.0.0.1${req.url}`,
      { method: req.method, headers: req.headers as Record<string, string>, body },
      {},
    )
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Missing port')
  return { h, server, port: addr.port, plainKey }
}

function makeRunFile(runId: string) {
  const tabby = FROZEN_TASKS.find((t) => t.task === 'tabby-currency')!
  return {
    schema: 'tamma-benchmark-run/2',
    run_id: runId,
    dry_run: false,
    driver: 'cli',
    setup: { id: 1, label: 'No playbook, Jev off' },
    orchestrator: { account: 'codex', model: 'test-model', provider: 'codex' },
    task_version: tabby.version,
    starter_sha256: tabby.sha256,
    task: { id: 'tabby-currency', slug: 'tabby-currency', version: tabby.version, starter_sha256: tabby.sha256, title: 'Tabby', request: tabby.ticket },
    started_at: '2026-12-16T06:00:00.000Z',
    ended_at: '2026-12-16T06:10:00.000Z',
    outcome: 'done',
    end_reason: 'workflow_finished',
    wall_time_s: 500,
    active_task_time_s: 500,
    time_limit_s: 1800,
    total_elapsed_s: 600,
  }
}

it('persists .tp-batch-id, serializes concurrent first imports into one batch, and fails loudly on bad result files', async () => {
  const { h, server, port, plainKey } = await startFixtureServer()
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-ingest-cli-'))
  const badDir = await mkdtemp(path.join(tmpdir(), 'bench-ingest-bad-'))
  const apiDir = fileURLToPath(new URL('../..', import.meta.url))
  const tsxBin = path.join(apiDir, 'node_modules', '.bin', 'tsx')
  const script = path.join(apiDir, 'src', 'cli', 'bench-ingest.ts')

  const runIngest = (targetDir: string, label: string) =>
    promisify(execFile)(tsxBin, [script, '--dir', targetDir, '--batch', label, '--url', `http://127.0.0.1:${port}`, '--require-runs'], {
      cwd: apiDir,
      env: { ...process.env, BENCH_API_KEY: plainKey },
    })

  try {
    // 1. Concurrent first imports against the same directory create ONLY ONE batch.
    await writeFile(path.join(dir, 's1__orch-test__task-tabby-currency__run-1.json'), JSON.stringify(makeRunFile('s1__orch-test__task-tabby-currency__run-1')))
    const [a, b] = await Promise.all([runIngest(dir, 'local-concurrent'), runIngest(dir, 'local-concurrent')])
    const batches = await h.db.select().from(benchmarkRuns)
    expect(batches).toHaveLength(1)
    const batchId = (await readFile(path.join(dir, '.tp-batch-id'), 'utf8')).trim()
    expect(batchId).toBe(batches[0].id)
    const combined = `${a.stdout}\n${b.stdout}`
    expect(combined).toContain('1 new')
    expect(combined).toContain('1 unchanged')

    // 2. Subsequent re-run reuses the batch ID and reports unchanged.
    const third = await runIngest(dir, 'local-concurrent')
    expect(third.stdout).toContain(`batch ${batchId} (reused)`)
    expect(third.stdout).toContain('1 unchanged')
    const marker = JSON.parse(await readFile(path.join(dir, '.tp-imported.json'), 'utf8'))
    expect(marker.batch_id).toBe(batchId)
    expect(marker.runs['s1__orch-test__task-tabby-currency__run-1.json']?.status).toBe('unchanged')

    // 3. Corrupt / bad expected run file fails loudly with non-zero exit and does not write .tp-imported.json.
    await writeFile(path.join(badDir, 's1__orch-good__task-tabby-currency__run-1.json'), JSON.stringify(makeRunFile('s1__orch-good__task-tabby-currency__run-1')))
    await writeFile(path.join(badDir, 's1__orch-broken__task-tabby-currency__run-2.json'), '{not-valid-json')
    await expect(runIngest(badDir, 'local-bad')).rejects.toThrow()
    expect(fs.existsSync(path.join(badDir, '.tp-imported.json'))).toBe(false)

    // 4. Item 7: Wrong-schema daemon-s<N>__*.json file is also recognized as an expected run file and fails loudly.
    const daemonBadDir = await mkdtemp(path.join(tmpdir(), 'bench-ingest-daemon-bad-'))
    try {
      await writeFile(path.join(daemonBadDir, 's1__orch-good__task-tabby-currency__run-1.json'), JSON.stringify(makeRunFile('s1__orch-good__task-tabby-currency__run-1')))
      await writeFile(path.join(daemonBadDir, 'daemon-s1__orch-x__task-tabby-currency__run-1.json'), JSON.stringify({ schema: 'wrong/1' }))
      await expect(runIngest(daemonBadDir, 'local-daemon-bad')).rejects.toThrow()
      expect(fs.existsSync(path.join(daemonBadDir, '.tp-imported.json'))).toBe(false)
    } finally {
      await rm(daemonBadDir, { recursive: true, force: true })
    }

    // 5. Item 4: Live PID lock older than 60s is NOT broken; dead PID lock IS broken cleanly.
    const lockDirTest = await mkdtemp(path.join(tmpdir(), 'bench-ingest-lock-'))
    try {
      await writeFile(path.join(lockDirTest, 's1__orch-lock__task-tabby-currency__run-1.json'), JSON.stringify(makeRunFile('s1__orch-lock__task-tabby-currency__run-1')))
      const lockPath = path.join(lockDirTest, '.tp-batch-id.lock')
      fs.mkdirSync(lockPath)
      fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-holder' }))
      const oldTime = new Date(Date.now() - 120_000)
      fs.utimesSync(lockPath, oldTime, oldTime)

      // Start importer while our live PID holds an aged lock; release and write existing batchId after 300ms.
      const pending = runIngest(lockDirTest, 'local-lock-live')
      await new Promise((r) => setTimeout(r, 300))
      expect(fs.existsSync(lockPath)).toBe(true) // live lock was NOT broken despite age > 60s
      await writeFile(path.join(lockDirTest, '.tp-batch-id'), `${batchId}\n`)
      fs.rmSync(lockPath, { recursive: true, force: true })
      const out = await pending
      expect(out.stdout).toContain(`batch ${batchId} (reused)`)
      expect(await h.db.select().from(benchmarkRuns)).toHaveLength(3) // no extra batch created for lockDirTest

      // Dead PID lock IS broken cleanly.
      const deadDir = await mkdtemp(path.join(tmpdir(), 'bench-ingest-dead-lock-'))
      try {
        await writeFile(path.join(deadDir, 's1__orch-dead__task-tabby-currency__run-1.json'), JSON.stringify(makeRunFile('s1__orch-dead__task-tabby-currency__run-1')))
        const deadLock = path.join(deadDir, '.tp-batch-id.lock')
        fs.mkdirSync(deadLock)
        fs.writeFileSync(path.join(deadLock, 'owner.json'), JSON.stringify({ pid: 999999, token: 'dead-holder' }))
        const deadOut = await runIngest(deadDir, 'local-dead-lock')
        expect(deadOut.stdout).toContain('1 new')
      } finally {
        await rm(deadDir, { recursive: true, force: true })
      }
    } finally {
      await rm(lockDirTest, { recursive: true, force: true })
    }
  } finally {
    server.close()
    h.close()
    await rm(dir, { recursive: true, force: true })
    await rm(badDir, { recursive: true, force: true })
  }
}, 30000)
