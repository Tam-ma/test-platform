import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle/migrations')

function apply(db: Database.Database, file: string) {
  const sql = fs.readFileSync(path.join(DIR, file), 'utf8')
  for (const stmt of sql.split('--> statement-breakpoint')) {
    if (stmt.trim()) db.exec(stmt)
  }
}

/** Insert a row, filling every NOT NULL column without a default with a placeholder. */
function insert(db: Database.Database, table: string, values: Record<string, unknown>) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string
    type: string
    notnull: number
    dflt_value: unknown
  }[]
  const row: Record<string, unknown> = {}
  for (const c of cols) {
    if (c.notnull && c.dflt_value === null) row[c.name] = c.type.toLowerCase() === 'integer' ? 1 : 'x'
  }
  Object.assign(row, values)
  const names = Object.keys(row)
  db.prepare(
    `INSERT INTO ${table} (${names.map(n => `"${n}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`,
  ).run(...names.map(n => row[n] as string | number))
}

describe('migration 0004 (benchmark tables reshaped for the kit)', () => {
  it('keeps existing rows and makes the new columns available', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    const files = fs.readdirSync(DIR).filter(f => f.endsWith('.sql')).sort()
    const before = files.filter(f => f < '0004')
    for (const f of before) apply(db, f)

    // Data as it exists today
    insert(db, 'users', { id: 'u1', email: 'a@example.test' })
    insert(db, 'llm_models', { id: 'm1', input_price_per_1m: 3_000_000, output_price_per_1m: 15_000_000 })
    insert(db, 'user_model_configs', { id: 'c1', user_id: 'u1', model_id: 'm1' })
    insert(db, 'model_usage', { id: 'mu1', user_id: 'u1', user_model_config_id: 'c1', model_id: 'm1', total_cost_usd: 42 })
    insert(db, 'system_config', { id: 'global', default_judge_model_id: 'm1' })
    insert(db, 'test_bank', { id: 't1', title: 'Seeded task' })
    insert(db, 'benchmark_runs', { id: 'r1' })
    insert(db, 'benchmark_results', { id: 'br1', run_id: 'r1', task_id: 't1', model_id: 'm1' })
    insert(db, 'staff_reviews', { id: 's1', reviewer_id: 'u1', benchmark_result_id: 'br1', correctness: 700 })
    insert(db, 'judge_reviews', { id: 'j1', benchmark_result_id: 'br1', score: 500 })

    apply(db, '0004_bench_tables.sql')

    const one = (q: string) => db.prepare(q).get() as Record<string, unknown>
    expect(one(`SELECT format, status FROM test_bank WHERE id='t1'`)).toEqual({ format: 'prompt', status: 'active' })
    expect(one(`SELECT input_price_per_1m AS p FROM llm_models WHERE id='m1'`).p).toBe(3_000_000)
    expect(one(`SELECT model_id FROM user_model_configs WHERE id='c1'`).model_id).toBe('m1')
    expect(one(`SELECT total_cost_usd AS c, user_model_config_id AS cfg FROM model_usage WHERE id='mu1'`)).toEqual({
      c: 42,
      cfg: 'c1',
    })
    expect(one(`SELECT default_judge_model_id AS j FROM system_config`).j).toBe('m1')
    expect(one(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '__bak%'`).n).toBe(0)
    expect(one(`SELECT correctness, task_done FROM staff_reviews WHERE id='s1'`)).toEqual({
      correctness: 700,
      task_done: null,
    })
    expect(one(`SELECT answer_mode, run_key FROM benchmark_results WHERE id='br1'`)).toEqual({
      answer_mode: 'one_shot',
      run_key: null,
    })
    expect(one(`SELECT dry_run FROM benchmark_runs WHERE id='r1'`).dry_run).toBe(0)
    expect(one(`SELECT score, task_done FROM judge_reviews WHERE id='j1'`)).toEqual({ score: 500, task_done: null })
    expect(db.pragma('foreign_key_check')).toEqual([])

    // Unknown prices and limits can now be stored as unknown
    insert(db, 'llm_models', {
      id: 'm2',
      input_price_per_1m: null,
      output_price_per_1m: null,
      api_endpoint: null,
      context_window: null,
      max_output_tokens: null,
    })

    // A kit run, its detail rows, and the per-batch run key rule
    insert(db, 'benchmark_results', { id: 'br2', run_id: 'r1', task_id: 't1', model_id: 'm1', run_key: 'k1' })
    expect(() =>
      insert(db, 'benchmark_results', { id: 'br3', run_id: 'r1', task_id: 't1', model_id: 'm1', run_key: 'k1' }),
    ).toThrow(/UNIQUE/)
    for (const t of ['run_role_usage', 'run_checks', 'run_events', 'run_media']) {
      insert(db, t, { id: `${t}-1`, benchmark_result_id: 'br2' })
    }
    db.prepare(`DELETE FROM benchmark_results WHERE id='br2'`).run()
    expect(one(`SELECT COUNT(*) AS n FROM run_checks`).n).toBe(0)
    db.close()
  })
})
