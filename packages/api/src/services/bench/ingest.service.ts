/**
 * Ingest of the kit's results files (B2). A batch is a `benchmarkRuns` row, one run a
 * `benchmarkResults` row, with its detail in `runRoleUsage`, `runChecks`, `runEvents` and
 * `judgeReviews`. Mapping: docs/agent-benchmark/ADAPTATION.md.
 *
 * Every file is redacted before anything is stored. Posting the same file twice stores it once;
 * posting a changed file for the same run (a re-score) replaces the old rows.
 */
import { and, asc, desc, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import type { InferInsertModel } from 'drizzle-orm'
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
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
import { getFrozenTask, getRetiredFrozenTask, taskHasAmbiguity, type FrozenTaskBundle, type RetiredFrozenTask } from './tasks'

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
const MAX_MODEL_ALONE_RUNS = 3 // first 3 valid runs per (task, test_version, setup 0, agent, model) count; more are marked extra
const normalizeAgentProvider = (raw: string | null | undefined): string => {
  const s = String(raw ?? 'claude').toLowerCase().trim()
  if (s === 'claude-code-with-person' || s === 'claude-code' || s === 'claude') return 'claude'
  if (s === 'codex-with-person' || s === 'codex') return 'codex'
  if (s === 'antigravity-with-person' || s === 'antigravity' || s === 'agy') return 'antigravity'
  return s || 'claude'
}
const extractRunEffort = (r: RunFile): string => {
  const direct = r.claude_code?.effort ?? r.codex?.effort ?? r.antigravity?.effort ?? r.effort
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const cmd = String(r.claude_code?.command ?? r.codex?.command ?? r.antigravity?.command ?? '')
  const m = /--effort\s+([A-Za-z0-9_.-]+)/.exec(cmd)
  return m ? m[1] : 'default'
}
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
  retired: RetiredFrozenTask | null
}

const HEX64 = /^[a-f0-9]{64}$/
const isPresent = (v: string | null | undefined): v is string => v !== undefined && v !== null

/**
 * Validates task version, starter checksum, and ticket provenance strictly.
 * - Any present hash/version field (including empty string) is validated; empty string is a conflict, not absent.
 * - Top-level and nested version/checksum fields must agree when both are present.
 * - Published frozen versions take canonical ticket and starter checksum from the frozen bundle,
 *   and refuse records whose ticket or checksum disagrees.
 * - Retired frozen versions remain importable for historical runs / backfill (checked via sha256 + ticketSha256),
 *   while GET /v1/bench/tasks/:task/:version serves only active versions.
 * - Genuinely unversioned legacy records (no version and no starter checksum) are accepted.
 */
async function verifyProvenance(raw: RunFile, redacted: RunFile): Promise<VerifiedProvenance> {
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
    return { slug: redactedSlug, version: 'unversioned', starterSha256: null, frozen: null, retired: null }
  }

  const frozen = getFrozenTask(rawSlug, version)
  if (frozen) {
    if (starterSha !== null && starterSha !== frozen.sha256) {
      throw new IngestError(`Starter checksum mismatch for ${frozen.task}@${version}`, 400)
    }
    if (isPresent(raw.task.request) && raw.task.request !== frozen.ticket) {
      throw new IngestError(`Task ticket mismatch for ${frozen.task}@${version}`, 400)
    }
    return { slug: frozen.task, version: frozen.version, starterSha256: frozen.sha256, frozen, retired: null }
  }

  const retired = getRetiredFrozenTask(rawSlug, version)
  if (retired) {
    if (starterSha !== null && starterSha !== retired.sha256) {
      throw new IngestError(`Starter checksum mismatch for ${retired.task}@${version}`, 400)
    }
    if (isPresent(raw.task.request) && (await sha256Hex(raw.task.request)) !== retired.ticketSha256) {
      throw new IngestError(`Task ticket mismatch for ${retired.task}@${version}`, 400)
    }
    return { slug: retired.task, version: retired.version, starterSha256: retired.sha256, frozen: null, retired }
  }

  // Never echo raw unredacted task identifiers in API errors.
  throw new IngestError(`Unknown frozen task version: ${redactedSlug}@${version}`, 400)
}
const when = (iso: string | null | undefined) => {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d
}

export function checkKind(id: string): string {
  if (id === 'ui_quality') return 'ui_quality'
  if (/ambigu/i.test(id)) return 'ambiguity'
  if (/accept/i.test(id)) return 'acceptance'
  if (/regress/i.test(id)) return 'regression'
  if (/lint/i.test(id)) return 'lint'
  if (/test/i.test(id)) return 'test'
  if (/quality/i.test(id)) return 'quality'
  return 'guard'
}

const AGENT_STARTERS = new Set(['agent', 'model', 'orchestrator', 'assistant', 'claude', 'codex', 'gemini'])

interface QuestionEventInput {
  at?: string | number | null
  kind?: string | null
  action?: string | null
  asked_by?: string | null
  initiated_by?: string | null
  prompted?: boolean | null
  before_building?: boolean | null
  about_ambiguity?: boolean | null
}

function classifyInitiator(e: QuestionEventInput): 'agent' | 'non_agent' | 'unknown' {
  const askedBy = e.asked_by?.trim().toLowerCase() || ''
  const initiatedBy = e.initiated_by?.trim().toLowerCase() || ''
  if (askedBy && initiatedBy) {
    const aClass = AGENT_STARTERS.has(askedBy) ? 'agent' : 'non_agent'
    const iClass = AGENT_STARTERS.has(initiatedBy) ? 'agent' : 'non_agent'
    if (aClass !== iClass) {
      throw new IngestError(
        `Conflicting question starter fields (asked_by="${e.asked_by}" vs initiated_by="${e.initiated_by}")`,
        400,
      )
    }
  }
  if (e.prompted === true) return 'non_agent'
  const starter = askedBy || initiatedBy
  if (!starter) return 'unknown'
  return AGENT_STARTERS.has(starter) ? 'agent' : 'non_agent'
}

function isQuestionEvent(e: QuestionEventInput): boolean {
  if (e.action === 'end') return false
  return e.kind === 'clarification' || e.kind === 'question'
}

function eventAtSeconds(rawAt: unknown, startedAt: Date | null): number | null {
  if (typeof rawAt === 'number' && Number.isFinite(rawAt)) return Math.max(0, Math.round(rawAt))
  if (typeof rawAt === 'string' && startedAt) {
    const parsed = when(rawAt)
    if (parsed) return Math.max(0, Math.round((parsed.getTime() - startedAt.getTime()) / 1000))
  }
  return null
}

