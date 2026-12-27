import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { nanoid } from 'nanoid'
import { eq } from 'drizzle-orm'
import { createTestDb, type TestDbHandle } from '../test-utils/db'
import { benchmarkResults, organizations, users } from '../db/schema'
import { APIKeyService } from '../services/api-key.service'
import { FROZEN_TASKS } from '../services/bench/tasks'
import { v1Routes } from './v1.routes'

describe('bench governance rules (versions, Tamma import gate, max-3 cap)', () => {
  let h: TestDbHandle

  const app = () => {
    const a = new Hono<{ Bindings: Record<string, unknown>; Variables: Record<string, unknown> }>()
    a.use('*', async (c, next) => {
      c.set('db', h.db)
      await next()
    })
    a.route('/v1', v1Routes)
    return a
  }

  beforeEach(() => {
    h = createTestDb()
  })
  afterEach(() => h.close())

  async function makeKey() {
    const userId = nanoid()
    const orgId = nanoid()
    await h.db.insert(users).values({ id: userId, email: `${userId}@e.com`, passwordHash: 'x' })
    await h.db.insert(organizations).values({ id: orgId, name: 'Acme', slug: `acme-${orgId}` })
    const { plainKey } = await new APIKeyService({ db: h.db }).generateKey({
      userId,
      organizationId: orgId,
      name: 'kit',
      scopes: ['bench:ingest', 'bench:read'],
    })
    return { orgId, plainKey }
  }

  const send = (
    k: string,
    method: string,
    url: string,
    body?: unknown,
    env: Record<string, unknown> = {},
  ) =>
    app().request(
      url,
      {
        method,
        headers: { 'X-API-Key': k, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    )

  const roombook = FROZEN_TASKS.find((t) => t.task === 'roombook-move')!

  const baseRun = (over: Record<string, unknown> = {}) => ({
    schema: 'tamma-benchmark-run/2',
    run_id: `s0__orch-opus__task-roombook-move__run-${nanoid(6)}`,
    driver: 'claude-code-with-person',
    setup: { id: 0, label: 'with person' },
    orchestrator: { account: 'claude-1', model: 'claude-opus-5-5', provider: 'claude-code' },
    task_version: roombook.version,
    starter_sha256: roombook.sha256,
    task: {
      id: 'roombook-move',
      slug: 'roombook-move',
      version: roombook.version,
      starter_sha256: roombook.sha256,
      kind: 'feature',
      project: 'roombook',
      title: 'Move booking',
      request: roombook.ticket,
    },
    test_version: 'v4',
    checks_version: 'checks-v2-2026-12-26',
    started_at: '2026-12-26T18:00:00.000Z',
    outcome: 'done',
    kit_checks: { pass: true, checks: [{ id: 'npm_test_on_main', ok: true }] },
    too_slow: false,
    wall_time_s: 300,
    ...over,
  })

  it('refuses every Tamma run (setup != 0) unless official AND explicitly released', async () => {
    const { plainKey } = await makeKey()
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'tamma-gate' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id

    // 1. Explicit development run -> 400
    const devRun = baseRun({ run_id: 's1-dev', setup: { id: 1, label: 'Tamma' }, run_kind: 'development' })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, devRun)).status).toBe(400)

    // 2. Older Tamma run WITHOUT run_kind -> 400
    const missingKind = baseRun({ run_id: 's1-no-kind', setup: { id: 1, label: 'Tamma' } })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, missingKind)).status).toBe(400)

    // 3. Tamma run with run_kind: 'official' when BENCH_ALLOW_OFFICIAL_TAMMA is not enabled -> 400
    const officialLocked = baseRun({ run_id: 's1-official-locked', setup: { id: 1, label: 'Tamma' }, run_kind: 'official' })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, officialLocked)).status).toBe(400)

    // 4. Tamma run with run_kind: 'official' AND BENCH_ALLOW_OFFICIAL_TAMMA='1' -> 201
    const officialUnlocked = await send(
      plainKey,
      'POST',
      `/v1/bench/batches/${batchId}/runs`,
      officialLocked,
      { BENCH_ALLOW_OFFICIAL_TAMMA: '1' },
    )
    expect(officialUnlocked.status).toBe(201)
  })

  it('groups /comparison by plain testVersion and full checksVersion even when non-null starterSha256 is identical', async () => {
    const { plainKey } = await makeKey()
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'ver-split' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id

    // v3 and v4 share the exact same non-null frozen starterSha256; long checks labels are not truncated.
    const rV3 = baseRun({ run_id: 's0-v3-1', test_version: 'v3', checks_version: 'checks-v2-2026-12-26-a', wall_time_s: 200 })
    const rV4 = baseRun({ run_id: 's0-v4-1', test_version: 'v4', checks_version: 'checks-v2-2026-12-26-a', wall_time_s: 400 })
    const rV4OtherChecks = baseRun({ run_id: 's0-v4-b', test_version: 'v4', checks_version: 'checks-v2-2026-12-26-b', wall_time_s: 600 })

    for (const r of [rV3, rV4, rV4OtherChecks]) {
      expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r)).status).toBe(201)
    }

    const stored = await h.db.select().from(benchmarkResults)
    expect(new Set(stored.map((s) => s.starterSha256))).toEqual(new Set([roombook.sha256]))

    const cmp = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmp.status).toBe(200)
    const rows = ((await cmp.json()) as { data: Array<Record<string, unknown>> }).data
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => [r.testVersion, r.checksVersion, r.medianActiveSeconds])).toEqual([
      ['v3', 'checks-v2-2026-12-26-a', 200],
      ['v4', 'checks-v2-2026-12-26-a', 400],
      ['v4', 'checks-v2-2026-12-26-b', 600],
    ])
  })

  it('enforces the max-3 cap at import across batches, provider aliases, and concurrent requests', async () => {
    const { plainKey } = await makeKey()
    const b1Res = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'window-a' })
    const b2Res = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'window-b' })
    const b1 = ((await b1Res.json()) as { data: { id: string } }).data.id
    const b2 = ((await b2Res.json()) as { data: { id: string } }).data.id

    // 2 valid (with different provider aliases for Claude) + 1 setup_problem in batch 1
    for (const [id, outcome, wall, provider, startedAt] of [
      ['r1', 'done', 100, 'claude-code', '2026-12-26T18:01:00.000Z'],
      ['r2', 'done', 200, 'claude-code-with-person', '2026-12-26T18:02:00.000Z'],
      ['r-crash', 'setup_problem', 50, 'claude-code', '2026-12-26T18:03:00.000Z'],
    ] as const) {
      const res = await send(
        plainKey,
        'POST',
        `/v1/bench/batches/${b1}/runs`,
        baseRun({
          run_id: id,
          outcome,
          wall_time_s: wall,
          started_at: startedAt,
          orchestrator: { account: 'claude-1', model: 'claude-opus-5-5', provider },
        }),
      )
      expect(res.status).toBe(201)
      expect(((await res.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(false)
    }

    // Concurrent 3rd and 4th valid runs racing for the 3rd slot -> deterministically only 3 valid stay non-extra!
    const [r3Res, r4Res] = await Promise.all([
      send(plainKey, 'POST', `/v1/bench/batches/${b2}/runs`, baseRun({ run_id: 'r3', wall_time_s: 300, started_at: '2026-12-26T18:04:00.000Z' })),
      send(plainKey, 'POST', `/v1/bench/batches/${b2}/runs`, baseRun({ run_id: 'r4', wall_time_s: 9999, started_at: '2026-12-26T18:05:00.000Z' })),
    ])
    expect(r3Res.status).toBe(201)
    expect(r4Res.status).toBe(201)

    const [r3Row] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, 'r3'))
    const [r4Row] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, 'r4'))
    expect(r3Row?.isExtra).toBe(false)
    expect(r4Row?.isExtra).toBe(true)

    const cmp2 = await send(plainKey, 'GET', `/v1/bench/batches/${b2}/comparison`)
    expect(cmp2.status).toBe(200)
    expect(((await cmp2.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({
        runKind: 'official',
        testVersion: 'v4',
        checksVersion: 'checks-v2-2026-12-26',
        runs: 1,
        extraRuns: 1,
        medianActiveSeconds: 300,
      }),
    ])

    // Replacing earlier valid run r1 with a setup_problem crash must promote r4 back to isExtra = false.
    const crashReplace = await send(
      plainKey,
      'POST',
      `/v1/bench/batches/${b1}/runs`,
      baseRun({ run_id: 'r1', outcome: 'setup_problem', wall_time_s: 100, started_at: '2026-12-26T18:01:00.000Z' }),
    )
    expect(crashReplace.status).toBe(200)
    const [r4After] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, 'r4'))
    expect(r4After?.isExtra).toBe(false)

    // Different effort ('high') gets its own cap bucket and is not marked extra.
    const highRes = await send(
      plainKey,
      'POST',
      `/v1/bench/batches/${b2}/runs`,
      baseRun({ run_id: 'r-high-1', effort: 'high', started_at: '2026-12-26T18:06:00.000Z' }),
    )
    expect(highRes.status).toBe(201)
    expect(((await highRes.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(false)

    // Explicit is_extra=true stays extra even after subsequent normal runs are ingested,
    // and never consumes one of the 3 cap slots.
    const expExtraRes = await send(
      plainKey,
      'POST',
      `/v1/bench/batches/${b2}/runs`,
      baseRun({ run_id: 'r-high-exp', effort: 'high', is_extra: true, started_at: '2026-12-26T18:05:30.000Z' }),
    )
    expect(expExtraRes.status).toBe(201)
    expect(((await expExtraRes.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(true)

    const high2Res = await send(
      plainKey,
      'POST',
      `/v1/bench/batches/${b2}/runs`,
      baseRun({ run_id: 'r-high-2', effort: 'high', started_at: '2026-12-26T18:07:00.000Z' }),
    )
    expect(high2Res.status).toBe(201)
    expect(((await high2Res.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(false)

    // A 3rd normal run also fits in the 3-run cap because the explicit extra consumed no slot.
    const high3Res = await send(
      plainKey,
      'POST',
      `/v1/bench/batches/${b2}/runs`,
      baseRun({ run_id: 'r-high-3', effort: 'high', started_at: '2026-12-26T18:08:00.000Z' }),
    )
    expect(high3Res.status).toBe(201)
    expect(((await high3Res.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(false)

    // Re-ingesting the explicit extra with updated fields (e.g. re-score) and omitting is_extra preserves explicitExtra=true.
    const expRescoreRes = await send(
      plainKey,
      'POST',
      `/v1/bench/batches/${b2}/runs`,
      baseRun({ run_id: 'r-high-exp', effort: 'high', wall_time_s: 321, started_at: '2026-12-26T18:05:30.000Z' }),
    )
    expect(expRescoreRes.status).toBe(200)
    expect(((await expRescoreRes.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(true)

    const [expAfter] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, 'r-high-exp'))
    expect(expAfter?.explicitExtra).toBe(true)
    expect(expAfter?.isExtra).toBe(true)
  })
})
