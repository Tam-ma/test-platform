import type { benchmarkResults } from '../../db/schema'
import { taskHasAmbiguity } from './tasks'

type Run = typeof benchmarkResults.$inferSelect

function median(values: number[]) {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}

/** `leaked`: ids of runs whose leak audit failed (a failed `machine_leak` check). */
export function compareRuns(runs: Run[], leaked: Set<string> = new Set()) {
  const groups = new Map<string, Run[]>()
  for (const run of runs) {
    const key = JSON.stringify([run.taskId, run.modelProvider, run.setupId, run.modelId, run.agentVersion])
    const group = groups.get(key)
    if (group) group.push(run)
    else groups.set(key, [run])
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => {
    const first = group[0]
    const costs = group.flatMap(r => r.costUsd === null ? [] : [r.costUsd])
    const activeSeconds = group.flatMap((r) => {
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
    return {
      task: first.taskId, agent: first.modelProvider, setup: first.setupId, model: first.modelId,
      agentVersion: first.agentVersion, runs: group.length,
      // Matches kit scoring: a run only counts as passed when checks pass AND it was not too_slow/timeout.
      passed: group.filter(r => r.compiles === true && !isTooSlow(r)).length,
      checksPassed: group.filter(r => r.compiles === true).length,
      onTime: group.filter(r => r.tooSlow === false && !isTooSlow(r)).length,
      tooSlow: group.filter(r => isTooSlow(r)).length,
      measuredPasses: group.filter(r => r.compiles !== null).length,
      falseDone: group.filter(r => r.falseDone).length,
      // Runs the kit marked as a setup problem (never a pass), and of those, runs that left
      // something on the machine outside their sandbox (benchmark/README.md "Sandbox").
      setupProblems: group.filter(r => r.outcome === 'setup_problem').length,
      machineLeaks: group.filter(r => leaked.has(r.id)).length,
      singleRoleRuns: group.filter(r => r.singleRoleRun).length,
      askedBeforeBuilding: taskHasAmbiguity(first.taskId)
        ? group.filter(r => r.askedBeforeBuilding === true).length
        : 0,
      measuredAskedBeforeBuilding: taskHasAmbiguity(first.taskId)
        ? group.filter(r => r.askedBeforeBuilding !== null).length
        : 0,
      ambiguityBehaviourPassed: taskHasAmbiguity(first.taskId)
        ? group.filter(r => r.ambiguityBehaviourPassed === true).length
        : 0,
      measuredAmbiguityBehaviour: taskHasAmbiguity(first.taskId)
        ? group.filter(r => r.ambiguityBehaviourPassed !== null).length
        : 0,
      medianActiveSeconds,
      medianSeconds: medianActiveSeconds,
      knownCostUsd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) / 1e6 : null,
      partialCost: costs.length !== group.length || group.some(r => r.costIsPartial),
    }
  })
}