function validateCountBounds(
  label: string,
  passed: number | null | undefined,
  total: number | null | undefined,
  failed?: number | null | undefined,
): void {
  for (const [name, val] of [['passed', passed], ['total', total], ['failed', failed]] as const) {
    if (val === null || val === undefined) continue
    if (!Number.isInteger(val) || val < 0) {
      throw new IngestError(`Invalid ${label} ${name} count: ${val}`, 400)
    }
  }
  if (typeof passed === 'number' && typeof total === 'number' && passed > total) {
    throw new IngestError(`Invalid ${label} counts: passed (${passed}) exceeds total (${total})`, 400)
  }
  if (typeof failed === 'number' && typeof total === 'number' && failed > total) {
    throw new IngestError(`Invalid ${label} counts: failed (${failed}) exceeds total (${total})`, 400)
  }
  if (typeof passed === 'number' && typeof failed === 'number' && typeof total === 'number' && passed + failed > total) {
    throw new IngestError(`Invalid ${label} counts: passed (${passed}) + failed (${failed}) exceeds total (${total})`, 400)
  }
}

/**
 * Evaluates question/clarification events to determine whether the agent asked about the task's
 * ambiguity unprompted before building.
 * - Credits `true` ONLY when an event has `about_ambiguity === true`, is explicitly started by
 *   the agent (`asked_by`/`initiated_by` in AGENT_STARTERS and `prompted !== true`), and has
 *   `before_building === true`.
 * - Returns `false` when no event qualifies and every question event is definitively ruled out
 *   (or `person_exchanges` is present with zero question events).
 * - Returns `null` when any potentially qualifying event has missing/unknown fields, or when no
 *   question/exchange evidence is present. Never guesses `true`.
 */
function fieldsCompatible(a: unknown, b: unknown): boolean {
  if (a === undefined || a === null || b === undefined || b === null) return true
  return a === b
}

/**
 * Deduplicate `needed_person.list` entries that are copies of a `person_exchanges` entry.
 * - Distinct `question_id` / `message_id` / `request_id` / `task_id` values NEVER deduplicate.
 * - Only per-question stable IDs (`question_id`, `message_id`, `request_id`) prove identity on their own;
 *   a shared `task_id` alone does NOT prove identity.
 * - Any content or exact-timestamp fallback requires matching `prompted`, initiator (`asked_by` / `initiated_by`),
 *   and timing/ambiguity attribution — NEVER solely same `kind` within the same rounded second.
 */
function filterDuplicateNeededPersonEntries(r: RunFile) {
  const neededList = r.needed_person?.list ?? []
  const exchanges = r.person_exchanges ?? []
  if (neededList.length === 0 || exchanges.length === 0) return neededList

  const nonEmptyStr = (v: unknown): string => (typeof v === 'string' && v.trim() ? v.trim() : '')
  const usedExchangeIdx = new Set<number>()
  return neededList.filter((np) => {
    const npRec = np as Record<string, unknown>
    const npKind = String(np.kind ?? '')
    const npTitle = typeof npRec.title === 'string' ? npRec.title.trim().toLowerCase() : ''
    const npQid = nonEmptyStr(np.question_id)
    const npMid = nonEmptyStr(np.message_id)
    const npRid = nonEmptyStr(np.request_id)
    const npTid = nonEmptyStr(np.task_id)
    const npAskedBy = nonEmptyStr(np.asked_by).toLowerCase() || null
    const npInitiatedBy = nonEmptyStr(np.initiated_by).toLowerCase() || null
    const npStarter = npAskedBy ?? npInitiatedBy
    const npInitiatorClass = classifyInitiator(np)

    const matchIdx = exchanges.findIndex((ex, idx) => {
      if (usedExchangeIdx.has(idx)) return false
      if (ex.action === 'end') return false
      const exRec = ex as Record<string, unknown>
      const exKind = String(ex.kind ?? ex.action ?? '')
      if (npKind !== exKind) return false

      const exQid = nonEmptyStr(ex.question_id)
      const exMid = nonEmptyStr(ex.message_id)
      const exRid = nonEmptyStr(ex.request_id)
      const exTid = nonEmptyStr(ex.task_id)

      // Different stable IDs prove different events and must NEVER be deduped.
      if (npQid && exQid && npQid !== exQid) return false
      if (npMid && exMid && npMid !== exMid) return false
      if (npRid && exRid && npRid !== exRid) return false
      if (npTid && exTid && npTid !== exTid) return false

      // 1. Exact per-question stable ID match (shared task_id alone does NOT prove identity).
      const idMatch =
        (Boolean(npQid) && npQid === exQid) ||
        (Boolean(npMid) && npMid === exMid) ||
        (Boolean(npRid) && npRid === exRid)
      if (idMatch) return true

      // Ensure prompted, initiator, and timing/ambiguity attribution match before content or timestamp fallback.
      if ((np.prompted === true) !== (ex.prompted === true)) return false
      if (!fieldsCompatible(np.prompted, ex.prompted)) return false
      const exAskedBy = nonEmptyStr(ex.asked_by).toLowerCase() || null
      const exInitiatedBy = nonEmptyStr(ex.initiated_by).toLowerCase() || null
      if (!fieldsCompatible(npAskedBy, exAskedBy)) return false
      if (!fieldsCompatible(npInitiatedBy, exInitiatedBy)) return false
      const exStarter = exAskedBy ?? exInitiatedBy
      if (npStarter !== exStarter) return false
      if (npInitiatorClass !== classifyInitiator(ex)) return false
      if (
        !fieldsCompatible(np.before_building, ex.before_building) ||
        !fieldsCompatible(np.about_ambiguity, ex.about_ambiguity)
      ) {
        return false
      }

      // 2. Exact non-empty content match
      const exSaidRaw = exRec.agent_said ?? exRec.claude_said
      const exSaid = typeof exSaidRaw === 'string' ? exSaidRaw.trim().toLowerCase() : ''
      if (npTitle && exSaid && npTitle === exSaid) return true

      // 3. Exact raw ISO timestamp match (e.g. legacy Setup 0 where both arrays got the same `exchangeAt = nowIso()`,
      //    and needed_person had no title text). Never match distinct non-empty titles or rounded seconds.
      if (!npTitle && typeof np.at === 'string' && typeof ex.at === 'string' && np.at === ex.at) {
        return true
      }
      return false
    })
    if (matchIdx >= 0) {
      usedExchangeIdx.add(matchIdx)
      return false
    }
    return true
  })
}

