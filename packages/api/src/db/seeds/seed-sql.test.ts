import { expect, it } from 'vitest'
import { createTestDb } from '../../test-utils/db'
import { buildTestBankRows } from './seed-test-bank'
import { buildModelRows } from './seed-llm-models'
import { buildSeedSql } from './seed-sql'

it('builds all 108 tasks with unique, repeatable ids', () => {
  const rows = buildTestBankRows()
  expect(rows).toHaveLength(108)
  expect(new Set(rows.map(row => row.id)).size).toBe(108)
  expect(buildTestBankRows()).toEqual(rows)
})

it('keeps unknown prices null and converts known prices to microdollars per million tokens', () => {
  const prices = buildModelRows().map(row => [row.id, row.inputPricePer1M, row.outputPricePer1M])
  expect(prices).toEqual([
    ['anthropic/claude-fable-5-2', 8_000_000, 40_000_000],
    ['anthropic/claude-opus-5-5', 4_000_000, 20_000_000],
    ['anthropic/claude-sonnet-5-5', 2_000_000, 10_000_000],
    ['anthropic/claude-haiku-5-5', 100_000, 500_000],
    ['openai/gpt-6.2-astra', null, null],
    ['openai/gpt-6.2-sol', null, null],
    ['openai/gpt-6.1-terra', 1_000_000, 5_000_000],
    ['openai/gpt-6-luna', 100_000, 500_000],
    ['google/gemini-4-carbon', null, null],
    ['google/gemini-4-neon', null, null],
    ['google/gemini-4-hydrogen', null, null],
  ])
})

it('upserts into the migrated schema and preserves task content', () => {
  const { raw, close } = createTestDb()
  try {
    const { sql, skipped } = buildSeedSql()
    expect(skipped).toHaveLength(5)
    raw.exec(sql)
    raw.exec("UPDATE test_bank SET solution = ''")
    raw.exec(sql)
    const tasks = raw.prepare('SELECT id, solution, test_suite AS testSuite FROM test_bank ORDER BY id').all()
    const expected = buildTestBankRows().map(({ id, solution, testSuite }) => ({ id, solution, testSuite }))
    expect(tasks).toEqual(expected.sort((a, b) => a.id < b.id ? -1 : 1))
    expect(raw.prepare('SELECT count(*) FROM llm_models').pluck().get()).toBe(6)
  } finally {
    close()
  }
})
