import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { nanoid } from 'nanoid'
import { eq } from 'drizzle-orm'
import { createTestDb, type TestDbHandle } from '../test-utils/db'
import { benchmarkResults, organizations, users } from '../db/schema'
import { APIKeyService } from '../services/api-key.service'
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

  const baseRun = (over: Record<string, unknown> = {}) => ({
    schema: 'tamma-benchmark-run/2',
    run_id: `s0__orch-opus__task-roombook-move__run-${nanoid(6)}`,
    driver: 'claude-code-with-person',
    setup: { id: 0, label: 'with person' },
    orchestrator: { account: 'claude-1', model: 'claude-opus-5-5', provider: 'claude-code' },
    task: {
      id: 'roombook-move',
      slug: 'roombook-move',
      kind: 'feature',
      project: 'roombook',
      title: 'Move booking',
      request: 'Move booking',
    },
    test_version: 'v4',
    checks_version: '1930545e7ddc',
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

  it('groups /comparison by plain testVersion and checksVersion even when starterSha256 is identical', async () => {
    const { plainKey } = await makeKey()
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'ver-split' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id

    // v3 and v4 share the same task & starter; checks_version also splits rows.
    const rV3 = baseRun({ run_id: 's0-v3-1', test_version: 'v3', checks_version: '1930545e7ddc', wall_time_s: 200 })
    const rV4 = baseRun({ run_id: 's0-v4-1', test_version: 'v4', checks_version: '1930545e7ddc', wall_time_s: 400 })
    const rV4OldChecks = baseRun({ run_id: 's0-v4-old', test_version: 'v4', checks_version: '5559d17f76e3', wall_time_s: 600 })

    for (const r of [rV3, rV4, rV4OldChecks]) {
      expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r)).status).toBe(201)
    }

    const cmp = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmp.status).toBe(200)
    const rows = ((await cmp.json()) as { data: Array<Record<string, unknown>> }).data
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => [r.testVersion, r.checksVersion, r.medianActiveSeconds])).toEqual([
      ['v3', '1930545e7ddc', 200],
      ['v4', '1930545e7ddc', 400],
      ['v4', '5559d17f76e3', 600],
    ])
  })

  it('enforces the max-3 cap at import across batches, marking 4th+ valid runs as extra and excluding them from averages', async () => {
    const { plainKey } = await makeKey()
    const b1Res = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'window-a' })
    const b2Res = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'window-b' })
    const b1 = ((await b1Res.json()) as { data: { id: string } }).data.id
    const b2 = ((await b2Res.json()) as { data: { id: string } }).data.id

    // 2 valid + 1 setup_problem in batch 1 -> all non-extra (2 valid counted)
    for (const [id, outcome, wall] of [
      ['r1', 'done', 100],
      ['r2', 'done', 200],
      ['r-crash', 'setup_problem', 50],
    ] as const) {
      const res = await send(plainKey, 'POST', `/v1/bench/batches/${b1}/runs`, baseRun({ run_id: id, outcome, wall_time_s: wall }))
      expect(res.status).toBe(201)
      expect(((await res.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(false)
    }

    // 3rd valid in batch 2 -> still non-extra (total valid = 3)
    const r3Res = await send(plainKey, 'POST', `/v1/bench/batches/${b2}/runs`, baseRun({ run_id: 'r3', wall_time_s: 300 }))
    expect(r3Res.status).toBe(201)
    expect(((await r3Res.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(false)

    // 4th valid in batch 2 -> marked isExtra = true, stored in DB, excluded from /comparison averages
    const r4Res = await send(plainKey, 'POST', `/v1/bench/batches/${b2}/runs`, baseRun({ run_id: 'r4', wall_time_s: 9999 }))
    expect(r4Res.status).toBe(201)
    expect(((await r4Res.json()) as { data: { isExtra: boolean } }).data.isExtra).toBe(true)

    const [r4Row] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, 'r4'))
    expect(r4Row?.isExtra).toBe(true)

    const cmp2 = await send(plainKey, 'GET', `/v1/bench/batches/${b2}/comparison`)
    expect(cmp2.status).toBe(200)
    expect(((await cmp2.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({
        testVersion: 'v4',
        checksVersion: '1930545e7ddc',
        runs: 1,
        extraRuns: 1,
        medianActiveSeconds: 300,
      }),
    ])
  })
})
