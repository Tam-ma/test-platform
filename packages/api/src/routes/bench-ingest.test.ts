import { it, expect } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { nanoid } from 'nanoid'
import { createTestDb } from '../test-utils/db'
import { organizations, users } from '../db/schema'
import { APIKeyService } from '../services/api-key.service'
import { FROZEN_TASKS } from '../services/bench/tasks'
import { v1Routes } from './v1.routes'

it('persists .tp-batch-id so re-running bench-ingest with --batch reports unchanged and writes .tp-imported.json', async () => {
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

  const dir = await mkdtemp(path.join(tmpdir(), 'bench-ingest-cli-'))
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing port')

    const tabby = FROZEN_TASKS.find((t) => t.task === 'tabby-currency')!
    const runFile = {
      schema: 'tamma-benchmark-run/2',
      run_id: 's1__orch-test__task-tabby-currency__run-1',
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
    await writeFile(path.join(dir, 'run1.json'), JSON.stringify(runFile))

    const apiDir = fileURLToPath(new URL('../..', import.meta.url))
    const tsxBin = path.join(apiDir, 'node_modules', '.bin', 'tsx')
    const script = path.join(apiDir, 'src', 'cli', 'bench-ingest.ts')
    const runIngest = () =>
      promisify(execFile)(tsxBin, [script, '--dir', dir, '--batch', 'local-retry-test', '--url', `http://127.0.0.1:${addr.port}`, '--require-runs'], {
        cwd: apiDir,
        env: { ...process.env, BENCH_API_KEY: plainKey },
      })

    const first = await runIngest()
    expect(first.stdout).toContain('1 new')
    const batchId = (await readFile(path.join(dir, '.tp-batch-id'), 'utf8')).trim()
    expect(batchId.length).toBeGreaterThan(5)

    const second = await runIngest()
    expect(second.stdout).toContain(`batch ${batchId} (reused)`)
    expect(second.stdout).toContain('1 unchanged')

    const marker = JSON.parse(await readFile(path.join(dir, '.tp-imported.json'), 'utf8'))
    expect(marker.batch_id).toBe(batchId)
    expect(marker.runs['run1.json']?.status).toBe('unchanged')
  } finally {
    server.close()
    h.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)
