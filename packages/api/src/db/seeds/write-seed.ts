import { mkdir, writeFile } from 'node:fs/promises'
import { buildSeedSql } from './seed-sql'

const selection = process.argv[2] ?? 'all'
if (selection !== 'all' && selection !== 'models' && selection !== 'tasks') {
  throw new Error('Expected all, tasks, or models')
}
const { sql, skipped } = buildSeedSql(selection)
if (skipped.length) console.warn('Skipping models with unknown required prices:', skipped.join(', '))
await mkdir('.wrangler/seeds', { recursive: true })
await writeFile(`.wrangler/seeds/${selection}.sql`, sql)
