import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { nanoid } from 'nanoid'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { createTestDb, type TestDbHandle } from '../test-utils/db'
import {
  users,
  organizations,
  benchmarkResults,
  benchmarkRuns,
  judgeReviews,
  runChecks,
  runEvents,
  runRoleUsage,
  runMedia,
  testBank,
} from '../db/schema'
import { APIKeyService } from '../services/api-key.service'
import { FROZEN_TASKS } from '../services/bench/tasks'
import { v1Routes } from './v1.routes'

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../services/bench/fixtures')
const runFiles = fs
  .readdirSync(FIXTURES)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8')) as Record<string, any>)

let h: TestDbHandle
const stored = new Map<string, string>()

function app() {
  const a = new Hono<{ Bindings: Record<string, unknown>; Variables: Record<string, unknown> }>()
  a.use('*', async (c, next) => {
    c.set('db', h.db)
    await next()
  })
  a.route('/v1', v1Routes)
  return a
}
const env = { BENCH_RAW: { put: async (k: string, v: string) => void stored.set(k, v) } }

beforeEach(() => {
  h = createTestDb()
  stored.clear()
})
afterEach(() => h.close())

async function key(scopes: string[]) {
  const userId = nanoid()
  const orgId = nanoid()
  await h.db.insert(users).values({ id: userId, email: `${userId}@e.com`, passwordHash: 'x' })
  await h.db.insert(organizations).values({ id: orgId, name: 'Acme', slug: `acme-${orgId}` })
  const { plainKey } = await new APIKeyService({ db: h.db }).generateKey({ userId, organizationId: orgId, name: 'kit', scopes })
  return { orgId, plainKey }
}

const send = (k: string, method: string, url: string, body?: unknown) =>
  app().request(
    url,
    { method, headers: { 'X-API-Key': k, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) },
    env,
  )

async function batchWithRuns() {
  const { plainKey, orgId } = await key(['bench:ingest', 'bench:read'])
  const res = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'calibration' })
  expect(res.status).toBe(201)
  const batchId = ((await res.json()) as any).data.id as string
  const out = []
  for (const f of runFiles) {
    const r = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, f)
    out.push({ status: r.status, body: (await r.json()) as any })
  }
  return { plainKey, orgId, batchId, out }
}

/** The kit's summary.csv (one quoted column at most per row). */
function readCsv(file: string) {
  const [head, ...lines] = fs.readFileSync(file, 'utf8').trim().split('\n')
  const cols = head.split(',')
  return lines.map((line) => {
    const cells: string[] = []
    let cur = ''
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') (cur += '"'), i++
        else if (ch === '"') quoted = false
        else cur += ch
      } else if (ch === '"') quoted = true
      else if (ch === ',') cells.push(cur), (cur = '')
      else cur += ch
    }
    cells.push(cur)
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? '']))
  })
}

