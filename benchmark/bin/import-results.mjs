// Import one recorded UI results folder or a saved Claude Code proof into an existing batch.
import { createReadStream } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'

const [folder, batch, mode, ...extra] = process.argv.slice(2)
if (!folder || !batch || extra.length || (mode && mode !== '--baseline')) throw Error('Usage: import-results FOLDER BATCH_ID [--baseline]')
const key = process.env.BENCH_API_KEY
if (!key) throw Error('Set BENCH_API_KEY (bench:ingest)')
const base = new URL(process.env.BENCH_API_URL || 'http://localhost:3187')
if (base.username || base.password || base.search || base.hash ||
    (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(base.hostname)))) throw Error('Invalid API URL')
base.pathname = base.pathname.replace(/\/+$/, '') + '/v1/bench/batches/' + encodeURIComponent(batch) + '/runs'
const json = async file => JSON.parse(await readFile(path.join(folder, file), 'utf8'))
async function request(suffix, options) {
  const res = await fetch(base.href + suffix, { ...options, redirect: 'error', duplex: 'half', signal: AbortSignal.timeout(180000),
    headers: { ...options.headers, 'X-API-Key': key } })
  if (!res.ok) throw Error(`Import HTTP ${res.status}: ${(await res.json().catch(() => ({}))).error || 'request failed'}`)
  return res.json()
}
async function upload(result, kind, file, bytes) {
  const source = path.join(folder, file)
  const size = bytes ? bytes.length : (await stat(source)).size
  const hash = createHash('sha256')
  if (bytes) hash.update(bytes)
  else for await (const chunk of createReadStream(source)) hash.update(chunk)
  const digest = hash.digest('hex')
  const receipt = await request('/' + encodeURIComponent(result) + '/artifacts/' + kind, { method: 'PUT',
    headers: { 'Content-Length': String(size), 'X-Content-SHA256': digest }, body: bytes || createReadStream(source) })
  if (receipt.sha256 !== digest || !['new','unchanged'].includes(receipt.status)) throw Error('Invalid artifact receipt')
  return receipt.status
}
let count = 0
for (const file of mode ? ['result.json'] : (await readdir(folder)).filter(n => n.endsWith('.json') && !n.endsWith('.timeline.json') && n !== 'summary.json').sort()) {
  const src = await json(file)
  if (src.schema !== 'tamma-benchmark-run/2') continue
  const stem = file.slice(0,-5)
  let record = src, timeline
  if (!mode) {
    if (src.driver !== 'ui' || src.run_id !== stem || src.dry_run) throw Error('Expected a recorded UI run named for its run ID')
    const t = await json(stem + '.timeline.json')
    if (t.schema !== 'tamma-benchmark-ui-timeline/1' || t.run_id !== stem) throw Error('Mismatched UI timeline')
    const rows = [{ at: t.request_at, stage: 'ui_request' },
      ...t.person_tool_calls.map(e => ({ at: e.at, stage: 'ui_tool', name: e.tool })),
      ...t.app_events.map(e => ({ at: e.at, stage: 'ui_event', name: e.type }))]
    rows.sort((a,b) => Date.parse(a.at) - Date.parse(b.at))
    timeline = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    // Select benchmark data only. Desktop configuration, transcripts and account inventories stay on the runner.
    record = Object.fromEntries(['schema','run_id','setup','task','run_index','started_at','ended_at','wall_time_s',
      'outcome','end_reason','kit_checks','quality_checks','verdicts','failures','diff','roles_used','ceiling_minutes',
      'too_slow','orchestrator_done'].filter(k => k in src).map(k => [k,src[k]]))
    record.driver = 'tamma-desktop'
    record.orchestrator = { provider: 'tamma-desktop', model: src.orchestrator.model }
    record.app = { version: src.app?.version }
    record.ai = { totals: src.ai?.totals, by_role: src.ai?.by_role }
  }
  const {data} = await request('', { method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify(record) })
  const artifacts = {}
  artifacts.timeline = await upload(data.id,'timeline',mode ? 'timeline.jsonl' : stem + '.timeline.json',timeline)
  artifacts.video = await upload(data.id,'video',mode ? 'video.mov' : stem + '.mov')
  if (mode) artifacts.diff = await upload(data.id,'diff','changes.diff')
  console.log(JSON.stringify({run:src.run_id,result:data.id,status:data.status,artifacts}))
  count++
}
if (!count) throw Error('No kit v2 records found')
