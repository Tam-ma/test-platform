/**
 * Ingest of the kit's results files (B2). A batch is a `benchmarkRuns` row, one run a
 * `benchmarkResults` row, with its detail in `runRoleUsage`, `runChecks`, `runEvents` and
 * `judgeReviews`. Mapping: docs/agent-benchmark/ADAPTATION.md.
 *
 * Every file is redacted before anything is stored. Posting the same file twice stores it once;
 * posting a changed file for the same run (a re-score) replaces the old rows.
 */
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { nanoid } from 'nanoid'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type * as schema from '../../db/schema'
import {
  benchmarkResults,
  benchmarkRuns,
  judgeReviews,
  runChecks,
  runEvents,
  runRoleUsage,
  testBank,
} from '../../db/schema'
import { accountLabel, redactRun, runFileSchema, sha256Hex, type RunFile } from './run-file'
import { getFrozenTask, type FrozenTaskBundle } from './tasks'

type DB = DrizzleD1Database<typeof schema>

/** Where the redacted raw file goes. An R2 bucket in the Worker; optional. */
export interface RawStore {
  put(key: string, value: string): Promise<unknown>
}

export class IngestError extends Error {
  constructor(
    message: string,
    public status: 400 | 404 | 409,
    public issues?: unknown,
  ) {
    super(message)
  }
}

export type IngestStatus = 'new' | 'replaced' | 'unchanged'

const MIN_ROLES = 3 // the kit's summarize.mjs: a Tamma run with fewer distinct roles is flagged
const micro = (usd: number | null | undefined) => (typeof usd === 'number' ? Math.round(usd * 1_000_000) : null)
const int = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null)
const bool = (v: boolean | null | undefined) => (typeof v === 'boolean' ? v : null)
const ms = (s: number | null | undefined) => (typeof s === 'number' && Number.isFinite(s) ? Math.round(s * 1000) : null)

function parseAcceptanceCounts(r: RunFile): { passed: number | null; total: number | null } {
  const direct = r.kit_checks?.acceptance
  if (direct && (typeof direct.passed === 'number' || typeof direct.total === 'number')) {
    return { passed: int(direct.passed), total: int(direct.total) }
  }
  const check = (r.kit_checks?.checks ?? []).find((c) => c.id === 'acceptance_tests')
  if (check && (typeof check.passed === 'number' || typeof check.total === 'number')) {
    return { passed: int(check.passed), total: int(check.total) }
  }
  const match = typeof check?.detail === 'string' ? /^(\d+)\/(\d+)\s+pass\b/.exec(check.detail) : null
  if (match) return { passed: Number(match[1]), total: Number(match[2]) }
  return { passed: null, total: null }
}

interface VerifiedProvenance {
  slug: string
  version: string
  starterSha256: string | null
  frozen: FrozenTaskBundle | null
}

const HEX64 = /^[a-f0-9]{64}$/
const isPresent = (v: string | null | undefined): v is string => v !== undefined && v !== null

/**
 * Validates task version, starter checksum, and ticket provenance strictly.
 * - Any present hash/version field (including empty string) is validated; empty string is a conflict, not absent.
 * - Top-level and nested version/checksum fields must agree when both are present.
 * - Published frozen versions take canonical ticket and starter checksum from the frozen bundle,
 *   and refuse records whose ticket or checksum disagrees.
 * - Genuinely unversioned legacy records (no version and no starter checksum) are accepted.
 */