function evaluateAskedBeforeBuildingFromEvents(r: RunFile): { value: boolean | null; hasQuestionEvents: boolean } {
  const dedupedNeeded = filterDuplicateNeededPersonEntries(r)
  const allEvents: QuestionEventInput[] = [
    ...(r.person_exchanges ?? []),
    ...dedupedNeeded,
  ]
  const questionEvents = allEvents.filter(isQuestionEvent)

  let qualified = false
  let hasUnknownCandidate = false
  for (const e of questionEvents) {
    const initiator = classifyInitiator(e)
    const about = e.about_ambiguity === true ? true : e.about_ambiguity === false ? false : null
    const before = e.before_building === true ? true : e.before_building === false ? false : null

    if (about === true && initiator === 'agent' && before === true) {
      qualified = true
      continue
    }
    // Ruled out if any of the 3 criteria is explicitly false / non-agent.
    if (about === false || initiator === 'non_agent' || before === false) {
      continue
    }
    // Otherwise at least one criterion is unknown, so this event could neither be credited nor ruled out.
    hasUnknownCandidate = true
  }

  if (qualified) return { value: true, hasQuestionEvents: true }
  if (hasUnknownCandidate) return { value: null, hasQuestionEvents: true }
  if (questionEvents.length > 0) return { value: false, hasQuestionEvents: true }
  if (Array.isArray(r.person_exchanges)) return { value: false, hasQuestionEvents: false }
  return { value: null, hasQuestionEvents: false }
}

export interface CollectedCheck {
  id: string
  kind: string
  ok: boolean
  passed?: number | null
  total?: number | null
  incomplete?: boolean | null
  detail?: string | null
}

interface VerifiedAmbiguity {
  askedBeforeBuilding: boolean | null
  ambiguityBehaviourPassed: boolean | null
  checks: CollectedCheck[]
}

/**
 * Merges every check source (`kit_checks.checks`, `ambiguity.checks`, `kit_checks.ambiguity.checks`)
 * and validates ALL merged ambiguity checks and summaries AFTER merging:
 * - Tasks without ambiguity (e.g. `sheet-ops`) always report `null` ("not measured"), never `false`.
 * - (a) summary (`asked_before_building`, `ambiguity.asked_before_building`) vs events -> 400 on conflict;
 *   positive summary with question events present requires at least one qualifying event.
 * - (b) merged ambiguity checks validated AFTER merging across sources; checks with `incomplete: true`
 *   or `0/0` (`total === 0`) MUST NOT pass (`ok: true` -> 400).
 */