describe('/v1/bench ingest (B2)', () => {
  it('stores each run once, and replaces a re-scored run', async () => {
    const { plainKey, batchId, out } = await batchWithRuns()
    expect(out.map((o) => [o.status, o.body.data.status])).toEqual(runFiles.map(() => [201, 'new']))

    const again = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, runFiles[0])
    expect(((await again.json()) as any).data.status).toBe('unchanged')

    const rescored = structuredClone(runFiles[0])
    rescored.verdicts.judges.neon.quality = 5
    const rep = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, rescored)
    expect(((await rep.json()) as any).data.status).toBe('replaced')

    expect(await h.db.select().from(benchmarkResults)).toHaveLength(runFiles.length)
    const [neon] = await h.db.select().from(judgeReviews).where(eq(judgeReviews.score, 500))
    expect(neon.judgeRole).toBe('neon')
    // The old run's detail rows went with it.
    expect(await h.db.select().from(judgeReviews)).toHaveLength(runFiles.length * 2)

    const [batch] = await h.db.select().from(benchmarkRuns)
    expect(batch).toMatchObject({ totalTasks: 2, totalModels: 2, rankingId: 'rk1', appVersion: '0.1.22' })
    const tasks = await h.db.select().from(testBank)
    expect(tasks.map((t) => [t.id, t.format, t.source]).sort()).toEqual([
      ['alpha@unversioned', 'agent-ticket', 'kit-ingest'],
      ['beta@unversioned', 'agent-ticket', 'kit-ingest'],
    ])

    const list = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/runs`)
    expect(((await list.json()) as any).data).toHaveLength(runFiles.length)
  })

  it('stores no local path, account name or e-mail, in rows or in the raw copy', async () => {
    await batchWithRuns()
    const everything = JSON.stringify({
      results: await h.db.select().from(benchmarkResults),
      roles: await h.db.select().from(runRoleUsage),
      checks: await h.db.select().from(runChecks),
      events: await h.db.select().from(runEvents),
      judges: await h.db.select().from(judgeReviews),
      raw: [...stored.values()],
    })
    expect(stored.size).toBe(runFiles.length)
    for (const secret of ['/Users/', '/Applications/', 'claude-owner-main', 'codex-owner', 'claude-person', 'someone@example.com', 'account_folder', 'work_dir']) {
      expect(everything).not.toContain(secret)
    }
    const labels = (await h.db.select().from(runRoleUsage)).map((r) => r.accountLabel)
    expect(labels.every((l) => /^(claude|codex)-[0-9a-f]{6}$/.test(l ?? ''))).toBe(true)
  })

  it("matches the kit's summary.csv for the same files", async () => {
    await batchWithRuns()
    const rows = await h.db.select().from(benchmarkResults)
    const judgesRows = await h.db.select().from(judgeReviews)
    const csv = readCsv(path.join(FIXTURES, 'summary.csv'))
    expect(csv).toHaveLength(rows.length)
    const b = (v: boolean | null) => (v === null ? '' : String(v))
    for (const want of csv) {
      const got = rows.find((r) => r.runKey === want.run_id)!
      expect(got, want.run_id).toBeDefined()
      expect({
        setup: got.setupId,
        orchestrator_model: got.modelId,
        run: String(got.runIndex),
        orchestrator_said_done: b(got.saidDone),
        outcome: got.outcome,
        false_done: b(got.falseDone),
        judges_agreed_on_done: b(got.judgesAgreed),
        kit_checks_pass: b(got.compiles),
        message_to_done_s: String((got.latencyMs ?? 0) / 1000),
        ai_turns: String(got.turns),
        input_tokens: String(got.inputTokens),
        output_tokens: String(got.outputTokens),
        cost_usd_est: got.costUsd === null ? '' : String(got.costUsd / 1_000_000),
        cost_is_partial: b(got.costIsPartial),
        needed_person: String(got.neededPerson),
        distinct_roles: String(got.distinctRoles),
        single_role_run: b(got.singleRoleRun),
      }).toEqual({
        setup: want.setup,
        orchestrator_model: want.orchestrator_model,
        run: want.run,
        orchestrator_said_done: want.orchestrator_said_done,
        outcome: want.outcome,
        false_done: want.false_done,
        judges_agreed_on_done: want.judges_agreed_on_done,
        kit_checks_pass: want.kit_checks_pass,
        message_to_done_s: want.message_to_done_s,
        ai_turns: want.ai_turns,
        input_tokens: want.input_tokens,
        output_tokens: want.output_tokens,
        cost_usd_est: want.cost_usd_est,
        cost_is_partial: want.cost_is_partial,
        needed_person: want.needed_person,
        distinct_roles: want.distinct_roles,
        single_role_run: want.single_role_run,
      })
      for (const name of ['fable', 'neon']) {
        const j = judgesRows.find((x) => x.benchmarkResultId === got.id && x.judgeRole === name)!
        expect([b(j.taskDone), b(j.testsPass), String(j.score / 100)]).toEqual([
          want[`${name}_task_done`],
          want[`${name}_tests_pass`],
          want[`${name}_quality`],
        ])
      }
    }
  })

  it('compares only the selected setup and preserves incomplete costs', async () => {
    const { batchId, plainKey } = await batchWithRuns()
    const url = `/v1/bench/batches/${batchId}/comparison?setup=1`
    const response = await send(plainKey, 'GET', url)
    expect(response.status).toBe(200)
    expect(((await response.json()) as { data: unknown }).data).toEqual([expect.objectContaining({
      runs: 2, passed: 1, measuredPasses: 2, medianSeconds: 1200, knownCostUsd: 1.25, partialCost: true,
    })])
    const other = await key(['bench:read'])
    expect((await send(other.plainKey, 'GET', url)).status).toBe(404)
  })

  it('serves only the frozen runner payload to a pull key for every kit task', async () => {
    const { plainKey } = await key(['bench:pull'])
    const reader = await key(['bench:read'])
    expect((await send(plainKey, 'GET', '/v1/bench/batches')).status).toBe(403)
    expect((await send(reader.plainKey, 'GET', '/v1/bench/tasks')).status).toBe(403)

    const catalog = await send(plainKey, 'GET', '/v1/bench/tasks')
    expect(catalog.status).toBe(200)
    const listed = ((await catalog.json()) as { data: Array<{ task: string; version: string; sha256: string }> }).data
    const listedNames = listed.map((t) => t.task)
    expect(listedNames).toEqual(expect.arrayContaining(['tabby-currency', 'gridcalc-sort', 'roombook-move']))
    expect(listed).toHaveLength(FROZEN_TASKS.length)

    for (const bundle of FROZEN_TASKS) {
      const url = `/v1/bench/tasks/${bundle.task}/${bundle.version}`
      const response = await send(plainKey, 'GET', url)
      expect(response.status).toBe(200)
      const body = (await response.json()) as Record<string, string>
      expect(Object.keys(body).sort()).toEqual(['archive', 'sha256', 'task', 'ticket', 'version'])
      const archive = Buffer.from(body.archive, 'base64')
      const archiveSha = createHash('sha256').update(archive).digest('hex')
      const ticketSha = createHash('sha256').update(body.ticket).digest('hex')
      const expectedVersion = createHash('sha256').update(JSON.stringify([body.task, ticketSha, archiveSha])).digest('hex')
      expect(archiveSha).toBe(body.sha256)
      expect(expectedVersion).toBe(body.version)
      expect(body.ticket).not.toContain('clarification_answer')
      expect(archive.toString('latin1')).not.toMatch(/acceptance\.test\.mjs|\/bad\/|\/reference\//)
      expect((await send(plainKey, 'GET', url + '1')).status).toBe(404)
      expect((await send(reader.plainKey, 'GET', url)).status).toBe(403)
    }
  })

  it('stores task version, starter checksum, failing acceptance counts, structured end reason and separate timings, and reports unchanged on re-import', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'platform-v2' })
    expect(batchRes.status).toBe(201)
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id

    const tabby = FROZEN_TASKS.find((t) => t.task === 'tabby-currency')!
    const failingTimeoutRun = {
      ...structuredClone(runFiles[0]),
      run_id: 's1__orch-gpt-6.2-astra__task-tabby-currency__run-1',
      driver: 'cli',
      task_version: tabby.version,
      starter_sha256: tabby.sha256,
      task: {
        id: 'tabby-currency',
        slug: 'tabby-currency',
        version: tabby.version,
        starter_sha256: tabby.sha256,
        kind: 'feature',
        project: 'tabby',
        title: 'Tabby currency',
        request: tabby.ticket,
      },
      outcome: 'timeout',
      end_reason: 'harness_timeout',
      started_at: '2026-12-16T06:00:00.000Z',
      ended_at: '2026-12-16T06:35:00.000Z',
      wall_time_s: 1795.4,
      active_task_time_s: 1795.4,
      time_limit_s: 1800,
      total_elapsed_s: 2100,
      ceiling_minutes: 30,
      on_time_limit_minutes: 7.5,
      timing: {
        active_task_time_s: 1795.4,
        on_time_limit_s: 450,
        ceiling_s: 1800,
        time_limit_s: 1800,
        total_elapsed_s: 2100,
      },
      kit_checks: {
        pass: false,
        acceptance: { passed: 20, total: 26, failed: 6 },
        checks: [
          { id: 'merged_to_main', ok: true, detail: 'merged' },
          { id: 'acceptance_tests', ok: false, passed: 20, total: 26, detail: '20/26 pass: 6 failed' },
        ],
      },
    }

    const blockedRun = {
      ...structuredClone(failingTimeoutRun),
      run_id: 's1__orch-gpt-6.2-astra__task-tabby-currency__run-2',
      outcome: 'blocked_by_person_quota',
      end_reason: 'blocked_person_quota',
      kit_checks: {
        pass: true,
        acceptance: { passed: 26, total: 26, failed: 0 },
        checks: [{ id: 'acceptance_tests', ok: true, passed: 26, total: 26, detail: '26/26 pass' }],
      },
    }

    const first = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, failingTimeoutRun)
    expect(first.status).toBe(201)
    expect(((await first.json()) as { data: { status: string } }).data.status).toBe('new')

    const second = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, failingTimeoutRun)
    expect(second.status).toBe(200)
    expect(((await second.json()) as { data: { status: string } }).data.status).toBe('unchanged')

    const third = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, blockedRun)
    expect(third.status).toBe(201)

    const [storedFail] = await h.db
      .select()
      .from(benchmarkResults)
      .where(eq(benchmarkResults.runKey, failingTimeoutRun.run_id))
    expect(storedFail).toMatchObject({
      taskId: `tabby-currency@${tabby.version}`,
      starterSha256: tabby.sha256,
      outcome: 'timeout',
      endReason: 'harness_timeout',
      compiles: false,
      acceptancePassed: 20,
      acceptanceTotal: 26,
      latencyMs: 1795400,
      activeTaskMs: 1795400,
      timeLimitMs: 1800000,
      totalElapsedMs: 2100000,
    })

    const checks = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, storedFail.id))
    const acc = checks.find((c) => c.checkId === 'acceptance_tests')
    expect(acc).toMatchObject({ pass: false, passedCount: 20, totalCount: 26 })

    const [storedBlocked] = await h.db
      .select()
      .from(benchmarkResults)
      .where(eq(benchmarkResults.runKey, blockedRun.run_id))
    expect(storedBlocked).toMatchObject({
      endReason: 'blocked_person_quota',
      acceptancePassed: 26,
      acceptanceTotal: 26,
    })

    const [taskRow] = await h.db.select().from(testBank).where(eq(testBank.id, `tabby-currency@${tabby.version}`))
    expect(taskRow?.starterCode).toBe(JSON.stringify({ sha256: tabby.sha256 }))
  })

  it('stores immutable run artifacts and streams them back within the organization', async () => {
    const { batchId, plainKey, orgId, out } = await batchWithRuns()
    const reader = await new APIKeyService({ db: h.db }).generateKey({
      userId: (await h.db.select().from(users))[0].id, organizationId: orgId, name: 'reader', scopes: ['bench:read'],
    })
    const foreign = await key(['bench:read'])
    const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {}', r2Buckets: ['BENCH_RAW'] }))
    try {
      const bucket = await mf.getR2Bucket('BENCH_RAW')
      const bindings = { BENCH_RAW: bucket }
      for (const [kind, data] of [['diff', 'diff --git a/a b/a'], ['timeline', '{"at":"2026-01-01T00:00:00Z","stage":"ui_tool","name":"click"}'], ['video', '\0\0\0\x14ftypqt  ']]) {
        const url = `/v1/bench/batches/${batchId}/runs/${out[0].body.data.id}/artifacts/${kind}`
        const put = (body: string, digestBody = body) => app().request(url, { method: 'PUT', body, headers: {
          'Content-Length': String(Buffer.byteLength(body)), 'X-API-Key': plainKey, 'X-Content-SHA256': createHash('sha256').update(digestBody).digest('hex'),
        } }, bindings)
        expect((await put(data, 'incorrect')).status).toBe(422)
        expect((await app().request(url, { method: 'PUT', headers: { 'X-API-Key': reader.plainKey } }, bindings)).status).toBe(403)
        expect((await put(data)).status).toBe(201)
        expect((await put(data)).status).toBe(200)
        expect((await put(data + ' ', data)).status).toBe(422)
        expect((await put(data + ' ')).status).toBe(409)
        const get = (token: string) => app().request(url, { headers: { 'X-API-Key': token } }, bindings)
        expect(await (await get(reader.plainKey)).text()).toBe(data)
        expect((await get(foreign.plainKey)).status).toBe(404)
      }
      await h.db.update(runMedia).set({ reviewedForPublishing: true }).where(eq(runMedia.kind, 'video'))
      const metadata = () => h.db.select().from(runMedia).orderBy(runMedia.id)
      const before = await metadata()
      expect(before).toHaveLength(3)
      const replaced = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, { ...runFiles[0], end_reason: 'rescored' })
      const newId = ((await replaced.json()) as {data: {id: string}}).data.id
      expect(newId).toBe(out[0].body.data.id)
      expect(await metadata()).toEqual(before)
      const restored = await app().request(`/v1/bench/batches/${batchId}/runs/${newId}/artifacts/diff`,
        { headers: { 'X-API-Key': reader.plainKey } }, bindings)
      expect(await restored.text()).toBe('diff --git a/a b/a')
    } finally { await mf.dispose() }
  }, 30000)

  it('validates large videos on creation and on concurrent or subsequent retries', async () => {
    const { batchId, plainKey, out } = await batchWithRuns()
    const base = `/v1/bench/batches/${batchId}/runs/${out[0].body.data.id}/artifacts/`
    const bytes = new Uint8Array(16 * 1024 * 1024 + 1)
    bytes.set([102,116,121,112], 4)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const object = { checksums: { toJSON: () => ({ sha256: digest }) } }
    let exists = false
    let racing = false
    let unavailable = false
    const bindings = { BENCH_RAW: {
      head: async () => exists ? object : null,
      put: async (_key: string, stream: ReadableStream) => {
        if (racing || unavailable) await new Promise(resolve => setTimeout(resolve, 20))
        if (unavailable) throw new Error('Storage unavailable')
        if (racing) { exists = true; return null }
        await stream.pipeTo(new WritableStream({ write() {} }))
        exists = true
        return object
      },
    } }
    const upload = (hash = digest) => app().request(base + 'video', { method: 'PUT', body: bytes, headers: {
      'X-API-Key': plainKey, 'Content-Length': String(bytes.length), 'X-Content-SHA256': hash,
    } }, bindings)
    vi.stubGlobal('FixedLengthStream', class extends TransformStream { constructor() { super() } })
    try {
      expect((await upload()).status).toBe(201)
      expect((await upload()).status).toBe(200)
      expect((await upload('0'.repeat(64))).status).toBe(422)
      exists = false
      racing = true
      expect((await upload()).status).toBe(200)
      exists = false
      racing = false
      unavailable = true
      expect((await upload()).status).toBe(503)
      unavailable = false
      bytes[4] = 0
      expect((await upload()).status).toBe(422)
    } finally { vi.unstubAllGlobals() }
  })

  it('records person exchanges as events and the answer mode', async () => {
    await batchWithRuns()
    const [r] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.setupId, '0'))
    expect(r).toMatchObject({ answerMode: 'with_person', personReplies: 1, endReason: 'said_done', agentVersion: '2.1.0' })
    const ev = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, r.id))
    expect(ev.map((e) => [e.seq, e.kind, e.answer])).toEqual([
      [1, 'clarification', 'Yes, half up.'],
      [2, 'end', null],
    ])
    expect(ev[0].question).toContain('[email]')
  })

  it('refuses the wrong scope, another org, a bad file, and mixing dry with real', async () => {
    const { batchId } = await batchWithRuns()
    const reader = await key(['bench:read'])
    expect((await send(reader.plainKey, 'POST', '/v1/bench/batches', {})).status).toBe(403)

    const other = await key(['bench:ingest', 'bench:read'])
    expect((await send(other.plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, runFiles[0])).status).toBe(404)
    expect((await send(other.plainKey, 'GET', `/v1/bench/batches/${batchId}/runs`)).status).toBe(404)

    const own = await send(other.plainKey, 'POST', '/v1/bench/batches', {})
    const ownId = ((await own.json()) as any).data.id
    const bad = await send(other.plainKey, 'POST', `/v1/bench/batches/${ownId}/runs`, { schema: 'something-else' })
    expect(bad.status).toBe(400)
    const dry = await send(other.plainKey, 'POST', `/v1/bench/batches/${ownId}/runs`, { ...runFiles[0], dry_run: true })
    expect(dry.status).toBe(409)
  })
})