function verifyProvenance(raw: RunFile, redacted: RunFile): VerifiedProvenance {
  const rawSlug = raw.task.slug ?? raw.task.id
  const redactedSlug = redacted.task.slug ?? redacted.task.id
  const hasTopVer = isPresent(raw.task_version)
  const hasNestedVer = isPresent(raw.task.version)
  if (hasTopVer && hasNestedVer && raw.task_version !== raw.task.version) {
    throw new IngestError('Conflicting task version fields (task_version vs task.version)', 400)
  }
  const hasTopSha = isPresent(raw.starter_sha256)
  const hasNestedSha = isPresent(raw.task.starter_sha256)
  if (hasTopSha && hasNestedSha && raw.starter_sha256 !== raw.task.starter_sha256) {
    throw new IngestError('Conflicting starter checksum fields (starter_sha256 vs task.starter_sha256)', 400)
  }

  for (const [label, val] of [['task_version', raw.task_version], ['task.version', raw.task.version]] as const) {
    if (!isPresent(val)) continue
    if (val === 'unversioned') continue
    if (!HEX64.test(val)) {
      throw new IngestError(`Invalid ${label}: expected 64 lowercase hex`, 400)
    }
  }
  for (const [label, val] of [['starter_sha256', raw.starter_sha256], ['task.starter_sha256', raw.task.starter_sha256]] as const) {
    if (!isPresent(val)) continue
    if (!HEX64.test(val)) {
      throw new IngestError(`Invalid ${label}: expected 64 lowercase hex`, 400)
    }
  }

  const version = hasNestedVer ? raw.task.version : hasTopVer ? raw.task_version : null
  const starterSha = hasTopSha ? raw.starter_sha256 : hasNestedSha ? raw.task.starter_sha256 : null

  if (!version || version === 'unversioned') {
    if (starterSha !== null) {
      throw new IngestError('starter_sha256 requires a matching frozen task version', 400)
    }
    // Persist only the redacted slug for legacy unversioned records.
    return { slug: redactedSlug, version: 'unversioned', starterSha256: null, frozen: null }
  }

  const frozen = getFrozenTask(rawSlug, version)
  if (!frozen) {
    // Never echo raw unredacted task identifiers in API errors.
    throw new IngestError(`Unknown frozen task version: ${redactedSlug}@${version}`, 400)
  }
  if (starterSha !== null && starterSha !== frozen.sha256) {
    throw new IngestError(`Starter checksum mismatch for ${frozen.task}@${version}`, 400)
  }
  if (isPresent(raw.task.request) && raw.task.request !== frozen.ticket) {
    throw new IngestError(`Task ticket mismatch for ${frozen.task}@${version}`, 400)
  }
  return { slug: frozen.task, version: frozen.version, starterSha256: frozen.sha256, frozen }
}
const when = (iso: string | null | undefined) => {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d
}

function checkKind(id: string): string {
  if (/ambigu/i.test(id)) return 'ambiguity'
  if (/accept/i.test(id)) return 'acceptance'
  if (/regress/i.test(id)) return 'regression'
  if (/lint/i.test(id)) return 'lint'
  if (/test/i.test(id)) return 'test'
  if (/quality/i.test(id)) return 'quality'
  return 'guard'
}

function verifyAmbiguityFields(r: RunFile): void {
  if (
    typeof r.asked_before_building === 'boolean' &&
    typeof r.ambiguity?.asked_before_building === 'boolean' &&
    r.asked_before_building !== r.ambiguity.asked_before_building
  ) {
    throw new IngestError(
      'Conflicting asked_before_building fields (asked_before_building vs ambiguity.asked_before_building)',
      400,
    )
  }
  if (
    typeof r.ambiguity?.checked_by_pass === 'boolean' &&
    typeof r.kit_checks?.ambiguity?.pass === 'boolean' &&
    r.ambiguity.checked_by_pass !== r.kit_checks.ambiguity.pass
  ) {
    throw new IngestError(
      'Conflicting ambiguity behaviour check fields (ambiguity.checked_by_pass vs kit_checks.ambiguity.pass)',
      400,
    )
  }
}

/**
 * (a) Whether the agent asked about the task's ambiguity without being prompted, before building.
 * Explicit run-level fields win; otherwise derived from per-event `before_building` markers on
 * clarification/question exchanges. Returns null when the runner did not measure it.
 */
