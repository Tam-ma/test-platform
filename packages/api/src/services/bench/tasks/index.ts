import expenseSplit from './expense-split.json'
import gridcalcSort from './gridcalc-sort.json'
import gridcalcWorkbook from './gridcalc-workbook.json'
import roomRecurring from './room-recurring.json'
import roombookMove from './roombook-move.json'
import roombookPlatform from './roombook-platform.json'
import sheetOps from './sheet-ops.json'
import tabbyCurrency from './tabby-currency.json'

export interface FrozenTaskBundle {
  task: string
  version: string
  ticket: string
  sha256: string
  archive: string
}

export const FROZEN_TASKS: readonly FrozenTaskBundle[] = [
  expenseSplit,
  gridcalcSort,
  gridcalcWorkbook,
  roomRecurring,
  roombookMove,
  roombookPlatform,
  sheetOps,
  tabbyCurrency,
]

const byReference = new Map<string, FrozenTaskBundle>(
  FROZEN_TASKS.map((bundle) => [`${bundle.task}@${bundle.version}`, bundle]),
)

export function getFrozenTask(task: string, version: string): FrozenTaskBundle | null {
  return byReference.get(`${task}@${version}`) ?? null
}

export function listFrozenTasks(): Array<{ task: string; version: string; sha256: string }> {
  return FROZEN_TASKS.map(({ task, version, sha256 }) => ({ task, version, sha256 }))
}
