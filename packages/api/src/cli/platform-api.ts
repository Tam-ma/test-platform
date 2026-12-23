/**
 * Start the API with the live benchmark data. Normally run through benchmark/bin/platform-api.sh,
 * which reads the folder (BENCH_STATE_DIR) from benchmark/kit/local.env.
 *
 *   BENCH_STATE_DIR=<folder> npx tsx src/cli/platform-api.ts [--port 3187] [--check]
 *
 * Plain `npm run dev` opens the checkout's own `.wrangler/state`, which is a scratch database.
 * This script refuses to start when the folder has no benchmark database under the name wrangler
 * opens, when the database is older or newer than this checkout's migrations or can't be written,
 * when another server uses the folder, or when the port is taken. It never creates, migrates or
 * resets data, and never stops a running server. `--check` only checks the folder and migrations.
 */
import Database from 'better-sqlite3'
import { spawn, spawnSync } from 'node:child_process'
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
    // A running server can move rows between the two files, so copy again if either one changed.
    const parts = ['', '-wal']
    const stamp = () => parts.map((x) => {
      const s = fs.statSync(file + x, { throwIfNoEntry: false })
      return s ? `${s.size}:${s.mtimeMs}` : 'none'
    }).join()
    for (let attempt = 1; ; attempt++) {
      const before = stamp()
      for (const x of parts) {
        fs.rmSync(copy + x, { force: true })
        if (!fs.existsSync(file + x)) continue
        fs.copyFileSync(file + x, copy + x)
        fs.chmodSync(copy + x, 0o600)
      }
      if (stamp() === before) break
      if (attempt === 5) throw new Error(`${file} keeps changing; a server is writing to it`)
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

/** Throws when the database does not fit this checkout. */
export function assertMigrations(info: StateInfo, stateDir: string) {
  // Newer first: migrating a database that this checkout is too old for would make things worse.
  if (info.unknown.length) {
    throw new Error(`this checkout is older than the database, which has ${info.unknown.join(', ')}. Update the checkout.`)
  }
  if (info.pending.length) {
    throw new Error(
      `the database is behind this checkout: ${info.pending.join(', ')}. Back up the folder, then run in packages/api: ` +
        `npx wrangler d1 migrations apply aibaas --local --persist-to "${stateDir}"`,
    )
  }
}

/** Throws when the server could read the database but not save to it, so imports would fail. */
export function assertWritable(file: string) {
  for (const p of [path.dirname(file), file, `${file}-wal`, `${file}-shm`]) {
    if (!fs.existsSync(p)) continue
    try {
      fs.accessSync(p, fs.constants.W_OK)
    } catch {
      throw new Error(`${p} is read-only, so nothing could be imported`)
    }
  }
}

/** Processes that have a file or folder under `dir` open: a server already running on this data. */
export function processesUsing(dir: string): number[] {
  const r = spawnSync('lsof', ['-t', '+D', dir], { encoding: 'utf8' })
  // lsof exits 1 both for "nothing found" and for warnings, so only a failure to run it counts.
  if (r.error) throw new Error(`could not check whether a server already uses ${dir}: ${r.error.message}`)
  return r.stdout.split('\n').filter(Boolean).map(Number)
}

/** Rejects anything it does not know: a mistyped `--check` must not start a server. */
export function parseArgs(argv: string[]): { port: number; check: boolean } {
  const out = { port: 3187, check: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check') out.check = true
    else if (argv[i] === '--port') {
      const v = argv[++i] ?? ''
      out.port = /^\d+$/.test(v) ? Number(v) : 0
      if (out.port < 1 || out.port > 65535) throw new Error('--port needs a port number')
    } else throw new Error(`unknown argument ${argv[i]} (known: --port <n>, --check)`)
  }
  return out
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
  const { port, check } = parseArgs(process.argv.slice(2))
  const stateDir = process.env.BENCH_STATE_DIR
  if (!stateDir) {
    throw new Error('BENCH_STATE_DIR is not set. Set it in benchmark/kit/local.env to the folder with the live data.')
  }
  if (!path.isAbsolute(stateDir)) throw new Error(`BENCH_STATE_DIR must be a full path, not ${stateDir}`)
  const info = inspectState(stateDir)
  console.log(`data: ${stateDir} (${info.runs} batches, ${info.results} results)`)
  assertMigrations(info, stateDir)
  if (check) return
  assertWritable(info.file)
  if (await portInUse(port)) throw new Error(`port ${port} is already in use; a running server is left alone`)
  const users = processesUsing(stateDir)
  if (users.length) throw new Error(`another process already uses ${stateDir} (pid ${users.join(', ')}); never run two servers on one folder`)

  const child = spawn(
    path.join(API_DIR, 'node_modules/.bin/wrangler'),
    ['dev', '--port', String(port), '--persist-to', stateDir],
    { cwd: API_DIR, stdio: 'inherit' },
  )
  // Never leave wrangler running on its own. Ctrl-C in a terminal reaches it directly, so give it a
  // moment to stop by itself; an interrupt sent only to this process has to be passed on.
  process.on('SIGINT', () => setTimeout(() => child.kill('SIGTERM'), 1000))
  for (const s of ['SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) process.on(s, () => child.kill('SIGTERM'))
  child.once('error', (e) => {
    console.error(`ERROR: could not start wrangler: ${e.message}`)
    process.exitCode = 1
  })
  child.once('exit', (code) => process.exit(code ?? 1))
}

// Real paths on both sides: with a symlink in the path, this would silently do nothing and exit 0.
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e: unknown) => {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  })
}