function deriveAskedBeforeBuilding(r: RunFile): boolean | null {
  if (typeof r.asked_before_building === 'boolean') return r.asked_before_building
  if (typeof r.ambiguity?.asked_before_building === 'boolean') return r.ambiguity.asked_before_building

  let sawBeforeBuildingFlag = false
  for (const e of r.person_exchanges ?? []) {
    if (typeof e.before_building === 'boolean') sawBeforeBuildingFlag = true
    const isClarification =
      (e.kind === 'clarification' || e.kind === 'question') && e.action !== 'end' && e.about_ambiguity !== false
    if (isClarification && e.before_building === true) return true
  }
  for (const e of r.needed_person?.list ?? []) {
    if (typeof e.before_building === 'boolean') sawBeforeBuildingFlag = true
    const isClarification = (e.kind === 'clarification' || e.kind === 'question') && e.about_ambiguity !== false
    if (isClarification && e.before_building === true) return true
  }
  return sawBeforeBuildingFlag ? false : null
}

/**
 * (b) Whether the agent built the answered behaviour (the task's `ambiguity.checked_by` checks).
 * Recorded separately from `askedBeforeBuilding` so asking and guessing right are never conflated.
 */
function deriveAmbiguityBehaviourPassed(r: RunFile): boolean | null {
  if (typeof r.ambiguity?.checked_by_pass === 'boolean') return r.ambiguity.checked_by_pass
  if (typeof r.kit_checks?.ambiguity?.pass === 'boolean') return r.kit_checks.ambiguity.pass
  const extraChecks = r.ambiguity?.checks ?? r.kit_checks?.ambiguity?.checks
  if (extraChecks && extraChecks.length > 0) return extraChecks.every((c) => c.ok)
  const inlineAmbiguityChecks = (r.kit_checks?.checks ?? []).filter((c) => checkKind(c.id) === 'ambiguity')
  if (inlineAmbiguityChecks.length > 0) return inlineAmbiguityChecks.every((c) => c.ok)
  return null
}

function collectRunChecks(r: RunFile) {
  const out: Array<{
    id: string
    kind: string
    ok: boolean
    passed?: number | null
    total?: number | null
    detail?: string | null
  }> = []
  const seen = new Set<string>()
  for (const c of r.kit_checks?.checks ?? []) {
    seen.add(c.id)
    out.push({ id: c.id, kind: checkKind(c.id), ok: c.ok, passed: c.passed, total: c.total, detail: c.detail })
  }
  for (const c of [...(r.ambiguity?.checks ?? []), ...(r.kit_checks?.ambiguity?.checks ?? [])]) {
    if (seen.has(c.id)) continue
    seen.add(c.id)
    out.push({ id: c.id, kind: 'ambiguity', ok: c.ok, passed: c.passed, total: c.total, detail: c.detail })
  }
  return out
}

/** The kit's rolesUsed() from summarize.mjs, so the platform's numbers match summary.csv. */
export function rolesUsed(r: RunFile) {
  const roles = new Set((r.ai?.by_role ?? []).filter((x) => (Number(x.turns) || 0) > 0).map((x) => x.role))
  const distinct = r.roles_used?.distinct ?? roles.size
  return { distinct, singleRoleRun: String(r.setup.id) !== '0' && distinct < MIN_ROLES }
}

export class BenchIngestService {
  constructor(
    private db: DB,
    private raw?: RawStore,
  ) {}

  async createBatch(
    organizationId: string,
    input: { label?: string; dryRun?: boolean; kitCommit?: string; driver?: string; policyHash?: string },
  ) {
    const id = nanoid()
    await this.db.insert(benchmarkRuns).values({
      id,
      organizationId,
      label: input.label ?? null,
      dryRun: input.dryRun ?? false,
      kitCommit: input.kitCommit ?? null,
      driver: input.driver ?? null,
      policyHash: input.policyHash ?? null,
      startedAt: new Date(),
      status: 'running',
      totalModels: 0,
      totalTasks: 0,
    })
    return this.getBatch(organizationId, id)
  }

