import type { benchmarkResults, judgeReviews, runRoleUsage } from '../../db/schema'
import { taskHasAmbiguity } from './tasks'

type Run = typeof benchmarkResults.$inferSelect
type RoleUsage = typeof runRoleUsage.$inferSelect
type JudgeReviewRow = typeof judgeReviews.$inferSelect

export const TASK_DESCRIPTIONS: Record<string, string> = {
  'roombook-move': 'Move single and recurring room bookings across times, days, and time zones while keeping calendar UIDs intact, and fix two London night-desk bugs.',
  'tabby-currency': 'Add multi-currency expense conversion and rounding to an expense splitter and fix two bugs, including stale reads on Cloudflare Workers.',
  'gridcalc-sort': 'Add Excel-like A→Z / Z→A row sorting with header detection and stable ties to a spreadsheet app, and fix two reported formula bugs.',
  'gridcalc-workbook': 'Extend a spreadsheet app to multi-sheet workbooks with cross-sheet formulas, named ranges, and repair of a broken customer file migration.',
  'roombook-platform': 'Add room approvals, waitlists, weekly quotas, legacy import, and utilization reporting to Roombook, and fix a Monday double-booking race.',
  'expense-split': 'Split shared expenses with exact amounts and leftover-cent rules.',
  'sheet-ops': 'Implement core spreadsheet operations and formula evaluation.',
  'room-recurring': 'Add recurring room bookings and RFC 5545 calendar feeds.',
}

export function taskDescriptionOf(taskId: string): string | null {
  const slug = taskId.split('@')[0]
  return TASK_DESCRIPTIONS[slug] ?? null
}

