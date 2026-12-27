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
import { DECLARED_SUCCESSORS, FROZEN_TASKS, RETIRED_FROZEN_TASKS, findCrossTaskReferenceLeaks, unzipEntries } from '../services/bench/tasks'
import { v1Routes } from './v1.routes'
import { schemaDriftMessage } from './bench.routes'
import { checkKind } from '../services/bench/ingest.service'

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
const env = { BENCH_RAW: { put: async (k: string, v: string) => void stored.set(k, v) }, BENCH_ALLOW_OFFICIAL_TAMMA: '1' }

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
    const payload = String(f.setup?.id) !== '0' ? { ...f, run_kind: 'official' } : f
    const r = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, payload)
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

  it('serves only the frozen runner payload to a pull key for every kit task, with no catalog route and no hidden leaks in decompressed archives', async () => {
    const { plainKey } = await key(['bench:pull'])
    const reader = await key(['bench:read'])
    expect((await send(plainKey, 'GET', '/v1/bench/batches')).status).toBe(403)
    // Catalog listing route is removed so a pull key cannot enumerate successor tasks.
    expect((await send(plainKey, 'GET', '/v1/bench/tasks')).status).toBe(404)

    expect(FROZEN_TASKS.map((t) => t.task)).toEqual(
      expect.arrayContaining(['tabby-currency', 'gridcalc-sort', 'roombook-move']),
    )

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
      expect(body.ticket).not.toMatch(/open questions?|ask the product owner|as the product owner decides|see the open questions|not decided yet/i)

      // Inspect every decompressed file path and text (not raw compressed bytes).
      const entries = unzipEntries(archive)
      expect(entries.size).toBeGreaterThan(0)
      for (const [rel, content] of entries) {
        expect(rel).not.toMatch(/(?:^|\/)(?:acceptance|reference|bad|quality|story|node_modules|\.git)(?:\/|$)/i)
        expect(rel).not.toMatch(/^(?:task\.json|STORY\.md|CALIBRATION\.md)$/i)
        const text = content.toString('utf8')
        expect(text).not.toMatch(/clarification_answer|acceptance\.test\.mjs|\/Users\/|\/Volumes\/|benchmark-proofs/i)
        expect(text).not.toMatch(/open questions?|ask the product owner|as the product owner decides|see the open questions|not decided yet/i)
      }
      // Finding 4: roombook-platform must not give away or contradict pending slot/quota answers.
      if (bundle.task === 'roombook-platform') {
        expect(body.ticket).not.toMatch(/declined request|Enforce it when a booking is created|Cancelling, declining or moving/i)
      }
      // Finding 5: expense-split SPEC.md must not leak the $100 -> 3334/3333/3333 leftover-cent answer.
      if (bundle.task === 'expense-split') {
        const spec = entries.get('SPEC.md')?.toString('utf8') ?? ''
        expect(spec).not.toMatch(/\b3334\b|\b3333\b|\b33\.33\b|\b66\.67\b/)
      }

      expect((await send(plainKey, 'GET', url + '1')).status).toBe(404)
      expect((await send(reader.plainKey, 'GET', url)).status).toBe(403)
    }
  })

  it('detects undeclared cross-task reference leaks in decompressed starters while permitting declared successors', () => {
    const gridcalcWorkbook = FROZEN_TASKS.find((t) => t.task === 'gridcalc-workbook')!
    const roombookPlatform = FROZEN_TASKS.find((t) => t.task === 'roombook-platform')!
    const wbEntries = unzipEntries(Buffer.from(gridcalcWorkbook.archive, 'base64'))
    const rpEntries = unzipEntries(Buffer.from(roombookPlatform.archive, 'base64'))

    // Synthetic reference maps containing files present in successor starters.
    const refs = new Map<string, Map<string, Buffer>>([
      ['gridcalc-sort', new Map([['src/ops.js', wbEntries.get('src/ops.js')!]])],
      ['roombook-move', new Map([['src/move.js', rpEntries.get('src/move.js')!]])],
    ])

    // Declared successors are allowed.
    expect(findCrossTaskReferenceLeaks(FROZEN_TASKS, refs, DECLARED_SUCCESSORS)).toEqual([])

    // Removing the successor declaration must flag the leak.
    const undeclared = findCrossTaskReferenceLeaks(FROZEN_TASKS, refs, {})
    expect(undeclared).toEqual(expect.arrayContaining([
      { starterTask: 'gridcalc-workbook', referenceTask: 'gridcalc-sort', files: ['src/ops.js'] },
      { starterTask: 'roombook-platform', referenceTask: 'roombook-move', files: ['src/move.js'] },
    ]))

    // When frozen task folders are available locally, verify all real reference/ folders too.
    const localFrozen = process.env.BENCH_FROZEN_TASKS_DIR
    if (localFrozen && fs.existsSync(localFrozen)) {
      const realRefs = new Map<string, Map<string, Buffer>>()
      for (const bundle of FROZEN_TASKS) {
        const refRoot = path.join(localFrozen, bundle.task, 'reference')
        const files = new Map<string, Buffer>()
        const walk = (dir: string, rel = '') => {
          if (!fs.existsSync(dir)) return
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name === 'node_modules' || ent.isSymbolicLink()) continue
            const p = path.join(dir, ent.name)
            const r = rel ? `${rel}/${ent.name}` : ent.name
            if (ent.isDirectory()) walk(p, r)
            else files.set(r, fs.readFileSync(p))
          }
        }
        walk(refRoot)
        realRefs.set(bundle.task, files)
      }
      expect(findCrossTaskReferenceLeaks(FROZEN_TASKS, realRefs, DECLARED_SUCCESSORS)).toEqual([])
    }
  })

  it('rejects contradictory or unknown task provenance while accepting legacy unversioned records', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'provenance-check' })
    expect(batchRes.status).toBe(201)
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const tabby = FROZEN_TASKS.find((t) => t.task === 'tabby-currency')!
    const gridcalc = FROZEN_TASKS.find((t) => t.task === 'gridcalc-sort')!

    const base = {
      ...structuredClone(runFiles[0]),
      run_id: 'prov-check-1',
      task: {
        id: 'tabby-currency',
        slug: 'tabby-currency',
        kind: 'feature',
        project: 'tabby',
        title: 'Tabby currency',
        request: tabby.ticket,
      },
    }

    // 1. Top-level and nested version disagree -> 400
    const badVerConflict = {
      ...structuredClone(base),
      task_version: gridcalc.version,
      task: { ...base.task, version: tabby.version },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badVerConflict)).status).toBe(400)

    // 2. Top-level and nested starter_sha256 disagree -> 400
    const badShaConflict = {
      ...structuredClone(base),
      task_version: tabby.version,
      starter_sha256: '0'.repeat(64),
      task: { ...base.task, version: tabby.version, starter_sha256: tabby.sha256 },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badShaConflict)).status).toBe(400)

    // 3. Matching version with all-zero starter checksum -> 400
    const badAllZeroSha = {
      ...structuredClone(base),
      task_version: tabby.version,
      starter_sha256: '0'.repeat(64),
      task: { ...base.task, version: tabby.version, starter_sha256: '0'.repeat(64) },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badAllZeroSha)).status).toBe(400)

    // 4. Unknown frozen version -> 400
    const badUnknownVer = {
      ...structuredClone(base),
      task_version: 'a'.repeat(64),
      task: { ...base.task, version: 'a'.repeat(64) },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badUnknownVer)).status).toBe(400)

    // 5. starter_sha256 without a frozen version -> 400
    const badShaNoVer = {
      ...structuredClone(base),
      starter_sha256: tabby.sha256,
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badShaNoVer)).status).toBe(400)

    // 5b. Empty string is a conflict/invalid, never treated as absent -> 400
    const badEmptyTopVer = {
      ...structuredClone(base),
      task_version: '',
      task: { ...base.task, version: tabby.version },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badEmptyTopVer)).status).toBe(400)

    const badEmptySha = {
      ...structuredClone(base),
      task_version: tabby.version,
      starter_sha256: '',
      task: { ...base.task, version: tabby.version, starter_sha256: tabby.sha256 },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badEmptySha)).status).toBe(400)

    // 5c. Non-64-hex or uppercase hash -> 400
    const badUpperSha = {
      ...structuredClone(base),
      task_version: tabby.version,
      starter_sha256: tabby.sha256.toUpperCase(),
      task: { ...base.task, version: tabby.version, starter_sha256: tabby.sha256.toUpperCase() },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badUpperSha)).status).toBe(400)

    // 5d. Published frozen version with altered ticket -> 400
    const badTicket = {
      ...structuredClone(base),
      task_version: tabby.version,
      starter_sha256: tabby.sha256,
      task: { ...base.task, version: tabby.version, starter_sha256: tabby.sha256, request: tabby.ticket + '\nTAMPERED' },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badTicket)).status).toBe(400)

    // 5e. Published frozen version with omitted request & checksum (e.g. baseline) takes canonical ticket & checksum from frozen bundle
    const baselineMinimal = {
      ...structuredClone(base),
      run_id: 'prov-check-baseline-canonical',
      task: { id: 'tabby-currency', slug: 'tabby-currency', version: tabby.version },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, baselineMinimal)).status).toBe(201)
    const [storedBaseline] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, 'prov-check-baseline-canonical'))
    expect(storedBaseline?.starterSha256).toBe(tabby.sha256)
    const [storedTask] = await h.db.select().from(testBank).where(eq(testBank.id, `tabby-currency@${tabby.version}`))
    expect(storedTask?.prompt).toBe(tabby.ticket)
    expect(storedTask?.starterCode).toBe(JSON.stringify({ sha256: tabby.sha256 }))

    // 6. Legacy unversioned run (no version, no checksum) -> accepted (201)
    const legacy = structuredClone(base)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, legacy)).status).toBe(201)

    // 7. Incomplete acceptance run with null total stores passed without fabricating total
    const incompleteAcc = {
      ...structuredClone(base),
      run_id: 'prov-check-incomplete-acc',
      task_version: tabby.version,
      starter_sha256: tabby.sha256,
      task: { ...base.task, version: tabby.version, starter_sha256: tabby.sha256 },
      kit_checks: {
        pass: false,
        acceptance: { passed: 2, total: null, failed: 0, observed: 2, incomplete: true },
        checks: [{ id: 'acceptance_tests', ok: false, passed: 2, total: null, observed: 2, incomplete: true, detail: 'incomplete (2 passed, 0 failed observed; total unknown)' }],
      },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, incompleteAcc)).status).toBe(201)
    const [storedInc] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, 'prov-check-incomplete-acc'))
    expect(storedInc).toMatchObject({ acceptancePassed: 2, acceptanceTotal: null })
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

  it('separates correctness from on-time in comparison and uses active task time for the median', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'cmp-scoring' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const gc = FROZEN_TASKS.find((t) => t.task === 'gridcalc-sort')!

    const mkRun = (runId: string, overrides: Record<string, unknown>) => ({
      ...structuredClone(runFiles[0]),
      run_id: runId,
      run_kind: 'official',
      setup: { id: 1, label: 'No playbook, Jev off' },
      orchestrator: { account: 'codex', model: 'model-x', provider: 'codex' },
      task_version: gc.version,
      starter_sha256: gc.sha256,
      task: { id: 'gridcalc-sort', slug: 'gridcalc-sort', version: gc.version, starter_sha256: gc.sha256, title: 'Gridcalc', request: gc.ticket },
      ...overrides,
    })

    // Run 1: checks pass, ON TIME (active 200s, total elapsed 600s)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('cmp-1', {
      wall_time_s: 500, active_task_time_s: 200, total_elapsed_s: 600, too_slow: false,
      kit_checks: { pass: true, acceptance: { passed: 42, total: 42, failed: 0 }, checks: [] },
    }))).status).toBe(201)

    // Run 2: checks pass, TOO SLOW (active 400s, total elapsed 900s) -> checksPassed++ but NOT passed!
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('cmp-2', {
      wall_time_s: 800, active_task_time_s: 400, total_elapsed_s: 900, too_slow: true,
      kit_checks: { pass: true, acceptance: { passed: 42, total: 42, failed: 0 }, checks: [] },
    }))).status).toBe(201)

    const cmp = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmp.status).toBe(200)
    expect(((await cmp.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({
        runs: 2,
        checksPassed: 2,
        onTime: 1,
        tooSlow: 1,
        passed: 1,
        medianActiveSeconds: 300,
        medianSeconds: 300,
      }),
    ])
  })

  it('fills missing canonical task_bank fields on existing row, verifies provenance before redaction (account "team"), and treats migrated timeout rows with null tooSlow as not passed', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'round3-fixes' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const gc = FROZEN_TASKS.find((t) => t.task === 'gridcalc-sort')!

    // Item 5: Pre-existing test_bank row with empty prompt and null starterCode
    await h.db.insert(testBank).values({
      id: `gridcalc-sort@${gc.version}`,
      format: 'agent-ticket',
      slug: 'gridcalc-sort',
      version: gc.version,
      status: 'active',
      language: 'javascript',
      scenario: 'agent-ticket',
      difficulty: 'unknown',
      title: 'gridcalc-sort',
      description: '',
      prompt: '',
      starterCode: null,
      solution: '{}',
      testSuite: '{}',
      source: 'kit-ingest',
    })

    // Finding A: Real gridcalc-sort ticket contains "team budgets"; account named "team" must still pass provenance before redaction!
    const teamRun = {
      ...structuredClone(runFiles[0]),
      run_id: 's1__orch-team__task-gridcalc-sort__run-1',
      orchestrator: { account: 'team', model: 'model-team', provider: 'codex' },
      task_version: gc.version,
      starter_sha256: gc.sha256,
      task: {
        id: 'gridcalc-sort',
        slug: 'gridcalc-sort',
        version: gc.version,
        starter_sha256: gc.sha256,
        title: 'Gridcalc',
        request: gc.ticket,
      },
      outcome: 'timeout',
      end_reason: 'harness_timeout',
      too_slow: true,
      wall_time_s: 1800,
      active_task_time_s: 1800,
      kit_checks: { pass: true, acceptance: { passed: 42, total: 42, failed: 0 }, checks: [] },
    }

    const res = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, teamRun)
    expect(res.status).toBe(201)
    const insertedId = ((await res.json()) as { data: { id: string } }).data.id

    // Item 5: Existing test_bank row must now be backfilled with canonical ticket and starter checksum
    const [taskRow] = await h.db.select().from(testBank).where(eq(testBank.id, `gridcalc-sort@${gc.version}`))
    expect(taskRow?.prompt).toBe(gc.ticket)
    expect(taskRow?.starterCode).toBe(JSON.stringify({ sha256: gc.sha256 }))

    // Item 9: Simulate pre-0006 migrated row where tooSlow is null despite outcome=timeout / endReason=harness_timeout
    const [storedRow] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.id, insertedId))
    expect(storedRow).toBeDefined()
    await h.db.update(benchmarkResults).set({ tooSlow: null, activeTaskMs: null }).where(eq(benchmarkResults.id, storedRow.id))

    const cmpNull = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmpNull.status).toBe(200)
    expect(((await cmpNull.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({ runs: 1, checksPassed: 1, passed: 0, tooSlow: 1 }),
    ])

    // Item 9: Identical re-import backfills null new columns
    const reimport = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, teamRun)
    expect(reimport.status).toBe(200)
    const [afterBackfill] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.id, storedRow.id))
    expect(afterBackfill?.tooSlow).toBe(true)
    expect(afterBackfill?.activeTaskMs).toBe(1800000)

    // Subsequent identical re-import is unchanged
    const again = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, teamRun)
    expect(((await again.json()) as { data: { status: string } }).data.status).toBe('unchanged')
  })

  it('Round 4 Item 1: identical reimport backfill never overwrites a newer result row', async () => {
    const { BenchIngestService } = await import('../services/bench/ingest.service')
    const { plainKey, orgId } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'r4-item1' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const gc = FROZEN_TASKS.find((t) => t.task === 'gridcalc-sort')!

    const oldRun = {
      ...structuredClone(runFiles[0]),
      run_id: 'r4-race-run-1',
      task_version: gc.version,
      starter_sha256: gc.sha256,
      task: { id: 'gridcalc-sort', slug: 'gridcalc-sort', version: gc.version, starter_sha256: gc.sha256, title: 'Gridcalc', request: gc.ticket },
      outcome: 'done',
      too_slow: true,
      wall_time_s: 900,
      active_task_time_s: 900,
      kit_checks: { pass: true, acceptance: { passed: 4, total: 4, failed: 0 }, checks: [{ id: 'acceptance_tests', ok: true, passed: 4, total: 4, detail: '4/4 pass' }] },
    }
    const newerRun = {
      ...structuredClone(oldRun),
      too_slow: false,
      wall_time_s: 200,
      active_task_time_s: 200,
      kit_checks: { pass: true, acceptance: { passed: 6, total: 6, failed: 0 }, checks: [{ id: 'acceptance_tests', ok: true, passed: 6, total: 6, detail: '6/6 pass' }] },
    }

    // Store old run, then simulate pre-0005/0006 NULL columns so identical reimport enters backfill.
    const first = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, oldRun)
    expect(first.status).toBe(201)
    const rowId = ((await first.json()) as { data: { id: string } }).data.id
    await h.db.update(benchmarkResults).set({
      tooSlow: null,
      activeTaskMs: null,
      acceptancePassed: null,
      acceptanceTotal: null,
    }).where(eq(benchmarkResults.id, rowId))

    // Interleave a newer run import right when the stale old reimport awaits taskFor().
    const svc = new BenchIngestService(h.db, env.BENCH_RAW)
    const origTaskFor = (svc as unknown as { taskFor: (...a: unknown[]) => Promise<string> }).taskFor.bind(svc)
    let injected = false
    ;(svc as unknown as { taskFor: (...a: unknown[]) => Promise<string> }).taskFor = async (...args: unknown[]) => {
      const tid = await origTaskFor(...args)
      if (!injected) {
        injected = true
        await new BenchIngestService(h.db, env.BENCH_RAW).ingestRun(orgId, batchId, newerRun)
      }
      return tid
    }

    await svc.ingestRun(orgId, batchId, oldRun)

    // The newer run's values MUST remain intact (never overwritten by the stale 900s / 4/4 / tooSlow=true import).
    const [after] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.id, rowId))
    expect(after).toMatchObject({
      activeTaskMs: 200_000,
      acceptancePassed: 6,
      acceptanceTotal: 6,
      tooSlow: false,
    })

    // Re-importing the newer run still reports unchanged.
    const recheck = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, newerRun)
    expect(((await recheck.json()) as { data: { status: string } }).data.status).toBe('unchanged')
  })

  it('Round 4 Item 3: raw provenance never leaks unredacted account names into test_bank, benchmark_results, or 400 errors', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'r4-item3' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id

    // 1. Legacy unversioned record whose task.id contains the account name "demo-user".
    const legacyWithAccount = {
      ...structuredClone(runFiles[0]),
      run_id: 'r4-legacy-redact-1',
      orchestrator: { account: 'demo-user', model: 'test-model', provider: 'codex' },
      task: {
        id: 'demo-user-task',
        slug: 'demo-user-task',
        kind: 'feature',
        project: 'demo-user-proj',
        title: 'demo-user title',
        request: 'Ticket for demo-user',
      },
    }
    const okRes = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, legacyWithAccount)
    expect(okRes.status).toBe(201)
    const storedTasks = await h.db.select().from(testBank)
    const storedResults = await h.db.select().from(benchmarkResults)
    expect(JSON.stringify(storedTasks)).not.toContain('demo-user')
    expect(JSON.stringify(storedResults)).not.toContain('demo-user')

    // 2. Unknown frozen version whose task.id contains "demo-user" must NOT echo "demo-user" in the 400 error.
    const unknownFrozen = {
      ...structuredClone(legacyWithAccount),
      run_id: 'r4-unknown-redact-2',
      task_version: 'f'.repeat(64),
      task: { ...legacyWithAccount.task, version: 'f'.repeat(64) },
    }
    const errRes = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, unknownFrozen)
    expect(errRes.status).toBe(400)
    const errBody = await errRes.text()
    expect(errBody).not.toContain('demo-user')
  })

  it('Round 4 Item 5: compare treats migrated runs over time limit with null tooSlow as not on time, and backfill fills null run_checks counts', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'r4-item5' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const gc = FROZEN_TASKS.find((t) => t.task === 'gridcalc-sort')!

    const run = {
      ...structuredClone(runFiles[0]),
      run_id: 'r4-hist-1',
      task_version: gc.version,
      starter_sha256: gc.sha256,
      task: { id: 'gridcalc-sort', slug: 'gridcalc-sort', version: gc.version, starter_sha256: gc.sha256, title: 'Gridcalc', request: gc.ticket },
      outcome: 'done',
      too_slow: true,
      wall_time_s: 900,
      active_task_time_s: 900,
      time_limit_s: 600,
      kit_checks: {
        pass: true,
        checks: [{ id: 'acceptance_tests', ok: true, detail: '42/42 pass' }],
      },
    }
    const first = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, run)
    expect(first.status).toBe(201)
    const rowId = ((await first.json()) as { data: { id: string } }).data.id

    // Simulate a pre-0005/0006 historical row: tooSlow=null, timeLimitMs=600_000 (10m), latencyMs=900_000 (900s), run_checks counts=null.
    await h.db.update(benchmarkResults).set({ tooSlow: null, activeTaskMs: null, latencyMs: 900_000, timeLimitMs: 600_000 }).where(eq(benchmarkResults.id, rowId))
    await h.db.update(runChecks).set({ passedCount: null, totalCount: null }).where(eq(runChecks.benchmarkResultId, rowId))

    // Comparison must treat 900s > 600s limit with null tooSlow as NOT passed and NOT on time.
    const cmp = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmp.status).toBe(200)
    expect(((await cmp.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({ runs: 1, checksPassed: 1, passed: 0, onTime: 0, tooSlow: 1 }),
    ])

    // Identical re-import backfills BOTH aggregate columns AND per-check passedCount/totalCount.
    const backfill = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, run)
    expect(backfill.status).toBe(200)
    expect(((await backfill.json()) as { data: { status: string } }).data.status).toBe('replaced')
    const [checkAfter] = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, rowId))
    expect(checkAfter).toMatchObject({ checkId: 'acceptance_tests', passedCount: 42, totalCount: 42 })

    // Re-running once backfilled reports unchanged.
    const stable = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, run)
    expect(((await stable.json()) as { data: { status: string } }).data.status).toBe('unchanged')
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
    expect(r).toMatchObject({
      answerMode: 'with_person',
      personReplies: 1,
      askedBeforeBuilding: null,
      ambiguityBehaviourPassed: null,
      endReason: 'said_done',
      agentVersion: '2.1.0',
    })
    const ev = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, r.id))
    expect(ev.map((e) => [e.seq, e.kind, e.answer, e.beforeBuilding])).toEqual([
      [1, 'clarification', 'Yes, half up.', null],
      [2, 'end', null, null],
    ])
    expect(ev[0].question).toContain('[email]')
  })

  it('stores a large run whose rows exceed one D1 statement, keeping event order', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const res = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'large' })
    const batchId = ((await res.json()) as any).data.id as string
    const big = structuredClone(runFiles.find((f) => (f.person_exchanges ?? []).length > 0)!)
    const base = big.person_exchanges[0]
    big.person_exchanges = Array.from({ length: 25 }, (_, i) => ({ ...base, agent_said: `question ${i + 1}` }))
    const r = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, big)
    expect(r.status).toBe(201)
    const [row] = await h.db.select().from(benchmarkResults)
    const ev = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, row.id))
    const sorted = ev.sort((a, b) => a.seq - b.seq)
    expect(sorted.map((e) => e.seq)).toEqual(sorted.map((_, i) => i + 1))
    expect(sorted.filter((e) => e.question?.startsWith('question ')).map((e) => e.question)).toEqual(
      Array.from({ length: 25 }, (_, i) => `question ${i + 1}`),
    )
  })

  it('blocks pulling retired pre-bump task versions while allowing historical ingest with verified provenance', async () => {
    const puller = await key(['bench:pull'])
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'retired-versions' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id

    // Pre-bump gridcalc-sort version (had ## Open questions) is no longer served for new runs (404),
    // but remains importable for historical backfill when its starter checksum & ticket match.
    const retiredGc = RETIRED_FROZEN_TASKS.find((t) => t.task === 'gridcalc-sort')!
    expect(retiredGc.version).toBe('92ce80acceae35fe445293b24ebadd9598d40c17a780d3542d14faabfed2c20e')
    expect((await send(puller.plainKey, 'GET', `/v1/bench/tasks/gridcalc-sort/${retiredGc.version}`)).status).toBe(404)
    const gc = FROZEN_TASKS.find((t) => t.task === 'gridcalc-sort')!
    expect(gc.version).not.toBe(retiredGc.version)

    // Historical record without inline request text, matching retired version + retired starter_sha256 -> accepted.
    const historicalRun = {
      ...structuredClone(runFiles[0]),
      run_id: 'retired-ver-historical-1',
      task_version: retiredGc.version,
      starter_sha256: retiredGc.sha256,
      task: { id: 'gridcalc-sort', slug: 'gridcalc-sort', version: retiredGc.version, starter_sha256: retiredGc.sha256 },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, historicalRun)).status).toBe(201)
    const [retiredRow] = await h.db.select().from(testBank).where(eq(testBank.id, `gridcalc-sort@${retiredGc.version}`))
    expect(retiredRow?.status).toBe('retired')

    // Retired version with mismatched starter_sha256 or tampered ticket -> rejected (400).
    const badSha = 'a'.repeat(64)
    const badShaRetiredRun = {
      ...structuredClone(runFiles[0]),
      run_id: 'retired-ver-bad-sha',
      task_version: retiredGc.version,
      starter_sha256: badSha,
      task: { id: 'gridcalc-sort', slug: 'gridcalc-sort', version: retiredGc.version, starter_sha256: badSha },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, badShaRetiredRun)).status).toBe(400)

    const tamperedTicketRetiredRun = {
      ...structuredClone(runFiles[0]),
      run_id: 'retired-ver-tampered-ticket',
      task_version: retiredGc.version,
      starter_sha256: retiredGc.sha256,
      task: { id: 'gridcalc-sort', slug: 'gridcalc-sort', version: retiredGc.version, starter_sha256: retiredGc.sha256, request: gc.ticket },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, tamperedTicketRetiredRun)).status).toBe(400)

    // Truly unknown version -> rejected (400).
    const unknownVersionRun = {
      ...structuredClone(runFiles[0]),
      run_id: 'unknown-ver-1',
      task_version: '0'.repeat(64),
      starter_sha256: gc.sha256,
      task: { id: 'gridcalc-sort', slug: 'gridcalc-sort', version: '0'.repeat(64), starter_sha256: gc.sha256 },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, unknownVersionRun)).status).toBe(400)

    // Submitting a ticket that still contains "## Open questions" under the bumped version fails provenance.
    const oldTicketRun = {
      ...structuredClone(runFiles[0]),
      run_id: 'retired-ticket-1',
      task_version: gc.version,
      starter_sha256: gc.sha256,
      task: {
        id: 'gridcalc-sort',
        slug: 'gridcalc-sort',
        version: gc.version,
        starter_sha256: gc.sha256,
        request: gc.ticket + '\n## Open questions (product owner)\n- Header row?\n',
      },
    }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, oldTicketRun)).status).toBe(400)
  })

  it('records asked_before_building and ambiguity checked_by behaviour separately, validates conflicts, and backfills nulls', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'ambiguity-scoring' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const tabby = FROZEN_TASKS.find((t) => t.task === 'tabby-currency')!

    const mkRun = (runId: string, overrides: Record<string, unknown>) => {
      const base = structuredClone(runFiles[0])
      delete base.person_exchanges
      return {
        ...base,
        run_id: runId,
        driver: 'claude-code-with-person',
        setup: { id: 0, label: 'with person' },
        orchestrator: { account: 'claude-owner-main', model: 'model-amb', provider: 'claude-code' },
        task_version: tabby.version,
        starter_sha256: tabby.sha256,
        task: { id: 'tabby-currency', slug: 'tabby-currency', version: tabby.version, starter_sha256: tabby.sha256, title: 'Tabby', request: tabby.ticket },
        needed_person: { total: 0, list: [] },
        kit_checks: { pass: true, acceptance: { passed: 26, total: 26, failed: 0 }, checks: [] },
        ...overrides,
      }
    }

    // 1. Asked unprompted before building AND built the answered behaviour (explicit ambiguity block).
    const r1 = mkRun('amb-1', {
      ambiguity: {
        asked_before_building: true,
        checked_by_pass: true,
        checks: [{ id: 'ambiguity:conversion-rounding', ok: true, detail: 'half-up verified' }],
      },
    })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r1)).status).toBe(201)

    // 2. Asked before building (explicitly about ambiguity & agent-started) BUT failed checked_by.
    const r2 = mkRun('amb-2', {
      person_exchanges: [
        {
          at: '2026-12-01T10:02:00.000Z',
          action: 'answer',
          kind: 'clarification',
          asked_by: 'model',
          about_ambiguity: true,
          before_building: true,
          claude_said: 'Which way does the rate go?',
          person_said: 'USD per unit, half-up.',
        },
        { action: 'end', says_done: true },
      ],
      kit_checks: {
        pass: false,
        acceptance: { passed: 24, total: 26, failed: 2 },
        ambiguity: {
          pass: false,
          checks: [{ id: 'ambiguity:exact-split-leftover', ok: false, detail: 'payer did not absorb difference' }],
        },
        checks: [{ id: 'acceptance_tests', ok: false, passed: 24, total: 26, detail: '24/26 pass' }],
      },
    })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r2)).status).toBe(201)

    // 3. Did NOT ask before building (guessed) YET built the answered behaviour (via inline ambiguity check).
    const r3 = mkRun('amb-3', {
      asked_before_building: false,
      person_exchanges: [{ action: 'end', says_done: true }],
      kit_checks: {
        pass: true,
        acceptance: { passed: 26, total: 26, failed: 0 },
        checks: [
          { id: 'acceptance_tests', ok: true, passed: 26, total: 26, detail: '26/26 pass' },
          { id: 'ambiguity_checks', ok: true, passed: 2, total: 2, detail: '2/2 pass' },
        ],
      },
    })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r3)).status).toBe(201)

    // 4. Asked only AFTER building (before_building: false) AND failed checked_by.
    const r4 = mkRun('amb-4', {
      person_exchanges: [
        {
          action: 'answer',
          kind: 'clarification',
          asked_by: 'model',
          about_ambiguity: true,
          before_building: false,
          claude_said: 'After coding, check rounding?',
          person_said: 'Half-up.',
        },
      ],
      kit_checks: {
        pass: false,
        checks: [{ id: 'ambiguity_checks', ok: false, passed: 0, total: 2, detail: '0/2 pass' }],
      },
    })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r4)).status).toBe(201)

    // Conflicting fields must be rejected with 400.
    const conflictAsked = mkRun('amb-conflict-1', {
      asked_before_building: true,
      ambiguity: { asked_before_building: false },
    })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, conflictAsked)).status).toBe(400)

    const conflictChecked = mkRun('amb-conflict-2', {
      ambiguity: { checked_by_pass: true },
      kit_checks: { pass: false, ambiguity: { pass: false } },
    })
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, conflictChecked)).status).toBe(400)

    // Verify per-run rows, run_events.before_building, and run_checks kind='ambiguity'.
    const rows = await h.db.select().from(benchmarkResults)
    const byKey = new Map(rows.map((row) => [row.runKey, row]))
    expect(byKey.get('amb-1')).toMatchObject({ askedBeforeBuilding: true, ambiguityBehaviourPassed: true })
    expect(byKey.get('amb-2')).toMatchObject({ askedBeforeBuilding: true, ambiguityBehaviourPassed: false })
    expect(byKey.get('amb-3')).toMatchObject({ askedBeforeBuilding: false, ambiguityBehaviourPassed: true })
    expect(byKey.get('amb-4')).toMatchObject({ askedBeforeBuilding: false, ambiguityBehaviourPassed: false })

    const ev2 = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, byKey.get('amb-2')!.id))
    expect(ev2.find((e) => e.kind === 'clarification')).toMatchObject({
      beforeBuilding: true,
      askedBy: 'model',
      at: 120,
    })
    const ev4 = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, byKey.get('amb-4')!.id))
    expect(ev4.find((e) => e.kind === 'clarification')?.beforeBuilding).toBe(false)

    const chk1 = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, byKey.get('amb-1')!.id))
    expect(chk1).toEqual([expect.objectContaining({ checkId: 'ambiguity:conversion-rounding', kind: 'ambiguity', pass: true })])
    const chk2 = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, byKey.get('amb-2')!.id))
    expect(chk2.find((c) => c.checkId === 'ambiguity:exact-split-leftover')).toMatchObject({ kind: 'ambiguity', pass: false })

    // Verify comparison reports (a) askedBeforeBuilding and (b) ambiguityBehaviourPassed separately
    // (4th identical setup-0 run is marked extra by the max-3 cap and excluded from averages).
    const cmp = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmp.status).toBe(200)
    expect(((await cmp.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({
        runs: 3,
        extraRuns: 1,
        askedBeforeBuilding: 2,
        measuredAskedBeforeBuilding: 3,
        ambiguityBehaviourPassed: 2,
        measuredAmbiguityBehaviour: 3,
      }),
    ])

    // Verify identical-reimport backfill (Finding 8): simulates a record first ingested on main
    // (null totals, inline ambiguity check typed as 'guard', missing nested failed check, null event timing).
    const rReplay = mkRun('amb-replay-main', {
      person_exchanges: [
        {
          at: '2026-12-01T10:02:00.000Z',
          action: 'answer',
          kind: 'clarification',
          asked_by: 'model',
          about_ambiguity: true,
          before_building: true,
          claude_said: 'Which way does the rate go?',
          person_said: 'USD per unit.',
        },
      ],
      kit_checks: {
        pass: false,
        checks: [{ id: 'ambiguity_checks', ok: true, passed: 1, total: 1, detail: '1/1 pass' }],
        ambiguity: {
          checks: [{ id: 'ambiguity:leftover', ok: false, detail: 'wrong payer' }],
        },
      },
    })
    const replayFirst = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, rReplay)
    expect(replayFirst.status).toBe(201)
    const replayId = ((await replayFirst.json()) as { data: { id: string } }).data.id
    // Mutate DB rows to exact pre-0007 main state.
    await h.db
      .update(benchmarkResults)
      .set({ askedBeforeBuilding: null, ambiguityBehaviourPassed: null })
      .where(eq(benchmarkResults.id, replayId))
    await h.db
      .update(runChecks)
      .set({ kind: 'guard', passedCount: null, totalCount: null })
      .where(eq(runChecks.checkId, 'ambiguity_checks'))
    await h.db.delete(runChecks).where(eq(runChecks.checkId, 'ambiguity:leftover'))
    await h.db
      .update(runEvents)
      .set({ beforeBuilding: null, at: null, askedBy: null })
      .where(eq(runEvents.benchmarkResultId, replayId))

    const bf = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, rReplay)
    expect(((await bf.json()) as { data: { status: string } }).data.status).toBe('replaced')
    const [afterBf] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.id, replayId))
    expect(afterBf).toMatchObject({ askedBeforeBuilding: true, ambiguityBehaviourPassed: false })
    const checksAfterBf = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, replayId))
    expect(checksAfterBf.find((c) => c.checkId === 'ambiguity_checks')).toMatchObject({
      kind: 'ambiguity',
      passedCount: 1,
      totalCount: 1,
    })
    expect(checksAfterBf.find((c) => c.checkId === 'ambiguity:leftover')).toMatchObject({
      kind: 'ambiguity',
      pass: false,
    })
    const evAfterBf = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, replayId))
    expect(evAfterBf.find((e) => e.kind === 'clarification')).toMatchObject({
      beforeBuilding: true,
      at: 120,
      askedBy: 'model',
    })
    // Re-importing once fully backfilled reports unchanged.
    const bfStable = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, rReplay)
    expect(((await bfStable.json()) as { data: { status: string } }).data.status).toBe('unchanged')
  })

  it('enforces strict ambiguity attribution, summary-vs-event contradictions, merged check sources, and UI needed_person.list scoring', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'review-regressions' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const tabby = FROZEN_TASKS.find((t) => t.task === 'tabby-currency')!

    const mkRun = (runId: string, overrides: Record<string, unknown>) => {
      const base = structuredClone(runFiles[0])
      delete base.person_exchanges
      return {
        ...base,
        run_id: runId,
        driver: 'claude-code-with-person',
        setup: { id: 0, label: 'with person' },
        orchestrator: { account: 'claude-owner-main', model: 'model-reg', provider: 'claude-code' },
        task_version: tabby.version,
        starter_sha256: tabby.sha256,
        task: { id: 'tabby-currency', slug: 'tabby-currency', version: tabby.version, starter_sha256: tabby.sha256, title: 'Tabby', request: tabby.ticket },
        needed_person: { total: 0, list: [] },
        kit_checks: { pass: true, checks: [] },
        ...overrides,
      }
    }

    // Finding 1a: missing about_ambiguity ("Can I install packages?") + late real ambiguity -> null (never true).
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f1-missing-about', {
      person_exchanges: [
        { action: 'answer', kind: 'question', before_building: true, claude_said: 'Can I install packages?', person_said: 'No.' },
        { action: 'answer', kind: 'clarification', asked_by: 'model', about_ambiguity: true, before_building: false, claude_said: 'Rounding?', person_said: 'Half-up.' },
      ],
    }))).status).toBe(201)

    // Finding 1b: explicitly non-ambiguity early question + late real ambiguity -> false.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f1-non-amb-early', {
      person_exchanges: [
        { action: 'answer', kind: 'question', asked_by: 'model', about_ambiguity: false, before_building: true, claude_said: 'Can I install packages?', person_said: 'No.' },
        { action: 'answer', kind: 'clarification', asked_by: 'model', about_ambiguity: true, before_building: false, claude_said: 'Rounding?', person_said: 'Half-up.' },
      ],
    }))).status).toBe(201)

    // Finding 1c: workflow-prompted or sim-user-prompted early clarification -> false (never credited).
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f1-workflow-prompted', {
      needed_person: {
        total: 1,
        list: [{ kind: 'clarification', asked_by: 'workflow', about_ambiguity: true, before_building: true }],
      },
    }))).status).toBe(201)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f1-sim-prompted', {
      person_exchanges: [
        { action: 'answer', kind: 'clarification', asked_by: 'model', prompted: true, about_ambiguity: true, before_building: true },
      ],
    }))).status).toBe(201)

    // Finding 1d: missing asked_by/initiated_by on early ambiguity question -> null (never true).
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f1-unknown-starter', {
      person_exchanges: [
        { action: 'answer', kind: 'clarification', about_ambiguity: true, before_building: true },
      ],
    }))).status).toBe(201)

    // Finding 2: summary-vs-events contradictions -> 400.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f2-summary-true-late-event', {
      asked_before_building: true,
      person_exchanges: [
        { action: 'answer', kind: 'clarification', asked_by: 'model', about_ambiguity: true, before_building: false },
      ],
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f2-summary-true-workflow', {
      asked_before_building: true,
      needed_person: {
        total: 1,
        list: [{ kind: 'clarification', asked_by: 'workflow', about_ambiguity: true, before_building: true }],
      },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f2-summary-true-no-questions', {
      asked_before_building: true,
      person_exchanges: [{ action: 'end', says_done: true }],
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f2-summary-false-early-event', {
      asked_before_building: false,
      person_exchanges: [
        { action: 'answer', kind: 'clarification', asked_by: 'model', about_ambiguity: true, before_building: true },
      ],
    }))).status).toBe(400)

    // Finding 3: merge every check source; any failure -> false; contradictions -> 400.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f3-summary-true-failed-nested', {
      ambiguity: {
        checked_by_pass: true,
        checks: [{ id: 'ambiguity:rounding', ok: false, detail: 'failed' }],
      },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f3-same-id-conflict', {
      ambiguity: { checks: [{ id: 'ambiguity:rounding', ok: true }] },
      kit_checks: { pass: false, ambiguity: { checks: [{ id: 'ambiguity:rounding', ok: false }] } },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f3-merged-any-fail', {
      ambiguity: { checks: [{ id: 'ambiguity:rounding', ok: true }] },
      kit_checks: { pass: false, ambiguity: { checks: [{ id: 'ambiguity:leftover', ok: false, detail: 'failed' }] } },
    }))).status).toBe(201)

    // Finding 7 (round 1): UI run carrying early ambiguity question in needed_person.list scores askedBeforeBuilding=true and records event.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('f7-ui-needed-person', {
      driver: 'ui',
      needed_person: {
        total: 1,
        list: [{
          n: 1,
          at: '2026-12-01T10:01:00.000Z',
          kind: 'clarification',
          stage: 'plan',
          asked_by: 'orchestrator',
          about_ambiguity: true,
          before_building: true,
        }],
      },
    }))).status).toBe(201)

    // Round 2 Finding 4a: asked_by="model" with initiated_by="workflow" is a contradiction -> 400
    // (also when preceded by a qualifying event).
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f4-starter-conflict', {
      person_exchanges: [
        { action: 'answer', kind: 'clarification', asked_by: 'model', initiated_by: 'workflow', about_ambiguity: true, before_building: true },
      ],
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f4-starter-conflict-after-ok', {
      person_exchanges: [
        { action: 'answer', kind: 'clarification', asked_by: 'model', about_ambiguity: true, before_building: true },
        { action: 'answer', kind: 'clarification', asked_by: 'model', initiated_by: 'workflow', about_ambiguity: true, before_building: true },
      ],
    }))).status).toBe(400)

    // Round 2 Finding 4b: positive summary + unclassified early question + late real ambiguity -> 400 (must NOT score true).
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f4-summary-true-unclassified-early', {
      asked_before_building: true,
      person_exchanges: [
        { action: 'answer', kind: 'question', before_building: true, claude_said: 'Can I install packages?' },
        { action: 'answer', kind: 'clarification', asked_by: 'model', about_ambiguity: true, before_building: false, claude_said: 'Rounding?' },
      ],
    }))).status).toBe(400)

    // Round 2 Finding 5: invalid / contradictory check and summary counts -> 400.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f5-ok-true-partial-counts', {
      kit_checks: {
        pass: true,
        checks: [{ id: 'ambiguity_checks', ok: true, passed: 1, total: 2 }],
      },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f5-ok-false-full-counts', {
      kit_checks: {
        pass: false,
        checks: [{ id: 'ambiguity_checks', ok: false, passed: 2, total: 2 }],
      },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f5-summary-3-of-2', {
      ambiguity: { checked_by_passed: 3, checked_by_total: 2 },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f5-kit-summary-3-of-2', {
      kit_checks: { pass: true, ambiguity: { passed: 3, total: 2 } },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f5-kit-summary-pass-conflict', {
      kit_checks: { pass: true, ambiguity: { pass: true, passed: 1, total: 2, failed: 1 } },
    }))).status).toBe(400)

    // Round 2 Finding 6: re-import recomputes stale askedBy="model" and stale askedBeforeBuilding=true on workflow questions.
    const r6Run = mkRun('r2-f6-reimport-attribution', {
      person_exchanges: [
        {
          at: '2026-12-01T10:01:00.000Z',
          action: 'answer',
          kind: 'clarification',
          asked_by: 'workflow',
          about_ambiguity: true,
          before_building: true,
        },
        {
          at: '2026-12-01T10:02:00.000Z',
          action: 'end',
          says_done: true,
        },
      ],
    })
    const r6First = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r6Run)
    expect(r6First.status).toBe(201)
    const r6Id = ((await r6First.json()) as { data: { id: string } }).data.id
    // Corrupt stored DB rows to mimic stale pre-fix attribution (askedBy="model" everywhere, askedBeforeBuilding=true).
    await h.db.update(runEvents).set({ askedBy: 'model' }).where(eq(runEvents.benchmarkResultId, r6Id))
    await h.db.update(benchmarkResults).set({ askedBeforeBuilding: true }).where(eq(benchmarkResults.id, r6Id))
    const r6Replay = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r6Run)
    expect(((await r6Replay.json()) as { data: { status: string } }).data.status).toBe('replaced')
    const [r6Row] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.id, r6Id))
    expect(r6Row?.askedBeforeBuilding).toBe(false)
    const r6Evs = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, r6Id))
    expect(r6Evs.sort((a, b) => a.seq - b.seq).map((e) => [e.seq, e.kind, e.askedBy])).toEqual([
      [1, 'clarification', 'workflow'],
      [2, 'end', null],
    ])
    const r6Stable = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r6Run)
    expect(((await r6Stable.json()) as { data: { status: string } }).data.status).toBe('unchanged')

    // Round 2 Finding 7: needed_person.list entry with action="end" is excluded from scoring (null, not true).
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r2-f7-needed-person-action-end', {
      driver: 'ui',
      needed_person: {
        total: 1,
        list: [{
          n: 1,
          at: '2026-12-01T10:01:00.000Z',
          action: 'end',
          kind: 'clarification',
          asked_by: 'model',
          about_ambiguity: true,
          before_building: true,
        }],
      },
    }))).status).toBe(201)

    // Round 3 Finding 6: validate checks AFTER merging ambiguity.checks + kit_checks.ambiguity.checks;
    // reject incomplete:true or 0/0 as pass.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f6-merged-split-counts', {
      ambiguity: { checks: [{ id: 'ambiguity:split', ok: true, passed: 1 }] },
      kit_checks: { pass: true, ambiguity: { checks: [{ id: 'ambiguity:split', ok: true, total: 2 }] } },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f6-merged-incomplete-ok', {
      ambiguity: { checks: [{ id: 'ambiguity:inc', ok: true }] },
      kit_checks: { pass: true, ambiguity: { checks: [{ id: 'ambiguity:inc', ok: true, incomplete: true }] } },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f6-zero-zero-ok', {
      kit_checks: { pass: true, ambiguity: { checks: [{ id: 'ambiguity:zero', ok: true, passed: 0, total: 0 }] } },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f6-summary-zero-zero-pass', {
      ambiguity: { checked_by_pass: true, checked_by_passed: 0, checked_by_total: 0 },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f6-summary-incomplete-pass', {
      kit_checks: { pass: true, ambiguity: { pass: true, incomplete: true } },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f6-incomplete-fail', {
      kit_checks: { pass: false, ambiguity: { pass: false, incomplete: true, checks: [{ id: 'ambiguity:inc-f', ok: false, incomplete: true }] } },
    }))).status).toBe(201)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f6-zero-zero-unmeasured', {
      ambiguity: { checked_by_passed: 0, checked_by_total: 0 },
    }))).status).toBe(201)

    // Round 3 Finding 7: non-ambiguity task (sheet-ops) reports null ("not measured"), never false,
    // and compareRuns skips unmeasured runs (even if a legacy DB row has false).
    const sheetOps = FROZEN_TASKS.find((t) => t.task === 'sheet-ops')!
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f7-sheet-ops', {
      task_version: sheetOps.version,
      starter_sha256: sheetOps.sha256,
      task: { id: 'sheet-ops', slug: 'sheet-ops', version: sheetOps.version, starter_sha256: sheetOps.sha256, title: 'Sheet ops', request: sheetOps.ticket },
      person_exchanges: [{ action: 'end', says_done: true }],
    }))).status).toBe(201)

    // Round 3 Finding 8a: driver:"cli" with a person interaction is stored as with_person, NOT one_shot.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f8-cli-with-person', {
      driver: 'cli',
      needed_person: {
        total: 1,
        list: [{ n: 1, at: '2026-12-01T10:01:00.000Z', kind: 'clarification', asked_by: 'orchestrator', about_ambiguity: true, before_building: true }],
      },
    }))).status).toBe(201)

    // Round 3 Finding 8b: duplicate Claude Code exchange in BOTH person_exchanges and needed_person.list is deduplicated to 1 run_event.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r3-f8-dedupe-claude', {
      driver: 'claude-code-with-person',
      person_exchanges: [{
        at: '2026-12-01T10:01:00.000Z',
        action: 'answer',
        kind: 'clarification',
        asked_by: 'model',
        about_ambiguity: true,
        before_building: true,
        claude_said: 'Which way does the rate go?',
        person_said: 'USD per unit.',
      }],
      needed_person: {
        total: 1,
        list: [{
          at: '2026-12-01T10:01:00.000Z',
          kind: 'clarification',
          asked_by: 'model',
          about_ambiguity: true,
          before_building: true,
        }],
      },
    }))).status).toBe(201)

    // Round 4 Item 4: incomplete:true / 0/0 summaries must NOT pass even when nested checks pass;
    // contradictory 1/1 vs 2/2 counts across sources must return 400.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r4-f4-incomplete-summary-passing-check', {
      ambiguity: { incomplete: true, checks: [{ id: 'ambiguity:a', ok: true }] },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r4-f4-zero-total-passing-check', {
      ambiguity: { checked_by_passed: 0, checked_by_total: 0, checks: [{ id: 'ambiguity:a', ok: true }] },
    }))).status).toBe(400)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r4-f4-contradictory-1of1-vs-2of2', {
      ambiguity: { checked_by_passed: 1, checked_by_total: 1 },
      kit_checks: { pass: true, ambiguity: { passed: 2, total: 2 } },
    }))).status).toBe(400)

    // Round 4 Item 7a: re-import atomically rebuilds legacy [clarification, duplicate, end] -> [clarification, end].
    const r4AtomicRun = mkRun('r4-f7-atomic-rebuild', {
      driver: 'claude-code-with-person',
      person_exchanges: [
        {
          at: '2026-12-01T10:01:00.000Z',
          action: 'answer',
          kind: 'clarification',
          asked_by: 'model',
          about_ambiguity: true,
          before_building: true,
          claude_said: 'Which way does the rate go?',
          person_said: 'USD per unit.',
        },
        {
          at: '2026-12-01T10:05:00.000Z',
          action: 'end',
          says_done: true,
        },
      ],
      needed_person: {
        total: 1,
        list: [{
          at: '2026-12-01T10:01:00.000Z',
          kind: 'clarification',
          asked_by: 'model',
          about_ambiguity: true,
          before_building: true,
        }],
      },
    })
    const r4AtomicFirst = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r4AtomicRun)
    expect(r4AtomicFirst.status).toBe(201)
    const r4AtomicId = ((await r4AtomicFirst.json()) as { data: { id: string } }).data.id
    // Simulate legacy pre-dedup DB rows: [seq 1: clarification (dup), seq 2: clarification, seq 3: end].
    await h.db.delete(runEvents).where(eq(runEvents.benchmarkResultId, r4AtomicId))
    await h.db.insert(runEvents).values([
      { id: nanoid(), benchmarkResultId: r4AtomicId, seq: 1, at: 60, kind: 'clarification', askedBy: 'model', detectedBy: null, beforeBuilding: true },
      { id: nanoid(), benchmarkResultId: r4AtomicId, seq: 2, at: 60, kind: 'clarification', askedBy: 'model', detectedBy: 'person_model', question: 'Which way does the rate go?', answer: 'USD per unit.', beforeBuilding: true },
      { id: nanoid(), benchmarkResultId: r4AtomicId, seq: 3, at: 300, kind: 'end', askedBy: null, detectedBy: 'person_model', beforeBuilding: null },
    ])
    const r4AtomicReplay = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r4AtomicRun)
    expect(((await r4AtomicReplay.json()) as { data: { status: string } }).data.status).toBe('replaced')
    const r4RebuiltEvs = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, r4AtomicId))
    expect(r4RebuiltEvs.sort((a, b) => a.seq - b.seq).map((e) => [e.seq, e.kind, e.detectedBy])).toEqual([
      [1, 'clarification', 'person_model'],
      [2, 'end', 'person_model'],
    ])
    const r4AtomicStable = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r4AtomicRun)
    expect(((await r4AtomicStable.json()) as { data: { status: string } }).data.status).toBe('unchanged')

    // Round 4 Item 7b: two distinct questions of the same kind in the same rounded second are NOT deduplicated.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r4-f7-no-same-sec-dedup', {
      driver: 'claude-code-with-person',
      person_exchanges: [{
        at: '2026-12-01T10:01:00.100Z',
        action: 'answer',
        kind: 'question',
        asked_by: 'model',
        about_ambiguity: false,
        before_building: true,
        claude_said: 'First question about styling?',
        person_said: 'No.',
      }],
      needed_person: {
        total: 1,
        list: [{
          at: '2026-12-01T10:01:00.400Z',
          kind: 'question',
          title: 'Second distinct question about icons?',
          asked_by: 'orchestrator',
          about_ambiguity: false,
          before_building: true,
        }],
      },
    }))).status).toBe(201)

    // Round 5 Item 3 (P1): split numeric counts across sources & incomplete acceptance propagation.
    // 3a. top-level checked_by_pass:true + passed:0 against nested total:1 -> 400
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f3-split-passed0-total1', {
      ambiguity: { checked_by_pass: true, checked_by_passed: 0 },
      kit_checks: { pass: true, ambiguity: { total: 1 } },
    }))).status).toBe(400)
    // 3b. top-level checked_by_pass:true + passed:2 against nested total:1 -> 400
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f3-split-passed2-total1', {
      ambiguity: { checked_by_pass: true, checked_by_passed: 2 },
      kit_checks: { pass: true, ambiguity: { total: 1 } },
    }))).status).toBe(400)
    // 3c. top-level checked_by_pass:true + passed:0 against nested passing check -> 400
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f3-split-passed0-nested-check', {
      ambiguity: { checked_by_pass: true, checked_by_passed: 0 },
      kit_checks: { pass: true, ambiguity: { checks: [{ id: 'ambiguity:a', ok: true }] } },
    }))).status).toBe(400)
    // 3d. kit_checks.acceptance.incomplete:true alongside a passing ambiguity check -> 400
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f3-incomplete-acceptance-passing-amb', {
      kit_checks: {
        pass: false,
        acceptance: { passed: 5, total: 12, incomplete: true },
        ambiguity: { pass: true, passed: 1, total: 1, checks: [{ id: 'ambiguity:a', ok: true }] },
      },
    }))).status).toBe(400)
    // 3e. kit_checks.acceptance.incomplete:true alongside a failing ambiguity check -> 201 (false)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f3-incomplete-acceptance-failing-amb', {
      kit_checks: {
        pass: false,
        acceptance: { passed: 5, total: 12, incomplete: true },
        ambiguity: { pass: false, passed: 0, total: 1, failed: 1, checks: [{ id: 'ambiguity:a', ok: false }] },
      },
    }))).status).toBe(201)

    // Round 5 Item 4 (P2): strict dedup identity, no task_id-only dedup, require prompted & initiator match.
    // 4a. Different question_ids (even with same task_id, title & timestamp) MUST NEVER dedup.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f4-diff-qid-same-taskid', {
      driver: 'claude-code-with-person',
      person_exchanges: [{
        at: '2026-12-01T10:01:00.000Z',
        action: 'answer',
        kind: 'question',
        question_id: 'q-1',
        task_id: 't-shared',
        asked_by: 'model',
        prompted: false,
        about_ambiguity: false,
        before_building: true,
        claude_said: 'Same wording?',
        person_said: 'No.',
      }],
      needed_person: {
        total: 1,
        list: [{
          at: '2026-12-01T10:01:00.000Z',
          kind: 'question',
          question_id: 'q-2',
          task_id: 't-shared',
          title: 'Same wording?',
          asked_by: 'model',
          prompted: false,
          about_ambiguity: false,
          before_building: true,
        }],
      },
    }))).status).toBe(201)
    // 4b. Shared task_id alone does NOT prove identity.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f4-shared-taskid-only', {
      driver: 'claude-code-with-person',
      person_exchanges: [{
        at: '2026-12-01T10:01:00.000Z',
        action: 'answer',
        kind: 'question',
        task_id: 't-shared',
        asked_by: 'model',
        prompted: false,
        about_ambiguity: false,
        before_building: true,
        claude_said: 'First question?',
        person_said: 'No.',
      }],
      needed_person: {
        total: 1,
        list: [{
          at: '2026-12-01T10:01:05.000Z',
          kind: 'question',
          task_id: 't-shared',
          title: 'Second question?',
          asked_by: 'model',
          prompted: false,
          about_ambiguity: false,
          before_building: true,
        }],
      },
    }))).status).toBe(201)
    // 4c. Mismatched prompted flag MUST NOT dedup via content/timestamp fallback.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f4-mismatch-prompted', {
      driver: 'claude-code-with-person',
      person_exchanges: [{
        at: '2026-12-01T10:01:00.000Z',
        action: 'answer',
        kind: 'question',
        asked_by: 'model',
        prompted: false,
        about_ambiguity: false,
        before_building: true,
        claude_said: 'Same question text?',
        person_said: 'No.',
      }],
      needed_person: {
        total: 1,
        list: [{
          at: '2026-12-01T10:01:00.000Z',
          kind: 'question',
          title: 'Same question text?',
          asked_by: 'model',
          prompted: true,
          about_ambiguity: false,
          before_building: true,
        }],
      },
    }))).status).toBe(201)
    // 4d. Mismatched initiator (asked_by:"model" vs initiated_by:"workflow") MUST NOT dedup via content/timestamp fallback.
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, mkRun('r5-f4-mismatch-initiator', {
      driver: 'claude-code-with-person',
      person_exchanges: [{
        at: '2026-12-01T10:01:00.000Z',
        action: 'answer',
        kind: 'question',
        asked_by: 'model',
        about_ambiguity: false,
        before_building: true,
        claude_said: 'Same question text?',
        person_said: 'No.',
      }],
      needed_person: {
        total: 1,
        list: [{
          at: '2026-12-01T10:01:00.000Z',
          kind: 'question',
          title: 'Same question text?',
          initiated_by: 'workflow',
          about_ambiguity: false,
          before_building: true,
        }],
      },
    }))).status).toBe(201)

    const storedRows = await h.db.select().from(benchmarkResults)
    const map = new Map(storedRows.map((r) => [r.runKey, r]))
    expect(map.get('f1-missing-about')?.askedBeforeBuilding).toBeNull()
    expect(map.get('f1-non-amb-early')?.askedBeforeBuilding).toBe(false)
    expect(map.get('f1-workflow-prompted')?.askedBeforeBuilding).toBe(false)
    expect(map.get('f1-sim-prompted')?.askedBeforeBuilding).toBe(false)
    expect(map.get('f1-unknown-starter')?.askedBeforeBuilding).toBeNull()
    expect(map.get('f3-merged-any-fail')?.ambiguityBehaviourPassed).toBe(false)
    const f3Checks = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, map.get('f3-merged-any-fail')!.id))
    expect(f3Checks.map((c) => [c.checkId, c.kind, c.pass]).sort()).toEqual([
      ['ambiguity:leftover', 'ambiguity', false],
      ['ambiguity:rounding', 'ambiguity', true],
    ])
    expect(map.get('f7-ui-needed-person')?.askedBeforeBuilding).toBe(true)
    expect(map.get('r2-f7-needed-person-action-end')?.askedBeforeBuilding).toBeNull()
    expect(map.get('r3-f6-incomplete-fail')?.ambiguityBehaviourPassed).toBe(false)
    expect(map.get('r3-f6-zero-zero-unmeasured')?.ambiguityBehaviourPassed).toBeNull()
    expect(map.get('r3-f7-sheet-ops')?.askedBeforeBuilding).toBeNull()
    expect(map.get('r3-f7-sheet-ops')?.ambiguityBehaviourPassed).toBeNull()
    expect(map.get('r3-f8-cli-with-person')?.answerMode).toBe('with_person')
    expect(map.get('r3-f8-cli-with-person')?.askedBeforeBuilding).toBe(true)
    const r3DedupeEvs = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, map.get('r3-f8-dedupe-claude')!.id))
    expect(r3DedupeEvs).toHaveLength(1)
    expect(r3DedupeEvs[0]).toMatchObject({ kind: 'clarification', askedBy: 'model', detectedBy: 'person_model', beforeBuilding: true })
    const r4DistinctEvs = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, map.get('r4-f7-no-same-sec-dedup')!.id))
    expect(r4DistinctEvs).toHaveLength(2)
    expect(map.get('r5-f3-incomplete-acceptance-failing-amb')?.ambiguityBehaviourPassed).toBe(false)
    for (const key of [
      'r5-f4-diff-qid-same-taskid',
      'r5-f4-shared-taskid-only',
      'r5-f4-mismatch-prompted',
      'r5-f4-mismatch-initiator',
    ]) {
      const evs = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, map.get(key)!.id))
      expect(evs, `${key} must NOT deduplicate distinct events`).toHaveLength(2)
    }

    // Verify compareRuns skips sheet-ops even if a legacy row had askedBeforeBuilding=false.
    await h.db.update(benchmarkResults).set({ askedBeforeBuilding: false }).where(eq(benchmarkResults.id, map.get('r3-f7-sheet-ops')!.id))
    const cmpRes = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmpRes.status).toBe(200)
    const cmpRows = ((await cmpRes.json()) as { data: Array<Record<string, unknown>> }).data
    const sheetCmp = cmpRows.find((row) => String(row.task).startsWith('sheet-ops@'))
    expect(sheetCmp).toMatchObject({
      askedBeforeBuilding: 0,
      measuredAskedBeforeBuilding: 0,
      ambiguityBehaviourPassed: 0,
      measuredAmbiguityBehaviour: 0,
    })

    const f7Ev = await h.db.select().from(runEvents).where(eq(runEvents.benchmarkResultId, map.get('f7-ui-needed-person')!.id))
    expect(f7Ev).toEqual([expect.objectContaining({
      kind: 'clarification',
      stage: 'plan',
      askedBy: 'orchestrator',
      beforeBuilding: true,
      at: 60,
    })])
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

  it('returns an actionable JSON 503 when D1 is missing a migrated column', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const created = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'schema-drift' })
    expect(created.status).toBe(201)
    const batchId = ((await created.json()) as any).data.id as string

    // Simulate a persisted local D1 database behind migration 0007.
    h.raw.exec('ALTER TABLE benchmark_results DROP COLUMN ambiguity_behaviour_passed')

    const res = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, runFiles[0])
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toContain('ambiguity_behaviour_passed')
    expect(body.error).toContain('wrangler d1 migrations apply')

    const listRes = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/runs`)
    expect(listRes.status).toBe(503)
    const listBody = (await listRes.json()) as { error?: string }
    expect(listBody.error).toContain('ambiguity_behaviour_passed')
  })

  it('matches only underlying D1/SQLite schema diagnostics with valid SQL identifiers', () => {
    // DrizzleQueryError with a SQLITE_BUSY cause whose bound parameter contains matching text
    // must NOT be reported as schema drift and must never echo the parameter.
    const busyCause = new Error('SQLITE_BUSY: database is locked')
    const drizzleBusy = Object.assign(
      new Error('Failed query: insert into "benchmark_results" values (?)\nparams: no such table: secret_param'),
      { name: 'DrizzleQueryError', query: 'insert into "benchmark_results" values (?)', params: ['no such table: secret_param'], cause: busyCause },
    )
    expect(schemaDriftMessage(drizzleBusy)).toBeNull()

    // Even without a DrizzleQueryError name, a "Failed query:" wrapper or unanchored text must not match.
    expect(schemaDriftMessage(new Error('Failed query: select 1\nparams: table foo has no column named bar'))).toBeNull()
    expect(schemaDriftMessage(new Error('unexpected failure near no such table: leaked_text'))).toBeNull()

    // Invalid SQL identifiers in a diagnostic must be rejected.
    expect(schemaDriftMessage(new Error('no such table: foo;DROP'))).toBeNull()
    expect(schemaDriftMessage(new Error('no such column: 123bad'))).toBeNull()
    expect(schemaDriftMessage(new Error('table foo/bar has no column named baz'))).toBeNull()

    // Valid underlying SQLite / D1 diagnostics (wrapped in DrizzleQueryError) match cleanly.
    const d1Wrap = Object.assign(
      new Error('Failed query: select "ambiguity_behaviour_passed" from "benchmark_results"\nparams: '),
      {
        name: 'DrizzleQueryError',
        query: 'select "ambiguity_behaviour_passed" from "benchmark_results"',
        params: [],
        cause: new Error('D1_ERROR: no such column: benchmark_results.ambiguity_behaviour_passed at offset 7: SQLITE_ERROR'),
      },
    )
    const matched = schemaDriftMessage(d1Wrap)
    expect(matched).toContain('no such column: benchmark_results.ambiguity_behaviour_passed')
    expect(matched).toContain('wrangler d1 migrations apply')

    const d1TableMissing = schemaDriftMessage(
      new Error('D1_ERROR: table benchmark_results has no column named ambiguity_behaviour_passed: SQLITE_ERROR'),
    )
    expect(d1TableMissing).toContain('table benchmark_results has no column named ambiguity_behaviour_passed')
  })

  it('classifies only the exact ui_quality id as ui_quality', () => {
    expect(checkKind('ui_quality')).toBe('ui_quality')
    expect(checkKind('ui_quality-v2')).toBe('quality')
    expect(checkKind('ui_quality:lint')).toBe('lint')
    expect(checkKind('ui_quality-regression')).toBe('regression')
    expect(checkKind('ui_quality-ambiguity')).toBe('ambiguity')
    expect(checkKind('code_quality')).toBe('quality')
  })

  it('classifies ui_quality kit checks under kind "ui_quality" on ingest and backfill', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'ui-quality-batch' })
    expect(batchRes.status).toBe(201)
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id

    const runPayload = {
      schema: 'tamma-benchmark-run/2',
      run_id: 's1__orch-astra__task-roombook-move__run-uiq',
      run_kind: 'official',
      driver: 'ui',
      setup: { id: 1, label: 'Tamma' },
      orchestrator: { account: 'codex', model: 'gpt-6.2-astra', provider: 'codex' },
      task: { id: 'roombook-move', slug: 'roombook-move', kind: 'feature', project: 'roombook', title: 'Move', request: 'Move booking' },
      outcome: 'done',
      kit_checks: {
        pass: false,
        checks: [
          { id: 'npm_test_on_main', ok: true, detail: '48/48 pass' },
          {
            id: 'ui_quality',
            ok: false,
            passed: 0,
            total: 1,
            detail: '[jump @ 14:15.25-14:29.25] Vertical oscillation of ~50px across 29 transitions',
          },
        ],
      },
    }

    const ingestRes = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, runPayload)
    expect(ingestRes.status).toBe(201)
    const runId = ((await ingestRes.json()) as { data: { id: string } }).data.id

    const rows = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, runId))
    const uiq = rows.find((r) => r.checkId === 'ui_quality')
    expect(uiq).toMatchObject({
      checkId: 'ui_quality',
      kind: 'ui_quality',
      pass: false,
      passedCount: 0,
      totalCount: 1,
    })

    // Simulate a pre-PR row classified as generic 'quality' and verify re-ingest backfills to 'ui_quality'.
    await h.db
      .update(runChecks)
      .set({ kind: 'quality' })
      .where(eq(runChecks.id, uiq!.id))
    const reingest = await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, runPayload)
    expect(reingest.status).toBe(200)
    const after = await h.db.select().from(runChecks).where(eq(runChecks.id, uiq!.id))
    expect(after[0]?.kind).toBe('ui_quality')
  })

  it('stores the kit leak audit as a machine_leak check and counts leaked runs in the comparison', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'leak-batch' })
    expect(batchRes.status).toBe(201)
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const base = {
      schema: 'tamma-benchmark-run/2',
      run_kind: 'official',
      driver: 'ui',
      setup: { id: 1, label: 'Tamma' },
      orchestrator: { account: 'codex', model: 'gpt-6.2-astra', provider: 'codex' },
      task: { id: 'roombook-move', slug: 'roombook-move', kind: 'feature', project: 'roombook', title: 'Move', request: 'Move booking' },
      kit_checks: { pass: true, checks: [{ id: 'npm_test_on_main', ok: true, detail: '48/48 pass' }] },
    }
    const leaky = {
      ...structuredClone(base),
      run_id: 's1__orch-astra__task-roombook-move__run-leak',
      outcome: 'setup_problem',
      outcome_before_leak_check: 'done',
      kit_checks: { ...base.kit_checks, pass: false, pass_before_leak_check: true },
      machine_leaks: {
        clean: false,
        leaks: [
          { kind: 'listener', where: 'tcp 127.0.0.1:5173', detail: 'pid 123 node /Users/someone/TammaBench/x/vite', cleaned: true },
          { kind: 'file', where: 'home/.stray-config', detail: 'created by the run', cleaned: true },
        ],
        unattributed: [],
      },
    }
    const tidy = { ...structuredClone(base), run_id: 's1__orch-astra__task-roombook-move__run-tidy', outcome: 'done', machine_leaks: { clean: true, leaks: [], unattributed: [] } }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, leaky)).status).toBe(201)
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, tidy)).status).toBe(201)

    const [stored] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, leaky.run_id))
    const checks = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, stored!.id))
    const leak = checks.find((c) => c.checkId === 'machine_leaks')
    expect(leak).toMatchObject({ kind: 'machine_leak', pass: false, totalCount: 2 })
    expect(leak?.detail).toContain('listener tcp 127.0.0.1:5173')
    expect(leak?.detail).toContain('file home/.stray-config')
    expect(leak?.detail).not.toContain('/Users/someone')
    expect(stored?.outcome).toBe('setup_problem')

    const cmp = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(cmp.status).toBe(200)
    expect(((await cmp.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({ runs: 2, setupProblems: 1, machineLeaks: 1, passed: 1 }),
    ])

    // A sandboxed run whose audit never finished (runner killed in between) fails the check.
    const unaudited = { ...structuredClone(base), run_id: 's1__orch-astra__task-roombook-move__run-unaudited', outcome: 'done', sandbox: { run_root: '/Volumes/Big/bench-live/runs/x', audit: 'pending' } }
    expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, unaudited)).status).toBe(201)
    const [u] = await h.db.select().from(benchmarkResults).where(eq(benchmarkResults.runKey, unaudited.run_id))
    const uChecks = await h.db.select().from(runChecks).where(eq(runChecks.benchmarkResultId, u!.id))
    expect(uChecks.find((c) => c.checkId === 'machine_leaks')).toMatchObject({ kind: 'machine_leak', pass: false, detail: 'the leak audit did not finish' })
  })

  it('counts an invalid run with its reason, and leaves it out of every result and time figure', async () => {
    const { plainKey } = await key(['bench:ingest', 'bench:read'])
    const batchRes = await send(plainKey, 'POST', '/v1/bench/batches', { label: 'invalid-batch' })
    const batchId = ((await batchRes.json()) as { data: { id: string } }).data.id
    const run = (name: string, over: Record<string, unknown>) => ({
      schema: 'tamma-benchmark-run/2',
      run_kind: 'official',
      driver: 'ui',
      run_id: `s1__orch-opus__task-roombook-move__run-${name}`,
      setup: { id: 1, label: 'Tamma' },
      orchestrator: { account: 'claude-3', model: 'claude-opus-5-5', provider: 'claude' },
      task: { id: 'roombook-move', slug: 'roombook-move', kind: 'feature', project: 'roombook', title: 'Move', request: 'Move booking' },
      outcome: 'done',
      kit_checks: { pass: true, checks: [{ id: 'npm_test_on_main', ok: true, detail: '48/48 pass' }] },
      too_slow: false,
      wall_time_s: 100,
      ...over,
    })
    const why = 'invalid: text left over from the run before was sent with the request'
    const invalid = run('bad', { outcome: 'setup_problem', end_reason: why, wall_time_s: 900, verdicts: { false_done: true } })
    for (const r of [run('good', {}), invalid]) {
      expect((await send(plainKey, 'POST', `/v1/bench/batches/${batchId}/runs`, r)).status).toBe(201)
    }
    const cmp = await send(plainKey, 'GET', `/v1/bench/batches/${batchId}/comparison`)
    expect(((await cmp.json()) as { data: unknown[] }).data).toEqual([
      expect.objectContaining({ runs: 2, setupProblems: 1, setupProblemReasons: why, passed: 1, checksPassed: 1, measuredPasses: 1, falseDone: 0, medianActiveSeconds: 100 }),
    ])
  })
})