  async getBatch(organizationId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(benchmarkRuns)
      .where(and(eq(benchmarkRuns.id, id), eq(benchmarkRuns.organizationId, organizationId)))
    return row ?? null
  }

  listBatches(organizationId: string) {
    return this.db
      .select()
      .from(benchmarkRuns)
      .where(eq(benchmarkRuns.organizationId, organizationId))
      .orderBy(desc(benchmarkRuns.startedAt))
  }

  async listRuns(organizationId: string, batchId: string) {
    if (!(await this.getBatch(organizationId, batchId))) throw new IngestError('Batch not found', 404)
    return this.db.select().from(benchmarkResults).where(eq(benchmarkResults.runId, batchId))
  }

  /** The task version a run belongs to. Until tasks are uploaded (B6.2), a placeholder row stands in. */
  private async taskFor(r: RunFile, prov: VerifiedProvenance): Promise<string> {
    const { slug, version, frozen } = prov
    const [found] = await this.db
      .select({ id: testBank.id, prompt: testBank.prompt, starterCode: testBank.starterCode })
      .from(testBank)
      .where(and(eq(testBank.slug, slug), eq(testBank.version, version)))
    if (found) {
      if (frozen) {
        const canonicalStarter = JSON.stringify({ sha256: frozen.sha256 })
        const patch: Partial<{ prompt: string; starterCode: string }> = {}
        if (!found.prompt) patch.prompt = frozen.ticket
        if (!found.starterCode) patch.starterCode = canonicalStarter
        if (Object.keys(patch).length > 0) {
          await this.db.update(testBank).set(patch).where(eq(testBank.id, found.id))
        }
      }
      return found.id
    }
    const id = `${slug}@${version}`
    await this.db
      .insert(testBank)
      .values({
        id,
        format: 'agent-ticket',
        slug,
        version,
        status: 'active',
        project: r.task.project ?? null,
        language: 'javascript',
        scenario: r.task.kind ?? 'agent-ticket',
        difficulty: 'unknown',
        title: r.task.title ?? slug,
        description: '',
        prompt: frozen ? frozen.ticket : (r.task.request ?? ''),
        starterCode: frozen ? JSON.stringify({ sha256: frozen.sha256 }) : null,
        // The hidden parts are not uploaded yet (B6.2); nothing secret is stored here.
        solution: '{}',
        testSuite: '{}',
        source: 'kit-ingest',
      })
      .onConflictDoNothing()
    return id
  }

