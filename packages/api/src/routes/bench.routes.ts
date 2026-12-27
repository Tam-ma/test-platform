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
import { createHash } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { benchmarkResults, benchmarkRuns, judgeReviews, runChecks, runEvents, runMedia, runRoleUsage } from '../db/schema'
import { z } from 'zod'
import { requireScope } from '../middleware/auth.middleware'
import { getFrozenTask } from '../services/bench/tasks'
import { compareRuns, isSelfJudged, taskDescriptionOf } from '../services/bench/compare'
import { BenchIngestService, IngestError } from '../services/bench/ingest.service'
import type { HonoContext } from '../index'

const benchRoutes = new Hono<HonoContext>()

const service = (c: Context<HonoContext>) =>
  new BenchIngestService(c.get('db'), c.env?.BENCH_RAW, c.env?.BENCH_ALLOW_OFFICIAL_TAMMA === '1')

const batchBody = z.object({
  label: z.string().max(200).optional(),
  dryRun: z.boolean().optional(),
  kitCommit: z.string().max(80).optional(),
  driver: z.string().max(80).optional(),
  policyHash: z.string().max(128).optional(),
})

benchRoutes.get('/tasks/:task/:version', requireScope('bench:pull'), (c) => {
  const bundle = getFrozenTask(c.req.param('task'), c.req.param('version'))
  if (!bundle) {
    return c.json({ error: 'Task version not found' }, 404)
  }
  c.header('Cache-Control', 'private, no-store')
  return c.json(bundle)
})

benchRoutes.post('/batches', requireScope('bench:ingest'), zValidator('json', batchBody), async (c) => {
  const batch = await service(c).createBatch(c.get('activeOrgId')!, c.req.valid('json'))
  return c.json({ data: batch }, 201)
})

benchRoutes.get('/batches', requireScope('bench:read'), async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json({ data: await service(c).listBatches(c.get('activeOrgId')!) })
})

const SQL_IDENT = '[A-Za-z_][A-Za-z0-9_]*'
const IDENT_TOKEN = `(?:${SQL_IDENT}|"${SQL_IDENT}")`
const QUALIFIED_IDENT = `(?:${IDENT_TOKEN}\\.)?${IDENT_TOKEN}`
const SCHEMA_DRIFT_RE = new RegExp(
  `^(?:D1_ERROR:\\s*)?(table ${IDENT_TOKEN} has no column named ${IDENT_TOKEN}|no such (?:column|table): ${QUALIFIED_IDENT})(?:\\s+-\\s+should this be a string literal in single-quotes\\?)?(?:\\s+at offset \\d+)?(?::\\s*SQLITE_ERROR)?$`,
  'i',
)

export function schemaDriftMessage(e: unknown): string | null {
  // Inspect only underlying D1/SQLite diagnostics (innermost cause outward), never Drizzle's
  // outer "Failed query: ... params: [...]" wrapper message which can echo bound parameters.
  const chain: unknown[] = []
  const seen = new Set<unknown>()
  let cur: unknown = e
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur)
    chain.push(cur)
    cur = (cur as { cause?: unknown }).cause
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i] as { name?: unknown; message?: unknown; query?: unknown; params?: unknown }
    if (
      node.name === 'DrizzleQueryError' ||
      (typeof node.query === 'string' && Array.isArray(node.params))
    ) {
      continue
    }
    const msg = typeof node.message === 'string' ? node.message.trim() : ''
    if (!msg || msg.startsWith('Failed query:')) continue
    const match = msg.match(SCHEMA_DRIFT_RE)
    if (match) {
      return `Database schema is behind the API code (${match[1]}). Apply pending D1 migrations with \`wrangler d1 migrations apply\`.`
    }
  }
  return null
}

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
    const drift = schemaDriftMessage(e)
    if (drift) return c.json({ error: drift }, 503)
    throw e
  }
})

