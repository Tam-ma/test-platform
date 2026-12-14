/**
 * /v1/bench — results from the agent benchmark kit. Mounted under v1Routes, so every request is
 * already authenticated by API key and scoped to the key's organization.
 *
 *   POST /v1/bench/batches            bench:ingest  start a batch
 *   POST /v1/bench/batches/:id/runs   bench:ingest  add one run (one kit results file)
 *   GET  /v1/bench/batches            bench:read    the organization's batches
 *   GET  /v1/bench/batches/:id/runs   bench:read    the runs in a batch
 */
import { Hono, type Context } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { requireScope } from '../middleware/auth.middleware'
import gridcalc from '../services/bench/tasks/gridcalc-sort.json'
import { compareRuns } from '../services/bench/compare'
import { BenchIngestService, IngestError } from '../services/bench/ingest.service'
import type { HonoContext } from '../index'

const benchRoutes = new Hono<HonoContext>()

const service = (c: Context<HonoContext>) => new BenchIngestService(c.get('db'), c.env?.BENCH_RAW)

const batchBody = z.object({
  label: z.string().max(200).optional(),
  dryRun: z.boolean().optional(),
  kitCommit: z.string().max(80).optional(),
  driver: z.string().max(80).optional(),
  policyHash: z.string().max(128).optional(),
})

benchRoutes.get('/tasks/:task/:version', requireScope('bench:pull'), (c) => {
  if (c.req.param('task') !== gridcalc.task || c.req.param('version') !== gridcalc.version) {
    return c.json({ error: 'Task version not found' }, 404)
  }
  c.header('Cache-Control', 'private, no-store')
  return c.json(gridcalc)
})

benchRoutes.post('/batches', requireScope('bench:ingest'), zValidator('json', batchBody), async (c) => {
  const batch = await service(c).createBatch(c.get('activeOrgId')!, c.req.valid('json'))
  return c.json({ data: batch }, 201)
})

benchRoutes.get('/batches', requireScope('bench:read'), async (c) => {
  return c.json({ data: await service(c).listBatches(c.get('activeOrgId')!) })
})

benchRoutes.post('/batches/:id/runs', requireScope('bench:ingest'), async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Body must be JSON' }, 400)
  }
  try {
    const out = await service(c).ingestRun(c.get('activeOrgId')!, c.req.param('id'), body)
    return c.json({ data: out }, out.status === 'new' ? 201 : 200)
  } catch (e) {
    if (e instanceof IngestError) return c.json({ error: e.message, issues: e.issues }, e.status)
    throw e
  }
})

benchRoutes.get('/batches/:id/runs', requireScope('bench:read'), async (c) => {
  try {
    return c.json({ data: await service(c).listRuns(c.get('activeOrgId')!, c.req.param('id')) })
  } catch (e) {
    if (e instanceof IngestError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

benchRoutes.get('/batches/:id/comparison', requireScope('bench:read'), async (c) => {
  try {
    const runs = await service(c).listRuns(c.get('activeOrgId')!, c.req.param('id'))
    const { agent, setup, model, task, agentVersion } = c.req.query()
    const selected = runs.filter(r =>
      (!agent || r.modelProvider === agent) && (!setup || r.setupId === setup) &&
      (!model || r.modelId === model) && (!task || r.taskId === task) &&
      (!agentVersion || r.agentVersion === agentVersion))
    return c.json({ data: compareRuns(selected) })
  } catch (e) {
    if (e instanceof IngestError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

export { benchRoutes }