  async ingestRun(
    organizationId: string,
    batchId: string,
    body: unknown,
  ): Promise<{ status: IngestStatus; id: string; runKey: string }> {
    const batch = await this.getBatch(organizationId, batchId)
    if (!batch) throw new IngestError('Batch not found', 404)

    // Verify provenance on the original record BEFORE redaction so account names that also appear
    // in a frozen ticket (e.g. "team") do not corrupt the canonical ticket check. Only redacted
    // data is ever persisted or echoed in validation errors.
    const rawParsed = runFileSchema.safeParse(body)
    const redacted = await redactRun(organizationId, body)
    const parsed = runFileSchema.safeParse(redacted)
    if (!parsed.success || !rawParsed.success) {
      throw new IngestError('Not a tamma-benchmark-run/2 file', 400, parsed.success ? undefined : parsed.error.issues)
    }
    const r = parsed.data
    if (r.dry_run !== batch.dryRun) {
      throw new IngestError(`A ${r.dry_run ? 'dry' : 'real'} run cannot go into a ${batch.dryRun ? 'dry' : 'real'} batch`, 409)
    }
    const prov = verifyProvenance(rawParsed.data, r)
    verifyAmbiguityFields(r)

    const rawText = JSON.stringify(redacted)
    const hash = await sha256Hex(rawText)
    const rawRef = `bench/${organizationId}/${batchId}/${encodeURIComponent(r.run_id)}/${hash}.json`

    const [existing] = await this.db
      .select({
        id: benchmarkResults.id,
        rawRef: benchmarkResults.rawRef,
      })
      .from(benchmarkResults)
      .where(and(eq(benchmarkResults.runId, batchId), eq(benchmarkResults.runKey, r.run_id)))

    if (existing?.rawRef === rawRef) {
      // Backfill any NULL aggregate or per-check columns from pre-0005/0006 imports in single
      // conditional SQL statements guarded by (id, raw_ref) using COALESCE, so a stale identical
      // reimport can never overwrite a newer run or any already-populated value.
      const derived = this.deriveNewMetrics(r, prov.starterSha256)
      await this.taskFor(r, prov)
      let backfilled = false

      const aggNullChecks = [
        derived.starterSha256 !== null ? isNull(benchmarkResults.starterSha256) : null,
        derived.acceptancePassed !== null ? isNull(benchmarkResults.acceptancePassed) : null,
        derived.acceptanceTotal !== null ? isNull(benchmarkResults.acceptanceTotal) : null,
        derived.activeTaskMs !== null ? isNull(benchmarkResults.activeTaskMs) : null,
        derived.timeLimitMs !== null ? isNull(benchmarkResults.timeLimitMs) : null,
        derived.totalElapsedMs !== null ? isNull(benchmarkResults.totalElapsedMs) : null,
        derived.tooSlow !== null ? isNull(benchmarkResults.tooSlow) : null,
        derived.askedBeforeBuilding !== null ? isNull(benchmarkResults.askedBeforeBuilding) : null,
        derived.ambiguityBehaviourPassed !== null ? isNull(benchmarkResults.ambiguityBehaviourPassed) : null,
      ].filter((x): x is NonNullable<typeof x> => x !== null)

      if (aggNullChecks.length > 0) {
        const updatedAgg = await this.db
          .update(benchmarkResults)
          .set({
            starterSha256: sql`COALESCE(${benchmarkResults.starterSha256}, ${derived.starterSha256})`,
            acceptancePassed: sql`COALESCE(${benchmarkResults.acceptancePassed}, ${derived.acceptancePassed})`,
            acceptanceTotal: sql`COALESCE(${benchmarkResults.acceptanceTotal}, ${derived.acceptanceTotal})`,
            activeTaskMs: sql`COALESCE(${benchmarkResults.activeTaskMs}, ${derived.activeTaskMs})`,
            timeLimitMs: sql`COALESCE(${benchmarkResults.timeLimitMs}, ${derived.timeLimitMs})`,
            totalElapsedMs: sql`COALESCE(${benchmarkResults.totalElapsedMs}, ${derived.totalElapsedMs})`,
            tooSlow: sql`COALESCE(${benchmarkResults.tooSlow}, ${derived.tooSlow === null ? null : derived.tooSlow ? 1 : 0})`,
            askedBeforeBuilding: sql`COALESCE(${benchmarkResults.askedBeforeBuilding}, ${derived.askedBeforeBuilding === null ? null : derived.askedBeforeBuilding ? 1 : 0})`,
            ambiguityBehaviourPassed: sql`COALESCE(${benchmarkResults.ambiguityBehaviourPassed}, ${derived.ambiguityBehaviourPassed === null ? null : derived.ambiguityBehaviourPassed ? 1 : 0})`,
          })
          .where(and(eq(benchmarkResults.id, existing.id), eq(benchmarkResults.rawRef, rawRef), or(...aggNullChecks)))
          .returning({ id: benchmarkResults.id })
        if (updatedAgg.length > 0) backfilled = true
      }

      for (const c of collectRunChecks(r)) {
        const passedCount = int(c.passed ?? (c.id === 'acceptance_tests' ? derived.acceptancePassed : null))
        const totalCount = int(c.total ?? (c.id === 'acceptance_tests' ? derived.acceptanceTotal : null))
        const checkNullChecks = [
          passedCount !== null ? isNull(runChecks.passedCount) : null,
          totalCount !== null ? isNull(runChecks.totalCount) : null,
        ].filter((x): x is NonNullable<typeof x> => x !== null)
        if (checkNullChecks.length === 0) continue
        const updatedChecks = await this.db
          .update(runChecks)
          .set({
            passedCount: sql`COALESCE(${runChecks.passedCount}, ${passedCount})`,
            totalCount: sql`COALESCE(${runChecks.totalCount}, ${totalCount})`,
          })
          .where(and(
            eq(runChecks.benchmarkResultId, existing.id),
            eq(runChecks.checkId, c.id),
            sql`EXISTS (SELECT 1 FROM benchmark_results WHERE id = ${existing.id} AND raw_ref = ${rawRef})`,
            or(...checkNullChecks),
          ))
          .returning({ id: runChecks.id })
        if (updatedChecks.length > 0) backfilled = true
      }

      return { status: backfilled ? 'replaced' : 'unchanged', id: existing.id, runKey: r.run_id }
    }

    if (this.raw) await this.raw.put(rawRef, rawText)
    const taskId = await this.taskFor(r, prov)
    const id = existing?.id ?? nanoid()
    await this.writeRun(id, batchId, taskId, prov.starterSha256, rawRef, r, Boolean(existing))
    await this.refreshBatch(batchId, r)
    return { status: existing ? 'replaced' : 'new', id, runKey: r.run_id }
  }