function verifyAndDeriveAmbiguity(r: RunFile, taskSlug: string): VerifiedAmbiguity {
  const hasAmb = taskHasAmbiguity(taskSlug)

  // --- (a) asked_before_building ---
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
  const summaryAsked =
    typeof r.asked_before_building === 'boolean'
      ? r.asked_before_building
      : typeof r.ambiguity?.asked_before_building === 'boolean'
        ? r.ambiguity.asked_before_building
        : null
  const { value: eventsAsked, hasQuestionEvents } = evaluateAskedBeforeBuildingFromEvents(r)
  if (hasAmb) {
    if (summaryAsked !== null && eventsAsked !== null && summaryAsked !== eventsAsked) {
      throw new IngestError(
        `Conflicting asked_before_building summary (${summaryAsked}) vs events (${eventsAsked})`,
        400,
      )
    }
    if (summaryAsked === true && hasQuestionEvents && eventsAsked !== true) {
      throw new IngestError(
        'Conflicting asked_before_building summary (true) with question events that do not prove an unprompted agent ambiguity question before building',
        400,
      )
    }
  }
  const askedBeforeBuilding = hasAmb ? (eventsAsked ?? summaryAsked) : null

  // --- (b) ambiguity checked_by behaviour: MERGE first, then VALIDATE merged checks ---
  const byId = new Map<string, CollectedCheck>()
  const addCheck = (
    c: { id: string; ok: boolean; passed?: number | null; total?: number | null; incomplete?: boolean | null; detail?: string | null },
    forcedKind?: string,
  ) => {
    const kind = forcedKind ?? checkKind(c.id)
    const prev = byId.get(c.id)
    if (prev) {
      if (prev.ok !== c.ok) {
        throw new IngestError(`Conflicting check result for "${c.id}"`, 400)
      }
      if (typeof prev.passed === 'number' && typeof c.passed === 'number' && prev.passed !== c.passed) {
        throw new IngestError(`Conflicting passed count for check "${c.id}"`, 400)
      }
      if (typeof prev.total === 'number' && typeof c.total === 'number' && prev.total !== c.total) {
        throw new IngestError(`Conflicting total count for check "${c.id}"`, 400)
      }
      if (typeof prev.incomplete === 'boolean' && typeof c.incomplete === 'boolean' && prev.incomplete !== c.incomplete) {
        throw new IngestError(`Conflicting incomplete flag for check "${c.id}"`, 400)
      }
      if (kind === 'ambiguity') prev.kind = 'ambiguity'
      if (prev.passed == null && c.passed != null) prev.passed = c.passed
      if (prev.total == null && c.total != null) prev.total = c.total
      if (prev.incomplete == null && c.incomplete != null) prev.incomplete = c.incomplete
      if (!prev.detail && c.detail) prev.detail = c.detail
      return
    }
    byId.set(c.id, {
      id: c.id,
      kind,
      ok: c.ok,
      passed: c.passed,
      total: c.total,
      incomplete: c.incomplete,
      detail: c.detail,
    })
  }

  for (const c of r.kit_checks?.checks ?? []) addCheck(c)
  for (const c of r.ambiguity?.checks ?? []) addCheck(c, 'ambiguity')
  for (const c of r.kit_checks?.ambiguity?.checks ?? []) addCheck(c, 'ambiguity')
  // The kit's leak audit (benchmark/README.md "Sandbox"): one check, failed when the run left
  // something on the machine outside its sandbox. Such a run is a setup problem, never a pass.
  if (r.machine_leaks) {
    const leaks = r.machine_leaks.leaks ?? []
    addCheck(
      {
        id: 'machine_leaks',
        ok: r.machine_leaks.clean === true && leaks.length === 0,
        passed: null,
        total: leaks.length,
        detail: leaks.length
          ? leaks.map((l) => `${l.kind ?? 'leak'} ${l.where ?? '?'}${l.detail ? `: ${l.detail}` : ''}${l.cleaned ? ' (cleaned)' : ''}`).join(' | ').slice(0, 2000)
          : 'clean',
      },
      'machine_leak',
    )
  } else if (r.sandbox) {
    // A sandboxed run whose audit never finished (the runner was killed in between): fail closed.
    addCheck({ id: 'machine_leaks', ok: false, passed: null, total: null, detail: 'the leak audit did not finish' }, 'machine_leak')
  }

  const checks = [...byId.values()]
  const ambiguityChecks = checks.filter((c) => c.kind === 'ambiguity')
  const acceptanceIncomplete =
    r.kit_checks?.acceptance?.incomplete === true ||
    checks.some((c) => c.kind === 'acceptance' && c.incomplete === true)

  // Validate EVERY merged ambiguity check AFTER merging across all sources,
  // carrying incomplete acceptance through to ambiguity checks derived from it.
  for (const c of ambiguityChecks) {
    validateCountBounds(`ambiguity check "${c.id}"`, c.passed, c.total)
    const effectiveIncomplete = c.incomplete === true || acceptanceIncomplete
    if (effectiveIncomplete && c.ok) {
      throw new IngestError(`Incomplete ambiguity or acceptance check "${c.id}" cannot have ok=true`, 400)
    }
    if (c.total === 0 && c.ok) {
      throw new IngestError(`Ambiguity check "${c.id}" with 0/0 results cannot pass`, 400)
    }
    if (typeof c.passed === 'number' && typeof c.total === 'number' && c.total > 0) {
      if (c.ok && c.passed !== c.total) {
        throw new IngestError(
          `Conflicting ambiguity check "${c.id}": ok=true but passed (${c.passed}) !== total (${c.total})`,
          400,
        )
      }
      if (!c.ok && c.passed === c.total && !effectiveIncomplete) {
        throw new IngestError(
          `Conflicting ambiguity check "${c.id}": ok=false but passed (${c.passed}) === total (${c.total})`,
          400,
        )
      }
    }
  }

  const mergedChecksPass =
    ambiguityChecks.length > 0
      ? ambiguityChecks.every((c) => c.ok && c.incomplete !== true && !acceptanceIncomplete && c.total !== 0)
      : null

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
  const summaryPass =
    typeof r.ambiguity?.checked_by_pass === 'boolean'
      ? r.ambiguity.checked_by_pass
      : typeof r.kit_checks?.ambiguity?.pass === 'boolean'
        ? r.kit_checks.ambiguity.pass
        : null

  // Validate per-source count bounds, then combine ALL numeric fields from EVERY source
  // (including split counts like top-level passed + nested total) into one validated total.
  validateCountBounds('ambiguity', r.ambiguity?.checked_by_passed, r.ambiguity?.checked_by_total)
  validateCountBounds(
    'kit_checks.ambiguity',
    r.kit_checks?.ambiguity?.passed,
    r.kit_checks?.ambiguity?.total,
    r.kit_checks?.ambiguity?.failed,
  )

  const passedEntries: Array<{ label: string; value: number }> = []
  const totalEntries: Array<{ label: string; value: number }> = []
  const failedEntries: Array<{ label: string; value: number }> = []

  if (typeof r.ambiguity?.checked_by_passed === 'number') {
    passedEntries.push({ label: 'ambiguity.checked_by_passed', value: r.ambiguity.checked_by_passed })
  }
  if (typeof r.ambiguity?.checked_by_total === 'number') {
    totalEntries.push({ label: 'ambiguity.checked_by_total', value: r.ambiguity.checked_by_total })
  }
  if (typeof r.kit_checks?.ambiguity?.passed === 'number') {
    passedEntries.push({ label: 'kit_checks.ambiguity.passed', value: r.kit_checks.ambiguity.passed })
  }
  if (typeof r.kit_checks?.ambiguity?.total === 'number') {
    totalEntries.push({ label: 'kit_checks.ambiguity.total', value: r.kit_checks.ambiguity.total })
  }
  if (typeof r.kit_checks?.ambiguity?.failed === 'number') {
    failedEntries.push({ label: 'kit_checks.ambiguity.failed', value: r.kit_checks.ambiguity.failed })
  }
  if (ambiguityChecks.length > 0) {
    const checksPassed = ambiguityChecks.reduce((s, c) => s + (typeof c.passed === 'number' ? c.passed : (c.ok ? 1 : 0)), 0)
    const checksTotal = ambiguityChecks.reduce((s, c) => s + (typeof c.total === 'number' ? c.total : 1), 0)
    passedEntries.push({ label: 'ambiguity checks', value: checksPassed })
    totalEntries.push({ label: 'ambiguity checks', value: checksTotal })
  }

  const unifyCount = (kind: string, entries: Array<{ label: string; value: number }>): number | null => {
    if (entries.length === 0) return null
    const first = entries[0]
    for (let i = 1; i < entries.length; i++) {
      if (entries[i].value !== first.value) {
        throw new IngestError(
          `Conflicting ambiguity ${kind} counts (${first.label}: ${first.value} vs ${entries[i].label}: ${entries[i].value})`,
          400,
        )
      }
    }
    return first.value
  }

  const combinedPassed = unifyCount('passed', passedEntries)
  const combinedTotal = unifyCount('total', totalEntries)
  const combinedFailed = unifyCount('failed', failedEntries)
  validateCountBounds('combined ambiguity', combinedPassed, combinedTotal, combinedFailed)

  const summaryIncomplete = r.ambiguity?.incomplete === true || r.kit_checks?.ambiguity?.incomplete === true
  const hasAmbiguityEvidence =
    ambiguityChecks.length > 0 ||
    summaryPass !== null ||
    summaryIncomplete ||
    combinedPassed !== null ||
    combinedTotal !== null ||
    combinedFailed !== null
  const anyIncomplete =
    summaryIncomplete ||
    ambiguityChecks.some((c) => c.incomplete === true) ||
    (acceptanceIncomplete && hasAmbiguityEvidence)
  const anyZeroTotal = combinedTotal === 0 || ambiguityChecks.some((c) => c.total === 0)

  if (anyIncomplete && (summaryPass === true || mergedChecksPass === true)) {
    throw new IngestError('Incomplete acceptance or ambiguity checks/summary cannot pass', 400)
  }
  if (anyZeroTotal && (summaryPass === true || mergedChecksPass === true)) {
    throw new IngestError('Ambiguity checks or summary with 0/0 results cannot pass', 400)
  }
  if (combinedPassed === 0 && (summaryPass === true || mergedChecksPass === true)) {
    throw new IngestError('Ambiguity result with 0 passed cannot pass', 400)
  }

  if (summaryPass !== null && mergedChecksPass !== null && summaryPass !== mergedChecksPass) {
    throw new IngestError(
      `Conflicting ambiguity behaviour summary (${summaryPass}) vs checks (${mergedChecksPass})`,
      400,
    )
  }

  let combinedCountPass: boolean | null = null
  if (combinedFailed !== null && combinedFailed > 0) {
    combinedCountPass = false
  } else if (combinedPassed !== null && combinedTotal !== null && combinedTotal > 0) {
    combinedCountPass = !anyIncomplete && combinedPassed === combinedTotal
  }

  if (combinedCountPass !== null) {
    if (summaryPass !== null && summaryPass !== combinedCountPass) {
      throw new IngestError('Conflicting ambiguity behaviour summary vs combined counts', 400)
    }
    if (mergedChecksPass !== null && mergedChecksPass !== combinedCountPass) {
      throw new IngestError('Conflicting ambiguity behaviour checks vs combined counts', 400)
    }
  }

  // Derive FINAL result, then enforce incompleteness and zero-total invariants on it.
  let rawBehaviourPassed: boolean | null =
    mergedChecksPass !== null
      ? mergedChecksPass
      : summaryPass !== null
        ? summaryPass
        : combinedCountPass

  if (anyIncomplete) {
    if (rawBehaviourPassed === true) {
      throw new IngestError('Incomplete ambiguity result cannot pass', 400)
    }
    rawBehaviourPassed = false
  } else if (anyZeroTotal) {
    if (rawBehaviourPassed === true) {
      throw new IngestError('Ambiguity result with 0/0 counts cannot pass', 400)
    }
    rawBehaviourPassed = rawBehaviourPassed === false ? false : null
  }

  const ambiguityBehaviourPassed = hasAmb ? rawBehaviourPassed : null

  return { askedBeforeBuilding, ambiguityBehaviourPassed, checks }
}

