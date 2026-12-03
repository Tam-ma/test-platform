import { getTableColumns, getTableName } from 'drizzle-orm'
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { llmModels, testBank } from '../schema'
import { buildModelRows } from './seed-llm-models'
import { buildTestBankRows } from './seed-test-bank'

function literal(value: string | number | null): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') return String(value)
  return `'${value.replaceAll("'", "''")}'`
}

function upsert(table: SQLiteTable, row: Record<string, string | number | null>) {
  const schema = getTableColumns(table)
  const columns = Object.keys(row).map(key => schema[key].name)
  const updates = columns.filter(c => c !== 'id').map(c => `${c} = excluded.${c}`)
  return `INSERT INTO ${getTableName(table)} (${columns.join(', ')}) VALUES (${Object.values(row).map(literal).join(', ')}) ON CONFLICT(id) DO UPDATE SET ${updates.join(', ')};`
}

export function buildSeedSql(selection: 'all' | 'tasks' | 'models' = 'all') {
  const tasks = selection === 'models' ? [] : buildTestBankRows()
  const models = selection === 'tasks' ? [] : buildModelRows()
  const statements = tasks.map(task => upsert(testBank, task))
  const skipped = []
  for (const model of models) {
    if (model.inputPricePer1M === null || model.outputPricePer1M === null) {
      skipped.push(model.id)
    } else {
      statements.push(upsert(llmModels, model))
    }
  }
  return { sql: statements.join('\n') + '\n', skipped }
}