  private deriveNewMetrics(r: RunFile, starterSha256: string | null) {
    const acceptance = parseAcceptanceCounts(r)
    const startedAt = when(r.started_at)
    const completedAt = when(r.ended_at)
    const activeTaskS = r.active_task_time_s ?? r.timing?.active_task_time_s ?? r.wall_time_s
    const timeLimitS = r.time_limit_s ?? r.timing?.time_limit_s ?? r.timing?.ceiling_s ?? (typeof r.ceiling_minutes === 'number' ? r.ceiling_minutes * 60 : null)
    const totalElapsedS = r.total_elapsed_s ?? r.timing?.total_elapsed_s ?? (startedAt && completedAt ? (completedAt.getTime() - startedAt.getTime()) / 1000 : null)
    const onTimeLimitS =
      typeof r.on_time_limit_minutes === 'number'
        ? r.on_time_limit_minutes * 60
        : r.timing?.on_time_limit_s ?? null
    const effectiveLimitS = onTimeLimitS ?? timeLimitS
    const tooSlow =
      typeof r.too_slow === 'boolean'
        ? r.too_slow
        : r.outcome === 'timeout' || r.end_reason === 'harness_timeout'
          ? true
          : typeof effectiveLimitS === 'number' && typeof activeTaskS === 'number'
            ? activeTaskS > effectiveLimitS
            : null
    return {
      starterSha256,
      acceptancePassed: acceptance.passed,
      acceptanceTotal: acceptance.total,
      activeTaskS,
      activeTaskMs: ms(activeTaskS),
      timeLimitMs: ms(timeLimitS),
      totalElapsedMs: ms(totalElapsedS),
      tooSlow,
      askedBeforeBuilding: deriveAskedBeforeBuilding(r),
      ambiguityBehaviourPassed: deriveAmbiguityBehaviourPassed(r),
      startedAt,
      completedAt,
    }
  }