function modelVendor(model: string | null | undefined): string | null {
  const m = String(model ?? '').toLowerCase()
  if (!m) return null
  if (m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku') || m.includes('fable')) return 'anthropic'
  if (m.includes('gemini') || m.includes('neon') || m.includes('carbon') || m.includes('hydrogen') || m.includes('helium')) return 'google'
  if (m.includes('gpt') || m.includes('codex') || m.includes('astra') || m.includes('sol') || m.includes('terra') || m.includes('luna')) return 'openai'
  if (m.includes('kimi')) return 'moonshot'
  if (m.includes('glm')) return 'zhipu'
  if (m.includes('deepseek')) return 'deepseek'
  return null
}

export function isSelfJudged(testedModel: string | null | undefined, judgeModel: string | null | undefined): boolean {
  const tv = modelVendor(testedModel)
  const jv = modelVendor(judgeModel)
  return Boolean(tv && jv && tv === jv)
}

export interface ModelTokenRow {
  model: string
  newInputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  outputTokens: number
  costUsd: number | null
}

export interface RoleTokenRow {
  role: string
  model: string
  turns: number
  newInputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  outputTokens: number
  costUsd: number | null
}

function fmtTok(v: number) {
  const n = Math.round(v)
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 100_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function formatModelTokens(rows: ModelTokenRow[]) {
  if (!rows.length) return '—'
  return rows
    .map(r => `${r.model}: ${fmtTok(r.newInputTokens)} / ${fmtTok(r.cacheWriteTokens)} / ${fmtTok(r.cacheReadTokens)} / ${fmtTok(r.outputTokens)}`)
    .join('; ')
}

function median(values: number[]) {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}

/** `leaked`: ids of runs whose leak audit failed (a failed `machine_leak` check). */
export function compareRuns(
  runs: Run[],
  leaked: Set<string> = new Set(),
  roleUsage: RoleUsage[] = [],
  judges: JudgeReviewRow[] = [],
) {
  const usageByResult = new Map<string, RoleUsage[]>()
  for (const u of roleUsage) {
    const list = usageByResult.get(u.benchmarkResultId)
    if (list) list.push(u)
    else usageByResult.set(u.benchmarkResultId, [u])
  }
  const judgesByResult = new Map<string, JudgeReviewRow[]>()
  for (const j of judges) {
    const list = judgesByResult.get(j.benchmarkResultId)
    if (list) list.push(j)
    else judgesByResult.set(j.benchmarkResultId, [j])
  }
  const groups = new Map<string, Run[]>()
  for (const run of runs) {
    // Never mix different test versions or checks versions in one average or table row.
    const key = JSON.stringify([
      run.taskId,
      run.testVersion ?? 'unversioned',
      run.checksVersion ?? 'unversioned',
      run.modelProvider,
      run.setupId,
      run.modelId,
      run.agentVersion,
    ])
    const group = groups.get(key)
    if (group) group.push(run)
    else groups.set(key, [run])
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, allRuns]) => {
    const first = allRuns[0]
    // Runs marked isExtra (past the first 3 valid for a key) are kept in the DB but excluded from averages.
    const group = allRuns.filter(r => !r.isExtra)
    const extraRuns = allRuns.length - group.length
    // A setup problem (an invalid request, a leak) says nothing about the agent: it is counted and
    // its reason shown, but it is in no result, time or question figure.
    const valid = group.filter(r => r.outcome !== 'setup_problem')
    const costs = group.flatMap(r => r.costUsd === null ? [] : [r.costUsd])
    const activeSeconds = valid.flatMap((r) => {
      const activeMs = r.activeTaskMs ?? r.latencyMs
      return activeMs === null ? [] : [activeMs / 1000]
    })
    const medianActiveSeconds = median(activeSeconds)
    const activeMsOf = (r: Run) => r.activeTaskMs ?? r.latencyMs
    const isTooSlow = (r: Run) => {
      if (r.tooSlow === true || r.outcome === 'timeout' || r.endReason === 'harness_timeout') return true
      if (r.tooSlow === null) {
        const activeMs = activeMsOf(r)
        if (activeMs !== null && r.timeLimitMs !== null && activeMs > r.timeLimitMs) return true
      }
      return false
    }
    // Aggregate tokens per model and per role across the group (divided by group.length for per-run averages).
    const modelMap = new Map<string, { model: string; inT: number; cwT: number; crT: number; outT: number; costMicros: number; costKnown: boolean }>()
    const roleMap = new Map<string, { role: string; model: string; turns: number; inT: number; cwT: number; crT: number; outT: number; costMicros: number; costKnown: boolean }>()
    const addModel = (model: string, inT: number, cwT: number, crT: number, outT: number, costMicros: number | null) => {
      const m = model || '(unknown)'
      const e = modelMap.get(m) ?? { model: m, inT: 0, cwT: 0, crT: 0, outT: 0, costMicros: 0, costKnown: true }
      e.inT += inT; e.cwT += cwT; e.crT += crT; e.outT += outT
      if (costMicros === null) e.costKnown = false
      else e.costMicros += costMicros
      modelMap.set(m, e)
    }
    const addRole = (role: string, model: string, turns: number, inT: number, cwT: number, crT: number, outT: number, costMicros: number | null) => {
      const m = model || '(unknown)'
      const k = `${role}\u0000${m}`
      const e = roleMap.get(k) ?? { role, model: m, turns: 0, inT: 0, cwT: 0, crT: 0, outT: 0, costMicros: 0, costKnown: true }
      e.turns += turns; e.inT += inT; e.cwT += cwT; e.crT += crT; e.outT += outT
      if (costMicros === null) e.costKnown = false
      else e.costMicros += costMicros
      roleMap.set(k, e)
    }
    for (const r of group) {
      const rows = usageByResult.get(r.id) ?? []
      if (rows.length) {
        for (const u of rows) {
          const m = u.modelId || r.modelId
          addModel(m, u.inputTokens ?? 0, u.cacheWriteTokens ?? 0, u.cacheReadTokens ?? 0, u.outputTokens ?? 0, u.costUsd)
          addRole(u.role, m, u.turns ?? 0, u.inputTokens ?? 0, u.cacheWriteTokens ?? 0, u.cacheReadTokens ?? 0, u.outputTokens ?? 0, u.costUsd)
        }
      } else if (r.inputTokens !== null || r.outputTokens !== null || r.cacheReadTokens !== null || r.cacheWriteTokens !== null) {
        addModel(r.modelId, r.inputTokens ?? 0, r.cacheWriteTokens ?? 0, r.cacheReadTokens ?? 0, r.outputTokens ?? 0, r.costUsd)
        addRole(r.modelProvider || 'agent', r.modelId, r.turns ?? 0, r.inputTokens ?? 0, r.cacheWriteTokens ?? 0, r.cacheReadTokens ?? 0, r.outputTokens ?? 0, r.costUsd)
      }
    }
    const n = group.length || 1
    const tokensByModel: ModelTokenRow[] = [...modelMap.values()]
      .map(e => ({
        model: e.model,
        newInputTokens: Math.round(e.inT / n),
        cacheWriteTokens: Math.round(e.cwT / n),
        cacheReadTokens: Math.round(e.crT / n),
        outputTokens: Math.round(e.outT / n),
        costUsd: e.costKnown ? Number((e.costMicros / n / 1e6).toFixed(4)) : null,
      }))
      .sort((a, b) => (b.outputTokens + b.newInputTokens) - (a.outputTokens + a.newInputTokens) || a.model.localeCompare(b.model))
    const tokensByRole: RoleTokenRow[] = [...roleMap.values()]
      .map(e => ({
        role: e.role,
        model: e.model,
        turns: Number((e.turns / n).toFixed(1)),
        newInputTokens: Math.round(e.inT / n),
        cacheWriteTokens: Math.round(e.cwT / n),
        cacheReadTokens: Math.round(e.crT / n),
        outputTokens: Math.round(e.outT / n),
        costUsd: e.costKnown ? Number((e.costMicros / n / 1e6).toFixed(4)) : null,
      }))
      .sort((a, b) => a.role.localeCompare(b.role) || a.model.localeCompare(b.model))

    // Judges evaluate correctness of the work, not speed; compare against checks correctness (`compiles`).
    const checkJudgeDisagreements = valid.filter((r) => {
      if (r.compiles === null) return false
      const checksCorrect = r.compiles === true
      const js = (judgesByResult.get(r.id) ?? []).filter((j) => j.status === 'judged' && j.taskDone !== null)
      return js.some((j) => j.taskDone !== checksCorrect)
    }).length
    const selfJudgedRuns = valid.filter((r) =>
      (judgesByResult.get(r.id) ?? []).some((j) => j.status === 'judged' && isSelfJudged(r.modelId, j.judgeModel)),
    ).length

    return {
      runKind: 'official',
      task: first.taskId,
      taskDescription: taskDescriptionOf(first.taskId),
      testVersion: first.testVersion ?? 'unversioned',
      checksVersion: first.checksVersion ?? 'unversioned',
      agent: first.modelProvider, setup: first.setupId, model: first.modelId,
      agentVersion: first.agentVersion, runs: group.length, extraRuns,
      // Checks decide "passed"; judges give quality. Disagreements are tracked separately.
      passed: valid.filter(r => r.compiles === true && !isTooSlow(r)).length,
      checksPassed: valid.filter(r => r.compiles === true).length,
      checkJudgeDisagreements,
      selfJudgedRuns,
      onTime: valid.filter(r => r.tooSlow === false && !isTooSlow(r)).length,
      tooSlow: valid.filter(r => isTooSlow(r)).length,
      measuredPasses: valid.filter(r => r.compiles !== null).length,
      falseDone: valid.filter(r => r.falseDone).length,
      // Runs the kit marked as a setup problem (never a pass), and of those, runs that left
      // something on the machine outside their sandbox (benchmark/README.md "Sandbox").
      setupProblems: group.filter(r => r.outcome === 'setup_problem').length,
      setupProblemReasons: [...new Set(group.flatMap(r => r.outcome === 'setup_problem' ? [r.endReason?.startsWith('invalid: ') || !leaked.has(r.id) ? r.endReason ?? 'no reason recorded' : 'the run left something on the machine outside its sandbox'] : []))].join('; ') || null,
      machineLeaks: group.filter(r => leaked.has(r.id)).length,
      singleRoleRuns: group.filter(r => r.singleRoleRun).length,
      askedBeforeBuilding: taskHasAmbiguity(first.taskId)
        ? valid.filter(r => r.askedBeforeBuilding === true).length
        : 0,
      measuredAskedBeforeBuilding: taskHasAmbiguity(first.taskId)
        ? valid.filter(r => r.askedBeforeBuilding !== null).length
        : 0,
      ambiguityBehaviourPassed: taskHasAmbiguity(first.taskId)
        ? valid.filter(r => r.ambiguityBehaviourPassed === true).length
        : 0,
      measuredAmbiguityBehaviour: taskHasAmbiguity(first.taskId)
        ? valid.filter(r => r.ambiguityBehaviourPassed !== null).length
        : 0,
      medianActiveSeconds,
      medianSeconds: medianActiveSeconds,
      tokensPerModel: formatModelTokens(tokensByModel),
      tokensByModel,
      tokensByRole,
      knownCostUsd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) / 1e6 : null,
      partialCost: costs.length !== group.length || group.some(r => r.costIsPartial),
    }
  })
}