benchRoutes.get('/batches/:id/runs', requireScope('bench:read'), async (c) => {
  try {
    c.header('Cache-Control', 'private, no-store')
    return c.json({ data: await service(c).listRuns(c.get('activeOrgId')!, c.req.param('id')) })
  } catch (e) {
    if (e instanceof IngestError) return c.json({ error: e.message }, e.status)
    const drift = schemaDriftMessage(e)
    if (drift) return c.json({ error: drift }, 503)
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
    // Runs whose leak audit failed (the kit's `machine_leaks`, stored as a failed machine_leak check).
    const batchIds = [...new Set(selected.map(r => r.runId))]
    const leaked = batchIds.length
      ? new Set((await c.get('db').select({ id: runChecks.benchmarkResultId }).from(runChecks)
        .innerJoin(benchmarkResults, eq(runChecks.benchmarkResultId, benchmarkResults.id))
        .where(and(inArray(benchmarkResults.runId, batchIds), eq(runChecks.kind, 'machine_leak'), eq(runChecks.pass, false)))).map(x => x.id))
      : new Set<string>()
    const selectedIds = selected.map(r => r.id)
    // Chunk IN(...) queries below D1's 100-bind-parameter limit.
    const CHUNK = 90
    const roleUsage: Array<typeof runRoleUsage.$inferSelect> = []
    const judges: Array<typeof judgeReviews.$inferSelect> = []
    for (let i = 0; i < selectedIds.length; i += CHUNK) {
      const slice = selectedIds.slice(i, i + CHUNK)
      const [ru, jr] = await Promise.all([
        c.get('db').select().from(runRoleUsage).where(inArray(runRoleUsage.benchmarkResultId, slice)),
        c.get('db').select().from(judgeReviews).where(inArray(judgeReviews.benchmarkResultId, slice)),
      ])
      roleUsage.push(...ru)
      judges.push(...jr)
    }
    c.header('Cache-Control', 'private, no-store')
    return c.json({ data: compareRuns(selected, leaked, roleUsage, judges) })
  } catch (e) {
    if (e instanceof IngestError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

/** Full detail for a single run: checks, role usage, events, and complete judge verdicts. */
benchRoutes.get('/batches/:id/runs/:resultId', requireScope('bench:read'), async (c) => {
  try {
    const orgId = c.get('activeOrgId')!
    const batchId = c.req.param('id')
    const resultId = c.req.param('resultId')
    const batch = await service(c).getBatch(orgId, batchId)
    if (!batch) return c.json({ error: 'Batch not found' }, 404)
    const [run] = await c.get('db').select().from(benchmarkResults)
      .where(and(eq(benchmarkResults.id, resultId), eq(benchmarkResults.runId, batchId)))
    if (!run) return c.json({ error: 'Run not found' }, 404)
    const [checks, roleUsage, events, rawJudges] = await Promise.all([
      c.get('db').select().from(runChecks).where(eq(runChecks.benchmarkResultId, run.id)),
      c.get('db').select().from(runRoleUsage).where(eq(runRoleUsage.benchmarkResultId, run.id)),
      c.get('db').select().from(runEvents).where(eq(runEvents.benchmarkResultId, run.id)),
      c.get('db').select().from(judgeReviews).where(eq(judgeReviews.benchmarkResultId, run.id)),
    ])
    // Judges evaluate correctness of the work, not speed; compare against checks correctness (`compiles`).
    const checksCorrect = run.compiles === true
    const judges = rawJudges.map((j) => ({
      ...j,
      quality: typeof j.score === 'number' ? j.score / 100 : null,
      scores: j.criticalIssues ? (() => { try { return JSON.parse(j.criticalIssues) } catch { return null } })() : null,
      selfJudged: isSelfJudged(run.modelId, j.judgeModel),
      disagreesWithChecks: run.compiles !== null && j.status === 'judged' && j.taskDone !== null ? j.taskDone !== checksCorrect : null,
    }))
    c.header('Cache-Control', 'private, no-store')
    return c.json({
      data: {
        run: { ...run, taskDescription: taskDescriptionOf(run.taskId) },
        checks,
        roleUsage,
        events,
        judges,
        checkJudgeDisagreement: judges.some((j) => j.disagreesWithChecks === true),
      },
    })
  } catch (e) {
    if (e instanceof IngestError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const artifactRoute = '/batches/:id/runs/:result/artifacts/:kind'
const artifactTypes = new Map([['diff', 'application/octet-stream'], ['timeline', 'application/x-ndjson'], ['video', 'video/quicktime']])

async function artifactKey(c: Context<HonoContext>) {
  const { id, result, kind } = c.req.param()
  if (!artifactTypes.has(kind)) return null
  const org = c.get('activeOrgId')!
  const rows = await c.get('db').select({ runKey: benchmarkResults.runKey }).from(benchmarkResults)
    .innerJoin(benchmarkRuns, eq(benchmarkResults.runId, benchmarkRuns.id))
    .where(and(eq(benchmarkResults.id, result), eq(benchmarkRuns.id, id), eq(benchmarkRuns.organizationId, org)))
  return rows[0]?.runKey ? `artifacts/${org}/${id}/${encodeURIComponent(rows[0].runKey)}/${kind}` : null
}

benchRoutes.put(artifactRoute, requireScope('bench:ingest'), async c => {
  const key = await artifactKey(c)
  if (!key) return c.json({ error: 'Run or artifact not found' }, 404)
  const bucket = c.env?.BENCH_RAW
  if (!bucket) return c.json({ error: 'Artifact storage unavailable' }, 503)
  const sha256 = c.req.header('X-Content-SHA256') ?? ''
  if (!/^[a-f0-9]{64}$/.test(sha256)) return c.json({ error: 'Expected SHA-256 hex digest' }, 400)
  const length = c.req.header('Content-Length')
  if (!length || !/^\d+$/.test(length)) return c.json({ error: 'Content-Length required' }, 411)
  const size = Number(length)
  const kind = c.req.param('kind')
  const largeVideo = kind === 'video' && size > 16 * 1024 * 1024
  if (size > (kind === 'video' ? 96 : 16) * 1024 * 1024) return c.json({ error: 'Artifact too large' }, 413)
  let saved: R2Object | null
  if (largeVideo) {
    const stream = c.req.raw.body
    if (!stream) return c.json({ error: 'Missing video' }, 400)
    const existing = await bucket.head(key)
    const fixed = existing ? null : new FixedLengthStream(size)
    const writer = fixed?.writable.getWriter()
    let stopped = false
    let storageFailed = false
    const stop = async () => {
      stopped = true
      await Promise.all([
        fixed?.readable.cancel().catch(() => {}),
        writer?.abort().catch(() => {}),
      ])
    }
    // A competing conditional write may finish without consuming this stream.
    // Stop feeding storage but continue validating every byte of the incoming request.
    const put = fixed ? bucket.put(key, fixed.readable, { sha256, onlyIf: new Headers({ 'If-None-Match': '*' }) })
      .then(async object => { if (!object) await stop(); return object },
        async () => { storageFailed = true; await stop(); return null }) : Promise.resolve(null)
    const hash = createHash('sha256')
    const prefix = new Uint8Array(8)
    let count = 0
    const reader = stream.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (count < 8) prefix.set(value.subarray(0, 8 - count), count)
        count += value.byteLength
        if (count > size || (count >= 8 && String.fromCharCode(...prefix.slice(4)) !== 'ftyp')) throw new Error()
        hash.update(value)
        if (writer && !stopped) await writer.write(value).catch(() => { stopped = true })
      }
      if (count !== size || hash.digest('hex') !== sha256) throw new Error()
    } catch {
      await Promise.all([stop(), reader.cancel().catch(() => {})])
      await put
      return c.json({ error: 'Invalid video bytes' }, 422)
    } finally { reader.releaseLock() }
    if (writer && !stopped) await writer.close().catch(() => {})
    saved = await put
    if (storageFailed) return c.json({ error: 'Video storage unavailable' }, 503)
  } else {
    const bytes = await c.req.arrayBuffer()
    if (bytes.byteLength !== size || (!bytes.byteLength && kind !== 'diff')) return c.json({ error: 'Invalid length' }, 400)
    if (createHash('sha256').update(new Uint8Array(bytes)).digest('hex') !== sha256) return c.json({ error: 'Checksum mismatch' }, 422)
    if (kind === 'video') {
      if (String.fromCharCode(...new Uint8Array(bytes.slice(4, 8))) !== 'ftyp') return c.json({ error: 'Expected QuickTime file' }, 422)
    } else {
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { return c.json({ error: 'Expected UTF-8 text' }, 422) }
      if (/\/(Users|home|Volumes)\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|ghp_|github_pat_)[\w-]{12,}/i.test(text)) {
        return c.json({ error: 'Remove private data before upload' }, 422)
      }
      if (kind === 'diff' && text && !text.startsWith('diff --git ')) return c.json({ error: 'Expected Git diff' }, 422)
      if (kind === 'timeline') {
        try {
          for (const line of text.trim().split('\n')) {
            const row = JSON.parse(line)
            const ui = ['ui_tool', 'ui_event'].includes(row.stage)
            const fields = ui ? 'at,name,stage' : 'at,stage'
            if (Object.keys(row).sort().join(',') !== fields || (ui && (typeof row.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,100}$/.test(row.name))) || typeof row.at !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+Z)?$/.test(row.at) || !Number.isFinite(Date.parse(row.at)) ||
                !['ui_tool', 'ui_event', 'ui_request', 'started', 'patch_applied', 'request_failed', 'invalid_patch', 'incomplete_response'].includes(row.stage)) throw new Error()
          }
        } catch { return c.json({ error: 'Invalid timeline' }, 422) }
      }
    }
    saved = await bucket.put(key, bytes, { sha256, onlyIf: new Headers({ 'If-None-Match': '*' }) })
  }
  const object = saved ?? await bucket.head(key)
  if (object?.checksums.toJSON().sha256 !== sha256) return c.json({ error: 'Artifact content conflict' }, 409)
  await c.get('db').insert(runMedia).values({
    id: c.req.param('result') + '/' + kind, benchmarkResultId: c.req.param('result'), kind,
    r2Key: key, sizeBytes: size, sha256, reviewedForPublishing: false,
  }).onConflictDoNothing()
  return c.json({ status: saved ? 'new' : 'unchanged', sha256 }, saved ? 201 : 200)
})

benchRoutes.get(artifactRoute, requireScope('bench:read'), async c => {
  const key = await artifactKey(c)
  if (!key) return c.json({ error: 'Run or artifact not found' }, 404)
  if (!c.env?.BENCH_RAW) return c.json({ error: 'Artifact storage unavailable' }, 503)
  const object = await c.env?.BENCH_RAW.get(key)
  if (!object) return c.json({ error: 'Artifact not found' }, 404)
  return c.body(object.body, 200, {
    'Content-Type': artifactTypes.get(c.req.param('kind'))!, 'Content-Disposition': 'attachment',
    'X-Content-SHA256': object.checksums.toJSON().sha256 ?? '', 'Cache-Control': 'private, no-store',
    'Content-Length': String(object.size), 'X-Content-Type-Options': 'nosniff',
  })
})

export { benchRoutes }
