/**
 * Start the API with the live benchmark data. Normally run through benchmark/bin/platform-api.sh,
 * which reads the folder (BENCH_STATE_DIR) from benchmark/kit/local.env.
 *
 *   BENCH_STATE_DIR=<folder> npx tsx src/cli/platform-api.ts [--port 3187] [--check]
 *
 * Plain `npm run dev` opens the checkout's own `.wrangler/state`, which is a scratch database.
 * This script refuses to start on a folder that holds no benchmark database, or whose database is
 * behind this checkout's migrations. It never creates, migrates or resets data, and never stops a
 * running server. `--check` runs the checks and stops there.
 */
import Database from 'better-sqlite3'
import { spawn } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export interface StateInfo {
  file: string
  runs: number
  results: number
  /** Migrations this checkout has and the database does not. */
  pending: string[]
  /** Migrations the database has and this checkout does not: the code is older than the data. */
  unknown: string[]
}

/**
 * The file name wrangler gives a local D1 database: miniflare derives it from the database id. Any
 * other file in the folder is ignored by wrangler, which then starts on a new, empty database.
 */
export function d1FileName(databaseId: string): string {
  const key = createHash('sha256').update('miniflare-D1DatabaseObject').digest()
  const name = createHmac('sha256', key).update(databaseId).digest().subarray(0, 16)
  const check = createHmac('sha256', key).update(name).digest().subarray(0, 16)
  return `${Buffer.concat([name, check]).toString('hex')}.sqlite`
}

export function configuredDatabaseId(config = fs.readFileSync(path.join(API_DIR, 'wrangler.jsonc'), 'utf8')): string {
  const ids = [...config.matchAll(/"database_id"\s*:\s*"([^"]+)"/g)].map((m) => m[1])
  if (ids.length !== 1) throw new Error(`expected one database_id in wrangler.jsonc, found ${ids.length}`)
  return ids[0]
}

/** Reads a copy of the database, so the original is never opened or changed. Throws if unusable. */
export function inspectState(
  stateDir: string,
  migrationsDir = path.join(API_DIR, 'drizzle/migrations'),
  databaseId = configuredDatabaseId(),
): StateInfo {
  const file = path.join(stateDir, 'v3/d1/miniflare-D1DatabaseObject', d1FileName(databaseId))
  if (!fs.existsSync(file)) throw new Error(`no benchmark database in ${stateDir} (expected ${file})`)
  const known = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-api-'))
  try {
    const copy = path.join(tmp, 'copy.sqlite')
    // Committed rows can still be in the write-ahead log after a server was killed.
    for (const suffix of ['', '-wal']) {
      if (!fs.existsSync(file + suffix)) continue
      fs.copyFileSync(file + suffix, copy + suffix)
      fs.chmodSync(copy + suffix, 0o600) // a read-only original would give a copy SQLite can't open
    }
    const db = new Database(copy)
    try {
      const has = (t: string) => db.prepare("select 1 from sqlite_master where type='table' and name=?").get(t) !== undefined
      if (!has('benchmark_runs') || !has('benchmark_results') || !has('d1_migrations')) {
        throw new Error(`no benchmark database in ${stateDir}: ${file} has no benchmark tables`)
      }
      const count = (t: string) => (db.prepare(`select count(*) as n from ${t}`).get() as { n: number }).n
      const applied = (db.prepare('select name from d1_migrations').all() as { name: string }[]).map((x) => x.name)
      return {
        file,
        runs: count('benchmark_runs'),
        results: count('benchmark_results'),
        pending: known.filter((m) => !applied.includes(m)),
        unknown: applied.filter((m) => !known.includes(m)),
      }
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

/** True when something already listens on the port (IPv4 or IPv6). */
export async function portInUse(port: number): Promise<boolean> {
  const tryHost = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ port, host, timeout: 2000 })
      const done = (used: boolean) => {
        s.destroy()
        resolve(used)
      }
      s.once('connect', () => done(true))
      s.once('timeout', () => done(true))
      s.once('error', () => done(false))
    })
  return (await Promise.all(['127.0.0.1', '::1'].map(tryHost))).some(Boolean)
}

async function main() {
  const argv = process.argv.slice(2)
  const i = argv.indexOf('--port')
  const port = i === -1 ? 3187 : Number(argv[i + 1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port needs a port number')
  if (!process.env.BENCH_STATE_DIR) {
    throw new Error('BENCH_STATE_DIR is not set. Set it in benchmark/kit/local.env to the folder with the live data.')
  }
  const stateDir = path.resolve(process.env.BENCH_STATE_DIR)
  const info = inspectState(stateDir)
  console.log(`data: ${stateDir} (${info.runs} batches, ${info.results} results)`)
  if (info.pending.length) {
    throw new Error(
      `the database is behind this checkout: ${info.pending.join(', ')}. Back up the folder, then run in packages/api: ` +
        `npx wrangler d1 migrations apply aibaas --local --persist-to "${stateDir}"`,
    )
  }
  if (info.unknown.length) {
    throw new Error(`this checkout is older than the database, which has ${info.unknown.join(', ')}. Update the checkout.`)
  }
  if (argv.includes('--check')) return
  if (await portInUse(port)) throw new Error(`port ${port} is already in use; a running server is left alone`)

  const child = spawn(
    path.join(API_DIR, 'node_modules/.bin/wrangler'),
    ['dev', '--port', String(port), '--persist-to', stateDir],
    { cwd: API_DIR, stdio: 'inherit' },
  )
  // Never leave wrangler running on its own. Ctrl-C in a terminal reaches it directly, so give it a
  // moment to stop by itself; an interrupt sent only to this process has to be passed on.
  process.on('SIGINT', () => setTimeout(() => child.kill('SIGTERM'), 1000))
  process.on('SIGTERM', () => child.kill('SIGTERM'))
  process.on('SIGHUP', () => child.kill('SIGTERM'))
  child.once('error', (e) => {
    console.error(`ERROR: could not start wrangler: ${e.message}`)
    process.exitCode = 1
  })
  child.once('exit', (code) => process.exit(code ?? 1))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  })
}
