import { createHash } from 'node:crypto'
import { buildTaskRow } from '../../services/test-bank.service'
import { typescriptCodeGenEasyTasks } from './test-bank-ts-codegen-easy'
import { typescriptCodeGenMediumTasks } from './test-bank-ts-codegen-medium'
import { handCraftedTasks } from './test-bank-ts-codegen-hard'
import { pythonCodeGenEasyTasks } from './test-bank-python-codegen-easy'

export function buildTestBankRows() {
  return [
    ...typescriptCodeGenEasyTasks,
    // The 28th medium task is the first template entry (Union-Find).
    ...typescriptCodeGenMediumTasks.slice(0, 28),
    ...handCraftedTasks.map(task => ({
      ...task,
      language: task.subcategory,
      scenario: task.category,
      testSuite: { framework: 'vitest', source: task.tests },
    })),
    ...pythonCodeGenEasyTasks,
  ].map(task => {
    const identity = [task.language, task.scenario, task.difficulty, task.title]
    const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    return {
      ...buildTaskRow(id, task),
      expectedMetrics: task.expectedMetrics ? JSON.stringify(task.expectedMetrics) : null,
      roleEvaluations: task.roleEvaluations ? JSON.stringify(task.roleEvaluations) : null,
    }
  })
}
