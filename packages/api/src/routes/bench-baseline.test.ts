import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import bundle from '../services/bench/tasks/gridcalc-sort.json'
import { runFileSchema } from '../services/bench/run-file'
import { rolesUsed } from '../services/bench/ingest.service'

it.each(['completed', 'incomplete'])('records a %s response for B2', async status => {
  const dir = await mkdtemp(path.join(tmpdir(), 'baseline-test-'))
  try {
    await writeFile(path.join(dir, 'ticket.md'), bundle.ticket)
    await writeFile(path.join(dir, 'starter.zip'), Buffer.from(bundle.archive, 'base64'))
    const response = { status, output: [{ type: 'message', content: [{ type: 'output_text',
      text: 'diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+example\n' }] }] }
    await writeFile(path.join(dir, 'mock.mjs'), 'globalThis.fetch = async () => Response.json(' + JSON.stringify(response) + ')')
    const cli = fileURLToPath(new URL('../../../../benchmark/bin/baseline.mjs', import.meta.url))
    const run = promisify(execFile)(process.execPath, ['--import', './mock.mjs', cli, '.', 'result',
      bundle.task + '@' + bundle.version, 'patch-baseline', 'openai', 'test-model', 'one-shot', '1'],
      { cwd: dir, env: { OPENAI_API_KEY: 'fixture', GIT_DIR: '/nonexistent/poisoned' } })
    if (status === 'completed') await run
    else await expect(run).rejects.toThrow()
    const result = runFileSchema.parse(JSON.parse(await readFile(path.join(dir, 'result/result.json'), 'utf8')))
    expect(rolesUsed(result)).toEqual({ distinct: 1, singleRoleRun: false })
    expect(result.end_reason).toBe(status === 'completed' ? 'patch_applied' : 'incomplete_response')
    if (status === 'completed') expect(await readFile(path.join(dir, 'result/project/new.txt'), 'utf8')).toBe('example\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
