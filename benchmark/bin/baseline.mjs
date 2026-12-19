#!/usr/bin/env node
// A single-turn patch baseline. Only the ticket and tracked starter text go to the model.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile, appendFile, rm, open } from 'node:fs/promises'
import path from 'node:path'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const frozen = 'gridcalc-sort@a9daf3fc26aa5955ae805ace69ba3b01cc57a2d2817a30db25d41aa34eda43ed'

async function main() {
  const [bundleDir, dest, reference, agent, provider, model, setup, repetition, ...extra] = process.argv.slice(2)
  if ([bundleDir, dest].some(arg => !arg || arg.startsWith('-')) || extra.length || reference !== frozen || agent !== 'patch-baseline' || provider !== 'openai' ||
      !/^[a-zA-Z0-9._-]{1,100}$/.test(model || '') || setup !== 'one-shot' || !/^[1-9][0-9]{0,5}$/.test(repetition || '')) {
    throw new Error('Usage: baseline PULLED_DIR NEW_RUN_DIR GRIDCALC_REFERENCE patch-baseline openai MODEL one-shot REPETITION')
  }
  const key = process.env.OPENAI_API_KEY
  if (!key || /\s/.test(key)) throw new Error('Set OPENAI_API_KEY for the benchmark account')
  const [task, version] = reference.split('@')
  const ticket = await readFile(path.join(bundleDir, 'ticket.md'), 'utf8')
  const archive = await readFile(path.join(bundleDir, 'starter.zip'))
  if (sha(JSON.stringify([task, sha(ticket), sha(archive)])) !== version) throw new Error('Pulled task integrity check failed')
  await mkdir(dest)
  const cwd = path.resolve(dest, 'project')
  const env = { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: '/dev/null' }
  const runGit = (args, options = {}) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options,
  })
  const files = []
  try {
    await mkdir(cwd)
    const zip = path.resolve(dest, 'starter.zip')
    await writeFile(zip, archive)
    execFileSync('unzip', ['-q', zip], { cwd, env })
    runGit(['init', '--template=', '-q'])
    runGit(['add', '--force', '.'])
    runGit(['-c', 'user.name=Benchmark', '-c', 'user.email=benchmark@example.invalid', 'commit', '-qm', 'Frozen starter'])
    for (const name of runGit(['ls-files', '-z']).split('\0').filter(Boolean)) {
      files.push({ name, content: await readFile(path.join(cwd, name), 'utf8') })
    }
  } catch (error) {
    await rm(dest, { recursive: true, force: true })
    throw error
  }
  const start = new Date()
  const runId = sha(JSON.stringify([reference, agent, provider, model, setup, repetition]))
  const result = {
    schema: 'tamma-benchmark-run/2', run_id: runId, dry_run: false, driver: agent,
    setup: { id: 0, label: setup }, orchestrator: { provider: agent, model }, model_provider: provider,
    task: { id: task, slug: task, version }, run_index: Number(repetition), started_at: start.toISOString(),
    outcome: 'failed', end_reason: 'request_failed', roles_used: { distinct: 0 }, ai: { totals: { cost_usd_est: null, cost_is_partial: true } },
  }
  const event = stage => appendFile(path.join(dest, 'timeline.jsonl'), JSON.stringify({ at: new Date().toISOString(), stage }) + '\n')
  await event('started')
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3600000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, store: false, instructions: 'Implement the ticket. Return only a unified git diff applicable to this repository. No Markdown fences.',
        input: JSON.stringify({ ticket, files }) }),
    })
    if (!response.ok) throw new Error('Provider HTTP ' + response.status)
    const body = await response.json()
    result.reported_model = body.model
    result.ai.totals.input_tokens = body.usage?.input_tokens ?? null
    result.ai.totals.output_tokens = body.usage?.output_tokens ?? null
    result.ai.totals.turns = 1
    result.roles_used.distinct = 1
    result.ai.totals.cache_read_tokens = body.usage?.input_tokens_details?.cached_tokens ?? null
    if (body.status !== 'completed') {
      result.end_reason = body.status === 'incomplete' ? 'incomplete_response' : 'request_failed'
      throw new Error('Provider did not complete the response')
    }
    if (!Array.isArray(body.output)) throw new Error('Invalid provider response')
    result.end_reason = 'invalid_patch'
    const diff = body.output.filter(item => item?.type === 'message' && Array.isArray(item.content))
      .flatMap(item => item.content).filter(item => item?.type === 'output_text' && typeof item.text === 'string')
      .map(item => item.text).join('\n')
    if (!diff.trim()) throw new Error('Empty patch')
    const apply = { input: diff.endsWith('\n') ? diff : diff + '\n', stdio: ['pipe', 'ignore', 'ignore'] }
    runGit(['apply', '--cached', '--whitespace=nowarn', '-'], apply)
    const regular = runGit(['ls-files', '-s', '-z']).split('\0').filter(Boolean).every(entry => /^100(644|755) /.test(entry))
    runGit(['read-tree', 'HEAD'])
    if (!regular) throw new Error('Patch requires unsupported file types')
    runGit(['apply', '--index', '--whitespace=nowarn', '-'], apply)
    result.outcome = 'done'
    result.end_reason = 'patch_applied'
    result.orchestrator_done = { said_done: true }
  } catch (error) {
    result.failures = [{ stage: agent, reason: result.end_reason }]
    throw error
  } finally {
    result.ended_at = new Date().toISOString()
    result.wall_time_s = (Date.parse(result.ended_at) - start.getTime()) / 1000
    const patch = await open(path.join(dest, 'changes.diff'), 'w')
    try {
      runGit(['diff', '--cached', '--binary', '--no-ext-diff'], { stdio: ['ignore', patch.fd, 'pipe'] })
    } finally {
      await patch.close()
    }
    await event(result.end_reason)
    await writeFile(path.join(dest, 'result.json'), JSON.stringify(result, null, 2))
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