  private async writeRun(id: string, batchId: string, taskId: string, starterSha256: string | null, rawRef: string, r: RunFile, replacing: boolean) {
    const t = r.ai?.totals ?? {}
    const judged = Object.entries(r.verdicts?.judges ?? {}).filter(([, j]) => j.status === 'judged')
    const qualities = judged.map(([, j]) => j.quality).filter((q): q is number => typeof q === 'number')
    const exchanges = r.person_exchanges ?? []
    const withPerson = r.driver === 'ui' || exchanges.length > 0 || /with-person$/.test(r.driver ?? '')
    const roles = rolesUsed(r)
    const derived = this.deriveNewMetrics(r, starterSha256)

    const row = {
      id,
      runId: batchId,
      runKey: r.run_id,
      taskId,
      starterSha256: derived.starterSha256,
      modelId: r.orchestrator.model,
      modelName: r.orchestrator.model,
      modelProvider: r.orchestrator.provider ?? r.driver ?? null,
      agentVersion: r.claude_code_version ?? r.app?.version ?? null,
      setupId: String(r.setup.id),
      setupLabel: r.setup.label ?? null,
      runIndex: r.run_index ?? null,
      answerMode: withPerson ? 'with_person' : 'one_shot',
      personReplies: withPerson && (r.driver !== 'ui' || Array.isArray(r.person_exchanges)) ? exchanges.filter((x) => x.action === 'answer').length : null,
      askedBeforeBuilding: derived.askedBeforeBuilding,
      ambiguityBehaviourPassed: derived.ambiguityBehaviourPassed,
      compiles: bool(r.kit_checks?.pass),
      tooSlow: derived.tooSlow,
      acceptancePassed: derived.acceptancePassed,
      acceptanceTotal: derived.acceptanceTotal,
      testPassRate: typeof r.verdicts?.kit_tests_pass === 'boolean' ? (r.verdicts.kit_tests_pass ? 100 : 0) : null,
      codeQualityScore: qualities.length ? Math.round((qualities.reduce((a, b) => a + b, 0) / qualities.length) * 100) : null,
      latencyMs: ms(r.wall_time_s ?? derived.activeTaskS),
      activeTaskMs: derived.activeTaskMs,
      timeLimitMs: derived.timeLimitMs,
      totalElapsedMs: derived.totalElapsedMs,
      inputTokens: int(t.input_tokens),
      outputTokens: int(t.output_tokens),
      cacheReadTokens: int(t.cache_read_tokens),
      cacheWriteTokens: int(t.cache_write_tokens),
      turns: int(t.turns),
      costUsd: micro(t.cost_usd_est), // unknown stays unknown, never zero
      costIsPartial: bool(t.cost_is_partial),
      outcome: r.outcome,
      endReason: r.end_reason ?? null,
      saidDone: r.orchestrator_done?.said_done === true,
      falseDone: bool(r.verdicts?.false_done),
      judgesAgreed: bool(r.verdicts?.agreed_on_task_done),
      neededPerson: int(r.needed_person?.total),
      distinctRoles: roles.distinct,
      singleRoleRun: roles.singleRoleRun,
      filesChanged: int(r.diff?.files_changed),
      linesAdded: int(r.diff?.lines_added),
      linesRemoved: int(r.diff?.lines_removed),
      rawRef,
      startedAt: derived.startedAt,
      completedAt: derived.completedAt,
    }

    const statements: [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]] = [
      replacing ? this.db.update(benchmarkResults).set(row).where(eq(benchmarkResults.id, id))
        : this.db.insert(benchmarkResults).values(row),
    ]
    if (replacing) {
      for (const table of [runRoleUsage, runChecks, runEvents, judgeReviews]) {
        statements.push(this.db.delete(table).where(eq(table.benchmarkResultId, id)))
      }
    }

    const byRole = r.ai?.by_role ?? []
    if (byRole.length) {
      statements.push(this.db.insert(runRoleUsage).values(
        byRole.map((x) => ({
          id: nanoid(),
          benchmarkResultId: id,
          role: x.role,
          accountLabel: x.account ?? null, // already a label: redactRun replaced it
          modelId: x.model ?? null,
          turns: int(x.turns),
          inputTokens: int(x.input_tokens),
          outputTokens: int(x.output_tokens),
          cacheReadTokens: int(x.cache_read_tokens),
          cacheWriteTokens: int(x.cache_write_tokens),
          seconds: int(x.seconds),
          costUsd: micro(x.cost_usd_est),
        })),
      ))
    }

