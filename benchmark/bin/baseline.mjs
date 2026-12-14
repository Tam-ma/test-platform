#!/usr/bin/env node
// A single-turn patch baseline. Only the ticket and tracked starter text go to the model.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises'
import path from 'node:path'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const frozen = 'gridcalc-sort@92ce80acceae35fe445293b24ebadd9598d40c17a780d3542d14faabfed2c20e'

async function main() {
  const [bundleDir, dest, reference, agent, provider, model, setup, repetition, ...extra] = process.argv.slice(2)
  if (extra.length || reference !== frozen || agent !== 'patch-baseline' || provider !== 'openai' ||
      !/^[a-zA-Z0-9._-]{1,100}$/.test(model || '') || setup !== 'one-shot' || !/^[1-9][0-9]{0,5}$/.test(repetition || '')) {
    throw new Error('Usage: baseline PULLED_DIR NEW_RUN_DIR GRIDCALC_REFERENCE patch-baseline openai MODEL one-shot REPETITION')
  }
  const key = process.env.OPENAI_API_KEY
  if (!key) throw new Error('Set OPENAI_API_KEY for the benchmark account')
  const [task, version] = reference.split('@')
  const ticket = await readFile(path.join(bundleDir, 'ticket.md'), 'utf8')
  const archive = await readFile(path.join(bundleDir, 'starter.zip'))
  if (sha(JSON.stringify([task, sha(ticket), sha(archive)])) !== version) throw new Error('Pulled task integrity check failed')
  await mkdir(dest)
  const cwd = path.resolve(dest, 'project')
  await mkdir(cwd)
  const zip = path.resolve(dest, 'starter.zip')
  await writeFile(zip, archive)
  execFileSync('unzip', ['-q', zip], { cwd })
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Benchmark', '-c', 'user.email=benchmark@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Frozen starter')
  const files = []
  for (const name of git('ls-files', '-z').split('\0').filter(Boolean)) {
    files.push({ name, content: await readFile(path.join(cwd, name), 'utf8') })
  }
  const start = new Date()
  const runId = sha(JSON.stringify([reference, agent, provider, model, setup, repetition]))
  const result = {
    schema: 'tamma-benchmark-run/2', run_id: runId, dry_run: false, driver: agent,
    setup: { id: setup }, orchestrator: { provider: agent, model }, model_provider: provider,
    task: { id: task, slug: task, version }, run_index: Number(repetition), started_at: start.toISOString(),
    outcome: 'failed', end_reason: 'request_failed', ai: { totals: { cost_usd_est: null } },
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
    result.end_reason = 'invalid_patch'
    if (body.status !== 'completed') throw new Error('Provider response incomplete')
    const diff = body.output.flatMap(item => item.content ?? []).filter(item => item.type === 'output_text').map(item => item.text).join('\n')
    if (!diff.trim()) throw new Error('Empty patch')
    execFileSync('git', ['apply', '--index', '--whitespace=nowarn', '-'], { cwd, input: diff.endsWith('\n') ? diff : diff + '\n', stdio: ['pipe', 'ignore', 'ignore'] })
    result.outcome = 'done'
    result.end_reason = 'patch_applied'
    result.orchestrator_done = { said_done: true }
  } finally {
    result.ended_at = new Date().toISOString()
    result.wall_time_s = (Date.parse(result.ended_at) - start.getTime()) / 1000
    await writeFile(path.join(dest, 'changes.diff'), git('diff', '--cached', '--binary', '--no-ext-diff'))
    await event(result.end_reason)
    await writeFile(path.join(dest, 'result.json'), JSON.stringify(result, null, 2))
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
