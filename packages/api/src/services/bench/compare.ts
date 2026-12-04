import type { benchmarkResults } from '../../db/schema'

type Run = typeof benchmarkResults.$inferSelect

function median(values: number[]) {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}

export function compareRuns(runs: Run[]) {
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
    return {
      task: first.taskId, agent: first.modelProvider, setup: first.setupId, model: first.modelId,
      agentVersion: first.agentVersion, runs: group.length,
      passed: group.filter(r => r.compiles).length,
      measuredPasses: group.filter(r => r.compiles !== null).length,
      falseDone: group.filter(r => r.falseDone).length,
      singleRoleRuns: group.filter(r => r.singleRoleRun).length,
      askedBeforeBuilding: group.filter(r => r.askedBeforeBuilding).length,
      medianSeconds: median(group.flatMap(r => r.latencyMs === null ? [] : [r.latencyMs / 1000])),
      knownCostUsd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) / 1e6 : null,
      partialCost: costs.length !== group.length || group.some(r => r.costIsPartial),
    }
  })
}