    const checks = collectRunChecks(r)
    if (checks.length) {
      statements.push(this.db.insert(runChecks).values(
        checks.map((c) => ({
          id: nanoid(),
          benchmarkResultId: id,
          checkId: c.id,
          kind: c.kind,
          pass: c.ok,
          passedCount: int(c.passed ?? (c.id === 'acceptance_tests' ? derived.acceptancePassed : null)),
          totalCount: int(c.total ?? (c.id === 'acceptance_tests' ? derived.acceptanceTotal : null)),
          detail: c.detail ? c.detail.slice(0, 2000) : null,
        })),
      ))
    }

    const events = [
      ...(r.needed_person?.list ?? []).map((e) => {
        const x = e as Record<string, unknown>
        return {
          kind: String(x.kind ?? 'interruption'),
          stage: typeof x.stage === 'string' ? x.stage : null,
          askedBy: typeof x.asked_by === 'string' ? x.asked_by : null,
          question: typeof x.title === 'string' ? x.title : null,
          answer: typeof x.answer === 'string' ? x.answer : null,
          detectedBy: null,
          beforeBuilding: bool(typeof x.before_building === 'boolean' ? x.before_building : null),
        }
      }),
      ...exchanges.map((e) => {
        const x = e as Record<string, unknown>
        const said = x.agent_said ?? x.claude_said
        return {
          kind: String(x.kind ?? x.action ?? 'question'),
          stage: null,
          askedBy: 'model',
          question: typeof said === 'string' ? said.slice(0, 2000) : null,
          answer: typeof x.person_said === 'string' ? x.person_said.slice(0, 2000) : null,
          detectedBy: 'person_model',
          beforeBuilding: bool(typeof x.before_building === 'boolean' ? x.before_building : null),
        }
      }),
    ]
    if (events.length) {
      statements.push(this.db
        .insert(runEvents)
        .values(events.map((e, i) => ({ id: nanoid(), benchmarkResultId: id, seq: i + 1, ...e }))))
    }

    if (judged.length || Object.keys(r.verdicts?.judges ?? {}).length) {
      statements.push(this.db.insert(judgeReviews).values(
        Object.entries(r.verdicts?.judges ?? {}).map(([name, j]) => ({
          id: nanoid(),
          benchmarkResultId: id,
          judgeModel: j.model ?? 'unknown',
          judgeRole: name,
          score: typeof j.quality === 'number' ? Math.round(j.quality * 100) : 0,
          weight: 1000,
          reasoning: j.reasons ?? null,
          criticalIssues: j.scores == null ? null : JSON.stringify(j.scores),
          taskDone: bool(j.task_done),
          testsPass: bool(j.tests_pass),
          testsEvidence: j.tests_evidence ?? null,
          status: j.status ?? null,
          changedItsCopy: bool(j.changed_its_copy),
          rubricVersion: j.rubric_version ?? null,
          seconds: int(j.seconds),
          costUsd: micro(j.cost_usd_est),
        })),
      ))
    }
    await this.db.batch(statements)
  }

  /** Batch facts that come from its runs: counts, ranking, app version. */
  private async refreshBatch(batchId: string, r: RunFile) {
    const rows = await this.db
      .select({ modelId: benchmarkResults.modelId, taskId: benchmarkResults.taskId })
      .from(benchmarkResults)
      .where(eq(benchmarkResults.runId, batchId))
    const batch = await this.db.select().from(benchmarkRuns).where(eq(benchmarkRuns.id, batchId))
    await this.db
      .update(benchmarkRuns)
      .set({
        totalModels: new Set(rows.map((x) => x.modelId)).size,
        totalTasks: new Set(rows.map((x) => x.taskId)).size,
        rankingId: batch[0]?.rankingId ?? r.ranking?.id ?? null,
        appVersion: batch[0]?.appVersion ?? r.app?.version ?? null,
        driver: batch[0]?.driver ?? r.driver ?? null,
      })
      .where(eq(benchmarkRuns.id, batchId))
  }
}

export { accountLabel }
