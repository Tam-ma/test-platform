import Database from 'better-sqlite3'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  assertMigrations, assertWritable, configuredDatabaseId, d1FileName, inspectState, parseArgs, portInUse, processesUsing,
} from './platform-api'

const DB = d1FileName('test-db')
let root: string
let dbDir: string
let migrations: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-api-test-'))
  dbDir = path.join(root, 'state/v3/d1/miniflare-D1DatabaseObject')
  migrations = path.join(root, 'migrations')
  fs.mkdirSync(dbDir, { recursive: true })
  fs.mkdirSync(migrations)
  for (const m of ['0000_a.sql', '0001_b.sql']) fs.writeFileSync(path.join(migrations, m), '')
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function makeDb(name: string, applied: string[]) {
  const file = path.join(dbDir, name)
  const db = new Database(file)
  db.exec(`create table benchmark_runs (id text); create table benchmark_results (id text);
    create table d1_migrations (name text); insert into benchmark_runs values ('r1');`)
  for (const m of applied) db.prepare('insert into d1_migrations values (?)').run(m)
  return { file, db }
}
const inspect = () => inspectState(path.join(root, 'state'), migrations, 'test-db')
const snapshot = () => fs.readdirSync(dbDir).sort().map((f) =>
  [f, createHash('sha256').update(fs.readFileSync(path.join(dbDir, f))).digest('hex')])

describe('inspectState', () => {
  it('reports the rows of an up-to-date database and leaves the folder unchanged', () => {
    makeDb(DB, ['0000_a.sql', '0001_b.sql']).db.close()
    fs.writeFileSync(path.join(dbDir, 'metadata.sqlite'), '')
    const before = snapshot()
    expect(inspect()).toMatchObject({ runs: 1, results: 0, pending: [], unknown: [] })
    expect(snapshot()).toEqual(before)
  })

  it('counts rows that are still in the write-ahead log', () => {
    const { db } = makeDb(DB, ['0000_a.sql', '0001_b.sql'])
    db.pragma('journal_mode = WAL')
    db.exec("insert into benchmark_runs values ('r2')")
    expect(inspect().runs).toBe(2)
    db.close()
  })

  it('never opens the original: a log left by a killed server stays as it was', () => {
    const { file, db } = makeDb(DB, ['0000_a.sql', '0001_b.sql'])
    db.pragma('journal_mode = WAL')
    db.exec("insert into benchmark_runs values ('r2')")
    // What a killed server leaves: both files, with no process attached. Opening them would merge the log.
    const killed = ['', '-wal'].map((x) => [file + x, fs.readFileSync(file + x)] as const)
    db.close()
    for (const [f, bytes] of killed) fs.writeFileSync(f, bytes)
    const before = snapshot()
    expect(before).toHaveLength(2)
    expect(inspect().runs).toBe(2)
    expect(snapshot()).toEqual(before)
  })

  it('names missing migrations, and migrations newer than the checkout', () => {
    makeDb(DB, ['0000_a.sql', '0002_c.sql']).db.close()
    expect(inspect()).toMatchObject({ pending: ['0001_b.sql'], unknown: ['0002_c.sql'] })
  })

  it('refuses a folder without a benchmark database', () => {
    expect(inspect).toThrow('no benchmark database')
    fs.rmSync(path.join(root, 'state'), { recursive: true })
    expect(inspect).toThrow('no benchmark database')
    expect(fs.existsSync(path.join(root, 'state'))).toBe(false)
  })

  it('refuses a benchmark database under a name wrangler would not open', () => {
    makeDb('abc.sqlite', ['0000_a.sql', '0001_b.sql']).db.close()
    expect(inspect).toThrow('no benchmark database')
  })

  it('refuses a database without the benchmark tables', () => {
    new Database(path.join(dbDir, DB)).exec('create table other (id text)').close()
    expect(inspect).toThrow('has no benchmark tables')
  })

  it('reads a read-only database', () => {
    const { file, db } = makeDb(DB, ['0000_a.sql', '0001_b.sql'])
    db.pragma('journal_mode = WAL')
    db.close()
    fs.chmodSync(file, 0o400)
    expect(inspect().runs).toBe(1)
  })
})

describe('database file name', () => {
  it('matches the file wrangler creates for this id', () => {
    // Taken from a real `wrangler d1 migrations apply --local` run.
    expect(d1FileName('0e2df7cf-4c4c-4662-98f2-f460d202e1b9')).toBe(
      'a85e9a0b93787ec8ff0c7e2baa0d176421a4976fa22827e853d54ab0053307fa.sqlite')
  })

  it('reads the one id from wrangler.jsonc, and refuses to guess', () => {
    expect(configuredDatabaseId()).toMatch(/^[0-9a-f-]{36}$/)
    expect(() => configuredDatabaseId('{}')).toThrow('found 0')
    expect(() => configuredDatabaseId('{"database_id":"a"},{"database_id":"b"}')).toThrow('found 2')
  })
})

describe('before starting', () => {
  const info = { file: 'x', runs: 0, results: 0, pending: [] as string[], unknown: [] as string[] }

  it('refuses a database older or newer than the checkout, and never advises migrating a newer one', () => {
    expect(() => assertMigrations(info, '/d')).not.toThrow()
    expect(() => assertMigrations({ ...info, pending: ['1.sql'] }, '/d')).toThrow('behind this checkout')
    expect(() => assertMigrations({ ...info, pending: ['1.sql'], unknown: ['2.sql'] }, '/d')).toThrow('older than the database')
  })

  // Root may write to read-only files.
  it.skipIf(process.getuid?.() === 0)('refuses a database it cannot write', () => {
    const { file, db } = makeDb(DB, [])
    db.close()
    expect(() => assertWritable(file)).not.toThrow()
    fs.chmodSync(file, 0o400)
    expect(() => assertWritable(file)).toThrow('read-only')
  })

  it.skipIf(spawnSync('lsof', ['-v']).error)('sees a process that has the data open', () => {
    const { file, db } = makeDb(DB, [])
    db.close()
    expect(processesUsing(root)).toEqual([])
    const fd = fs.openSync(file, 'r')
    expect(processesUsing(root)).toEqual([process.pid])
    fs.closeSync(fd)
  })

  it('rejects arguments it does not know', () => {
    expect(parseArgs([])).toEqual({ port: 3187, check: false })
    expect(parseArgs(['--port', '3188', '--check'])).toEqual({ port: 3188, check: true })
    for (const bad of [['--chekc'], ['--port=3188'], ['--port'], ['--port', '0x50'], ['--port', '70000']]) {
      expect(() => parseArgs(bad)).toThrow()
    }
  })

  it('runs its checks when its path contains a symlink', () => {
    const api = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
    fs.symlinkSync(api, path.join(root, 'api'))
    const r = spawnSync(process.execPath,
      ['--import', path.join(api, 'node_modules/tsx/dist/loader.mjs'), path.join(root, 'api/src/cli/platform-api.ts'), '--check'],
      { encoding: 'utf8', env: { ...process.env, BENCH_STATE_DIR: path.join(root, 'state') } })
    expect(r.stderr).toContain('no benchmark database')
    expect(r.status).toBe(1)
  }, 20_000)
})

describe('portInUse', () => {
  it('sees a listening port, and a free one', async () => {
    const server = net.createServer()
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as net.AddressInfo
    expect(await portInUse(port)).toBe(true)
    await new Promise((r) => server.close(r))
    expect(await portInUse(port)).toBe(false)
  })
})