function buildRunEvents(r: RunFile, startedAt: Date | null) {
  const exchanges = r.person_exchanges ?? []
  const dedupedNeeded = filterDuplicateNeededPersonEntries(r)
  return [
    ...dedupedNeeded.map((e) => {
      const x = e as Record<string, unknown>
      return {
        at: eventAtSeconds(x.at, startedAt),
        kind: String(x.kind ?? 'interruption'),
        stage: typeof x.stage === 'string' ? x.stage : null,
        askedBy:
          typeof x.asked_by === 'string'
            ? x.asked_by
            : typeof x.initiated_by === 'string'
              ? x.initiated_by
              : null,
        question: typeof x.title === 'string' ? x.title : null,
        answer: typeof x.answer === 'string' ? x.answer : null,
        detectedBy: null as string | null,
        beforeBuilding: bool(typeof x.before_building === 'boolean' ? x.before_building : null),
      }
    }),
    ...exchanges.map((e) => {
      const x = e as Record<string, unknown>
      const said = x.agent_said ?? x.claude_said
      return {
        at: eventAtSeconds(x.at, startedAt),
        kind: String(x.kind ?? x.action ?? 'question'),
        stage: typeof x.stage === 'string' ? x.stage : null,
        askedBy:
          typeof x.asked_by === 'string'
            ? x.asked_by
            : typeof x.initiated_by === 'string'
              ? x.initiated_by
              : null,
        question: typeof said === 'string' ? said.slice(0, 2000) : null,
        answer: typeof x.person_said === 'string' ? x.person_said.slice(0, 2000) : null,
        detectedBy: 'person_model' as string | null,
        beforeBuilding: bool(typeof x.before_building === 'boolean' ? x.before_building : null),
      }
    }),
  ]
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
    private allowOfficialTamma = false,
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
    const { slug, version, frozen, retired } = prov
    const [found] = await this.db
      .select({ id: testBank.id, prompt: testBank.prompt, starterCode: testBank.starterCode })
      .from(testBank)
      .where(and(eq(testBank.slug, slug), eq(testBank.version, version)))
    if (found) {
      const canonicalSha = frozen?.sha256 ?? retired?.sha256 ?? null
      const patch: Partial<{ prompt: string; starterCode: string }> = {}
      if (frozen && !found.prompt) patch.prompt = frozen.ticket
      if (canonicalSha && !found.starterCode) patch.starterCode = JSON.stringify({ sha256: canonicalSha })
      if (Object.keys(patch).length > 0) {
        await this.db.update(testBank).set(patch).where(eq(testBank.id, found.id))
      }
      return found.id
    }
    const id = `${slug}@${version}`
    const canonicalSha = frozen?.sha256 ?? retired?.sha256 ?? null
    await this.db
      .insert(testBank)
      .values({
        id,
        format: 'agent-ticket',
        slug,
        version,
        status: retired ? 'retired' : 'active',
        project: r.task.project ?? null,
        language: 'javascript',
        scenario: r.task.kind ?? 'agent-ticket',
        difficulty: 'unknown',
        title: r.task.title ?? slug,
        description: '',
        prompt: frozen ? frozen.ticket : (r.task.request ?? ''),
        starterCode: canonicalSha ? JSON.stringify({ sha256: canonicalSha }) : null,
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
  ): Promise<{ status: IngestStatus; id: string; runKey: string; isExtra: boolean }> {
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
    if (r.run_kind === 'development') {
      throw new IngestError('Development runs are not imported into test-platform benchmarks; keep them in the local development archive.', 400)
    }
    if (String(r.setup.id) !== '0' && !(r.run_kind === 'official' && this.allowOfficialTamma)) {
      throw new IngestError(
        'Tamma runs (setup != 0) are not imported into test-platform benchmarks until official Tamma benchmarks are released; keep them in the local development archive.',
        400,
      )
    }
    if (r.dry_run !== batch.dryRun) {
      throw new IngestError(`A ${r.dry_run ? 'dry' : 'real'} run cannot go into a ${batch.dryRun ? 'dry' : 'real'} batch`, 409)
    }
    const prov = await verifyProvenance(rawParsed.data, r)
    const amb = verifyAndDeriveAmbiguity(r, prov.slug)

    const rawText = JSON.stringify(redacted)
    const hash = await sha256Hex(rawText)
    const rawRef = `bench/${organizationId}/${batchId}/${encodeURIComponent(r.run_id)}/${hash}.json`

    const [existing] = await this.db
      .select({
        id: benchmarkResults.id,
        rawRef: benchmarkResults.rawRef,
        explicitExtra: benchmarkResults.explicitExtra,
        isExtra: benchmarkResults.isExtra,
      })
      .from(benchmarkResults)
      .where(and(eq(benchmarkResults.runId, batchId), eq(benchmarkResults.runKey, r.run_id)))

    if (existing?.rawRef === rawRef) {
      // Backfill any NULL aggregate or per-check columns from pre-0005/0006/0008 imports in single
      // conditional SQL statements guarded by (id, raw_ref) using COALESCE, so a stale identical
      // reimport can never overwrite a newer run or any already-populated value.
      const derived = this.deriveNewMetrics(r, prov.starterSha256, amb)
      await this.taskFor(r, prov)
      let backfilled = false

      const aggDiffChecks = [
        derived.starterSha256 !== null ? isNull(benchmarkResults.starterSha256) : null,
        derived.testVersion !== null ? isNull(benchmarkResults.testVersion) : null,
        derived.checksVersion !== null ? isNull(benchmarkResults.checksVersion) : null,
        derived.effort !== null ? isNull(benchmarkResults.effort) : null,
        derived.acceptancePassed !== null ? isNull(benchmarkResults.acceptancePassed) : null,
        derived.acceptanceTotal !== null ? isNull(benchmarkResults.acceptanceTotal) : null,
        derived.activeTaskMs !== null ? isNull(benchmarkResults.activeTaskMs) : null,
        derived.timeLimitMs !== null ? isNull(benchmarkResults.timeLimitMs) : null,
        derived.totalElapsedMs !== null ? isNull(benchmarkResults.totalElapsedMs) : null,
        derived.tooSlow !== null ? isNull(benchmarkResults.tooSlow) : null,
        derived.askedBeforeBuilding === null
          ? isNotNull(benchmarkResults.askedBeforeBuilding)
          : or(
              isNull(benchmarkResults.askedBeforeBuilding),
              ne(benchmarkResults.askedBeforeBuilding, derived.askedBeforeBuilding),
            ),
        derived.ambiguityBehaviourPassed === null
          ? isNotNull(benchmarkResults.ambiguityBehaviourPassed)
          : or(
              isNull(benchmarkResults.ambiguityBehaviourPassed),
              ne(benchmarkResults.ambiguityBehaviourPassed, derived.ambiguityBehaviourPassed),
            ),
        ne(benchmarkResults.answerMode, derived.answerMode),
      ].filter((x): x is NonNullable<typeof x> => x !== null)

      if (aggDiffChecks.length > 0) {
        const updatedAgg = await this.db
          .update(benchmarkResults)
          .set({
            starterSha256: sql`COALESCE(${benchmarkResults.starterSha256}, ${derived.starterSha256})`,
            testVersion: sql`COALESCE(${benchmarkResults.testVersion}, ${derived.testVersion})`,
            checksVersion: sql`COALESCE(${benchmarkResults.checksVersion}, ${derived.checksVersion})`,
            effort: sql`COALESCE(${benchmarkResults.effort}, ${derived.effort})`,
            acceptancePassed: sql`COALESCE(${benchmarkResults.acceptancePassed}, ${derived.acceptancePassed})`,
            acceptanceTotal: sql`COALESCE(${benchmarkResults.acceptanceTotal}, ${derived.acceptanceTotal})`,
            activeTaskMs: sql`COALESCE(${benchmarkResults.activeTaskMs}, ${derived.activeTaskMs})`,
            timeLimitMs: sql`COALESCE(${benchmarkResults.timeLimitMs}, ${derived.timeLimitMs})`,
            totalElapsedMs: sql`COALESCE(${benchmarkResults.totalElapsedMs}, ${derived.totalElapsedMs})`,
            tooSlow: sql`COALESCE(${benchmarkResults.tooSlow}, ${derived.tooSlow === null ? null : derived.tooSlow ? 1 : 0})`,
            answerMode: derived.answerMode,
            askedBeforeBuilding: derived.askedBeforeBuilding,
            ambiguityBehaviourPassed: derived.ambiguityBehaviourPassed,
          })
          .where(and(eq(benchmarkResults.id, existing.id), eq(benchmarkResults.rawRef, rawRef), or(...aggDiffChecks)))
          .returning({ id: benchmarkResults.id })
        if (updatedAgg.length > 0) backfilled = true
      }

      // Backfill checks: reclassify stale kinds (e.g. guard -> ambiguity), fill NULL counts,
      // and insert any nested checks missing from pre-0007 imports — all guarded by (id, raw_ref).
      const existingCheckIds = new Set(
        (
          await this.db
            .select({ checkId: runChecks.checkId })
            .from(runChecks)
            .where(eq(runChecks.benchmarkResultId, existing.id))
        ).map((row) => row.checkId),
      )
      for (const c of amb.checks) {
        const passedCount = int(c.passed ?? (c.id === 'acceptance_tests' ? derived.acceptancePassed : null))
        const totalCount = int(c.total ?? (c.id === 'acceptance_tests' ? derived.acceptanceTotal : null))
        if (existingCheckIds.has(c.id)) {
          const checkPreds = [
            ne(runChecks.kind, c.kind),
            passedCount !== null ? isNull(runChecks.passedCount) : null,
            totalCount !== null ? isNull(runChecks.totalCount) : null,
          ].filter((x): x is NonNullable<typeof x> => x !== null)
          const updatedChecks = await this.db
            .update(runChecks)
            .set({
              kind: c.kind,
              passedCount: sql`COALESCE(${runChecks.passedCount}, ${passedCount})`,
              totalCount: sql`COALESCE(${runChecks.totalCount}, ${totalCount})`,
            })
            .where(and(
              eq(runChecks.benchmarkResultId, existing.id),
              eq(runChecks.checkId, c.id),
              sql`EXISTS (SELECT 1 FROM benchmark_results WHERE id = ${existing.id} AND raw_ref = ${rawRef})`,
              or(...checkPreds),
            ))
            .returning({ id: runChecks.id })
          if (updatedChecks.length > 0) backfilled = true
        } else {
          const detailVal = c.detail ? c.detail.slice(0, 2000) : null
          const insertedCheck = await this.db.all<{ id: string }>(sql`
            INSERT INTO run_checks (id, benchmark_result_id, check_id, kind, pass, passed_count, total_count, detail)
            SELECT ${nanoid()}, ${existing.id}, ${c.id}, ${c.kind}, ${c.ok ? 1 : 0}, ${passedCount}, ${totalCount}, ${detailVal}
            WHERE EXISTS (SELECT 1 FROM benchmark_results WHERE id = ${existing.id} AND raw_ref = ${rawRef})
              AND NOT EXISTS (SELECT 1 FROM run_checks WHERE benchmark_result_id = ${existing.id} AND check_id = ${c.id})
            RETURNING id
          `)
          if (insertedCheck.length > 0) backfilled = true
        }
      }

      // Atomically synchronize run_events whenever the sequence, kinds, attribution, or timing differs
      // (including deduplicating legacy [clarification, duplicate, end] -> [clarification, end]),
      // guarded by (id, raw_ref) inside a single D1 batch transaction.
      const events = buildRunEvents(r, derived.startedAt)
      const existingEvents = await this.db
        .select()
        .from(runEvents)
        .where(eq(runEvents.benchmarkResultId, existing.id))
        .orderBy(asc(runEvents.seq))
      const eventsMatch =
        existingEvents.length === events.length &&
        events.every((e, i) => {
          const cur = existingEvents[i]
          return (
            cur.seq === i + 1 &&
            cur.kind === e.kind &&
            (cur.stage ?? null) === (e.stage ?? null) &&
            (cur.at ?? null) === (e.at ?? null) &&
            (cur.askedBy ?? null) === (e.askedBy ?? null) &&
            (cur.detectedBy ?? null) === (e.detectedBy ?? null) &&
            (cur.beforeBuilding ?? null) === (e.beforeBuilding ?? null) &&
            (cur.question ?? null) === (e.question ?? null) &&
            (cur.answer ?? null) === (e.answer ?? null)
          )
        })
      if (!eventsMatch) {
        const rebuildStmts: [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]] = [
          this.db.delete(runEvents).where(and(
            eq(runEvents.benchmarkResultId, existing.id),
            sql`EXISTS (SELECT 1 FROM benchmark_results WHERE id = ${existing.id} AND raw_ref = ${rawRef})`,
          )),
        ]
        for (let i = 0; i < events.length; i++) {
          const e = events[i]
          const seq = i + 1
          rebuildStmts.push(
            this.db.insert(runEvents).select(sql`
              SELECT
                ${nanoid()} AS id,
                ${existing.id} AS benchmark_result_id,
                ${seq} AS seq,
                ${e.at} AS at,
                ${e.kind} AS kind,
                ${e.stage} AS stage,
                ${e.askedBy} AS asked_by,
                ${e.detectedBy} AS detected_by,
                ${e.question} AS question,
                ${e.answer} AS answer,
                ${e.beforeBuilding === null ? null : e.beforeBuilding ? 1 : 0} AS before_building
              WHERE EXISTS (SELECT 1 FROM benchmark_results WHERE id = ${existing.id} AND raw_ref = ${rawRef})
            `),
          )
        }
        await this.db.batch(rebuildStmts)
        // Only mark backfilled if the row still held rawRef (so a concurrent replacement isn't misreported).
        const [stillSame] = await this.db
          .select({ id: benchmarkResults.id })
          .from(benchmarkResults)
          .where(and(eq(benchmarkResults.id, existing.id), eq(benchmarkResults.rawRef, rawRef)))
        if (stillSame) backfilled = true
      }

      const reconciledExtra = await this.reconcileExtraFlags(organizationId, batch.dryRun, await this.taskFor(r, prov), existing.id, r)
      if (reconciledExtra !== Boolean(existing.isExtra)) backfilled = true
      return { status: backfilled ? 'replaced' : 'unchanged', id: existing.id, runKey: r.run_id, isExtra: reconciledExtra }
    }

    if (this.raw) await this.raw.put(rawRef, rawText)
    const taskId = await this.taskFor(r, prov)
    const id = existing?.id ?? nanoid()
    const explicitExtra = r.is_extra === true ? true : r.is_extra === false ? false : Boolean(existing?.explicitExtra)
    await this.writeRun(id, batchId, taskId, prov.starterSha256, rawRef, r, amb, Boolean(existing), explicitExtra, explicitExtra)
    const isExtra = await this.reconcileExtraFlags(organizationId, batch.dryRun, taskId, id, r)
    await this.refreshBatch(batchId, r)
    return { status: existing ? 'replaced' : 'new', id, runKey: r.run_id, isExtra }
  }

  /**
   * Deterministically reconcile the max-3 cap AFTER writing so concurrent imports cannot race for
   * the 3rd slot, and identical reimports of historical over-cap rows get marked extra as well.
   * Orders all valid setup-0 runs for the normalized key by (startedAt ASC, createdAt ASC, id ASC):
   * the first 3 remain non-extra (unless explicitly flagged is_extra) and any 4th+ is marked extra.
   */
  private async reconcileExtraFlags(
    organizationId: string,
    dryRun: boolean,
    taskId: string,
    currentId: string,
    r: RunFile,
  ): Promise<boolean> {
    if (String(r.setup.id) !== '0') return false
    const testVersion = typeof r.test_version === 'string' && /^v\d+$/.test(r.test_version.trim()) ? r.test_version.trim() : null
    const targetProvider = normalizeAgentProvider(r.orchestrator.provider ?? r.driver)
    const targetEffort = extractRunEffort(r)
    const rows = await this.db
      .select({
        id: benchmarkResults.id,
        modelProvider: benchmarkResults.modelProvider,
        effort: benchmarkResults.effort,
        startedAt: benchmarkResults.startedAt,
        createdAt: benchmarkResults.createdAt,
        explicitExtra: benchmarkResults.explicitExtra,
        isExtra: benchmarkResults.isExtra,
      })
      .from(benchmarkResults)
      .innerJoin(benchmarkRuns, eq(benchmarkResults.runId, benchmarkRuns.id))
      .where(
        and(
          eq(benchmarkRuns.organizationId, organizationId),
          eq(benchmarkRuns.dryRun, dryRun),
          eq(benchmarkResults.taskId, taskId),
          testVersion === null ? isNull(benchmarkResults.testVersion) : eq(benchmarkResults.testVersion, testVersion),
          eq(benchmarkResults.setupId, '0'),
          eq(benchmarkResults.modelId, r.orchestrator.model),
          ne(benchmarkResults.outcome, 'setup_problem'),
          ne(benchmarkResults.outcome, 'not_started'),
        ),
      )
      .orderBy(asc(benchmarkResults.startedAt), asc(benchmarkResults.createdAt), asc(benchmarkResults.runKey), asc(benchmarkResults.id))

    const matching = rows.filter(
      (row) => normalizeAgentProvider(row.modelProvider) === targetProvider && (row.effort ?? 'default') === targetEffort,
    )
    let counted = 0
    let currentExtra = Boolean(r.is_extra === true)
    for (const row of matching) {
      const explicitExtra = Boolean(row.explicitExtra) || (row.id === currentId && r.is_extra === true)
      const shouldBeExtra = explicitExtra || counted >= MAX_MODEL_ALONE_RUNS
      if (!shouldBeExtra) counted++
      if (row.id === currentId) currentExtra = shouldBeExtra
      if (shouldBeExtra !== Boolean(row.isExtra)) {
        await this.db.update(benchmarkResults).set({ isExtra: shouldBeExtra }).where(eq(benchmarkResults.id, row.id))
      }
    }
    return currentExtra
  }

  private deriveNewMetrics(r: RunFile, starterSha256: string | null, amb: VerifiedAmbiguity) {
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
    const exchanges = r.person_exchanges ?? []
    const hasNeededPerson = (r.needed_person?.total ?? 0) > 0 || (r.needed_person?.list?.length ?? 0) > 0
    const withPerson =
      r.driver === 'ui' ||
      r.driver === 'cli' ||
      exchanges.length > 0 ||
      /with-person$/.test(r.driver ?? '') ||
      hasNeededPerson
    const rawTestVer = typeof r.test_version === 'string' && /^v\d+$/.test(r.test_version.trim()) ? r.test_version.trim() : null
    const rawChecksVer = (r.checks_version ?? r.task.tests_version ?? null)
    const trimmedChecks = typeof rawChecksVer === 'string' && rawChecksVer.trim() ? rawChecksVer.trim() : null
    const checksVersion = trimmedChecks
      ? (/^[a-f0-9]{64}$/i.test(trimmedChecks) ? trimmedChecks.slice(0, 12) : trimmedChecks.slice(0, 64))
      : null
    return {
      starterSha256,
      testVersion: rawTestVer,
      checksVersion,
      effort: extractRunEffort(r),
      acceptancePassed: acceptance.passed,
      acceptanceTotal: acceptance.total,
      activeTaskS,
      activeTaskMs: ms(activeTaskS),
      timeLimitMs: ms(timeLimitS),
      totalElapsedMs: ms(totalElapsedS),
      tooSlow,
      answerMode: withPerson ? 'with_person' : 'one_shot',
      withPerson,
      askedBeforeBuilding: amb.askedBeforeBuilding,
      ambiguityBehaviourPassed: amb.ambiguityBehaviourPassed,
      startedAt,
      completedAt,
    }
  }

  private async writeRun(
    id: string,
    batchId: string,
    taskId: string,
    starterSha256: string | null,
    rawRef: string,
    r: RunFile,
    amb: VerifiedAmbiguity,
    replacing: boolean,
    explicitExtra: boolean,
    isExtra: boolean,
  ) {
    const t = r.ai?.totals ?? {}
    const judged = Object.entries(r.verdicts?.judges ?? {}).filter(([, j]) => j.status === 'judged')
    const qualities = judged.map(([, j]) => j.quality).filter((q): q is number => typeof q === 'number')
    const exchanges = r.person_exchanges ?? []
    const roles = rolesUsed(r)
    const derived = this.deriveNewMetrics(r, starterSha256, amb)

    const row = {
      id,
      runId: batchId,
      runKey: r.run_id,
      taskId,
      starterSha256: derived.starterSha256,
      testVersion: derived.testVersion,
      checksVersion: derived.checksVersion,
      effort: derived.effort,
      explicitExtra,
      isExtra,
      modelId: r.orchestrator.model,
      modelName: r.orchestrator.model,
      modelProvider: r.orchestrator.provider ?? r.driver ?? null,
      agentVersion: r.claude_code_version ?? r.app?.version ?? null,
      setupId: String(r.setup.id),
      setupLabel: r.setup.label ?? null,
      runIndex: r.run_index ?? null,
      answerMode: derived.answerMode,
      personReplies:
        derived.withPerson && (Array.isArray(r.person_exchanges) || (r.driver !== 'ui' && r.driver !== 'cli'))
          ? exchanges.filter((x) => x.action === 'answer').length
          : null,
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

    // Cloudflare D1 caps bind parameters at 100 per SQL statement; chunk multi-row inserts
    // within the same atomic D1 batch so runs with >=10 events or >=13 checks never hit
    // `D1_ERROR: too many SQL variables`.
    // Cloudflare D1 caps bind parameters at 100 per SQL statement. Insert multi-row
    // values in chunks sized from the real per-row parameter count, all inside the
    // same atomic batch, so large runs never hit `D1_ERROR: too many SQL variables`.
    const D1_MAX_PARAMS = 100
    const pushChunkedInsert = <TTable extends SQLiteTable>(table: TTable, rows: InferInsertModel<TTable>[]) => {
      if (!rows.length) return
      const perRow = this.db.insert(table).values([rows[0]] as any).toSQL().params.length
      const size = Math.max(1, Math.floor(D1_MAX_PARAMS / Math.max(1, perRow)))
      for (let i = 0; i < rows.length; i += size) {
        statements.push(this.db.insert(table).values(rows.slice(i, i + size) as any))
      }
    }

    const isRealModel = (m: unknown): m is string =>
      typeof m === 'string' && m.trim().length > 0 && m !== '(account default)' && m !== 'unknown' && m !== 'undefined'
    const resolveIngestRoleModel = (role: string, account: string | null, model: string | null | undefined): string | null => {
      if (isRealModel(model)) return model
      const sm = (r as Record<string, unknown>).stage_models as Record<string, Record<string, unknown>> | undefined
      const used = sm?.[role]
      if (used && typeof used === 'object') {
        const parsed = Object.keys(used).map((k) => {
          const i = k.indexOf('/')
          return i >= 0 ? { acct: k.slice(0, i), mod: k.slice(i + 1) } : { acct: null, mod: k }
        }).filter((x) => isRealModel(x.mod))
        if (account) {
          const exact = parsed.filter((x) => x.acct === account)
          if (exact.length === 1) return exact[0].mod
        }
        const uniq = [...new Set(parsed.map((x) => x.mod))]
        if (uniq.length === 1) return uniq[0]
      }
      const rf = (r as Record<string, unknown>).role_fallbacks as { fallbacks?: Array<{ role?: string; ran_on?: string }> } | undefined
      const fb = rf?.fallbacks?.find((f) => f?.role === role && f?.ran_on)
      if (fb?.ran_on) {
        const i = fb.ran_on.indexOf('/')
        const mod = i >= 0 ? fb.ran_on.slice(i + 1) : fb.ran_on
        if (isRealModel(mod)) return mod
      }
      return model ?? null
    }
    const byRole = r.ai?.by_role ?? []
    pushChunkedInsert(runRoleUsage, byRole.map((x) => ({
            id: nanoid(),
            benchmarkResultId: id,
            role: x.role,
            accountLabel: x.account ?? null, // already a label: redactRun replaced it
            modelId: resolveIngestRoleModel(x.role, x.account ?? null, x.model),
            turns: int(x.turns),
            inputTokens: int(x.input_tokens),
            outputTokens: int(x.output_tokens),
            cacheReadTokens: int(x.cache_read_tokens),
            cacheWriteTokens: int(x.cache_write_tokens),
            seconds: int(x.seconds),
            costUsd: micro(x.cost_usd_est),
          })))

    const checks = amb.checks
    pushChunkedInsert(runChecks, checks.map((c) => ({
            id: nanoid(),
            benchmarkResultId: id,
            checkId: c.id,
            kind: c.kind,
            pass: c.ok,
            passedCount: int(c.passed ?? (c.id === 'acceptance_tests' ? derived.acceptancePassed : null)),
            totalCount: int(c.total ?? (c.id === 'acceptance_tests' ? derived.acceptanceTotal : null)),
            detail: c.detail ? c.detail.slice(0, 2000) : null,
          })))

    const events = buildRunEvents(r, derived.startedAt)
    pushChunkedInsert(runEvents, events.map((e, i) => ({ id: nanoid(), benchmarkResultId: id, seq: i + 1, ...e })))

    const judgeEntries = Object.entries(r.verdicts?.judges ?? {})
    pushChunkedInsert(judgeReviews, judgeEntries.map(([name, j]) => ({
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
          })))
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
