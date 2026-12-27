'use client'

import { FormEvent, useEffect, useState } from 'react'

type RoleTokenRow = {
  role: string
  model: string
  turns: number
  newInputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  outputTokens: number
  costUsd: number | null
}

type BatchRow = {
  id: string
  label: string | null
  startedAt: string | number | null
  totalModels: number
  totalTasks: number
}

type JudgeRow = {
  id: string
  judgeRole: string
  judgeModel: string
  status: string | null
  taskDone: boolean | null
  testsPass: boolean | null
  quality: number | null
  reasoning: string | null
  scores: Record<string, { score?: number; reason?: string }> | null
  rubricVersion: string | null
  selfJudged: boolean
  disagreesWithChecks: boolean | null
  seconds: number | null
}

type RunSummary = {
  id: string
  runKey: string | null
  taskId: string
  testVersion: string | null
  checksVersion: string | null
  modelId: string
  modelProvider: string | null
  effort: string | null
  outcome: string | null
  compiles: boolean | null
  isExtra: boolean
}

type RunDetail = {
  run: RunSummary & { taskDescription?: string | null }
  judges: JudgeRow[]
  checkJudgeDisagreement: boolean
}

type Row = Record<string, string | number | boolean | null | unknown>

function fmtTok(v: unknown) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—'
  const n = Math.round(v)
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 100_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function fmtUsd(v: unknown) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—'
  return `$${v.toFixed(v < 1 ? 3 : 2)}`
}

const columns = {
  runKind: 'Kind', task: 'Task', taskDescription: 'About', testVersion: 'Test version', checksVersion: 'Checks version',
  agent: 'Agent', setup: 'Setup', model: 'Model', agentVersion: 'Version',
  runs: 'Runs', extraRuns: 'Extra runs', passed: 'Passed', checkJudgeDisagreements: 'Check/judge disagreements',
  selfJudgedRuns: 'Self-judged', falseDone: 'False done',
  askedBeforeBuilding: 'Asked first', ambiguityBehaviourPassed: 'Ambiguity checks', medianSeconds: 'Median seconds',
  tokensPerModel: 'Tokens per model / run (new / cache-w / cache-r / out)',
  knownCostUsd: 'Known cost (USD, extra)',
}

const API_BASE = () => process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3187'

export default function Benchmarks() {
  const [batches, setBatches] = useState<BatchRow[]>([])
  const [selectedBatch, setSelectedBatch] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [selectedDetail, setSelectedDetail] = useState<RunDetail | null>(null)
  const [message, setMessage] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    fetch(`${API_BASE()}/v1/bench/batches`, { credentials: 'include', cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (Array.isArray(j?.data)) {
          setBatches(j.data)
          if (j.data[0]?.id) setSelectedBatch(j.data[0].id)
        }
      })
      .catch(() => {})
  }, [])

  async function loadBatch(batchId: string, filters: Record<string, string> = {}) {
    if (!batchId) return
    const url = new URL(`${API_BASE()}/v1/bench/batches/${encodeURIComponent(batchId)}/comparison`)
    for (const [k, v] of Object.entries(filters)) if (v) url.searchParams.set(k, v)
    setRows([])
    setRuns([])
    setSelectedDetail(null)
    setMessage('')
    setLoading(true)
    try {
      const [cmpRes, runsRes] = await Promise.all([
        fetch(url, { credentials: 'include', cache: 'no-store' }),
        fetch(`${API_BASE()}/v1/bench/batches/${encodeURIComponent(batchId)}/runs`, { credentials: 'include', cache: 'no-store' }),
      ])
      if (!cmpRes.ok) throw new Error(`Comparison request failed (HTTP ${cmpRes.status}).`)
      const cmpJson = await cmpRes.json()
      setRows(cmpJson.data ?? [])
      if (runsRes.ok) {
        const runsJson = await runsRes.json()
        setRuns(runsJson.data ?? [])
      }
      if (!cmpJson.data?.length) setMessage('No runs match these filters.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not load comparison.')
    } finally {
      setLoading(false)
    }
  }

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const batch = String(data.get('batch') || selectedBatch).trim()
    const filters: Record<string, string> = {}
    for (const field of ['agent', 'setup', 'model', 'task', 'agentVersion']) {
      const value = String(data.get(field) || '').trim()
      if (value) filters[field] = value
    }
    await loadBatch(batch, filters)
  }

  async function openRunDetail(resultId: string) {
    if (!selectedBatch) return
    const res = await fetch(
      `${API_BASE()}/v1/bench/batches/${encodeURIComponent(selectedBatch)}/runs/${encodeURIComponent(resultId)}`,
      { credentials: 'include', cache: 'no-store' },
    )
    if (res.ok) {
      const json = await res.json()
      setSelectedDetail(json.data ?? null)
    }
  }

  return <main className="space-y-6">
    <h1 className="text-3xl font-bold">Mithqal benchmarks</h1>
    <form onSubmit={compare} className="grid gap-3 sm:grid-cols-3">
      <label>
        Batch
        <select
          className="block w-full rounded-sm border p-2 bg-white"
          name="batch"
          value={selectedBatch}
          onChange={(e) => setSelectedBatch(e.target.value)}
          required
        >
          {batches.length === 0 && <option value="">No batches yet</option>}
          {batches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.label || b.id} ({b.totalModels} models, {b.totalTasks} tasks)
            </option>
          ))}
        </select>
      </label>
      {Object.entries({ agent: 'Agent', setup: 'Setup', model: 'Model', task: 'Task', agentVersion: 'Agent version' }).map(([field, label]) =>
        <label key={field}>{label}<input className="block w-full rounded-sm border p-2" name={field} autoComplete="off" type="text" /></label>)}
      <button disabled={loading || !selectedBatch} className="rounded-sm bg-blue-700 p-2 text-white">{loading ? 'Loading…' : 'Compare runs'}</button>
    </form>
    <p role="status">{message}</p>
    {rows.length > 0 && <div className="space-y-6">
      <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead><tr>{Object.values(columns).map(label => <th className="p-2 text-left" key={label}>{label}</th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={JSON.stringify(row)}>{Object.keys(columns).map(key =>
          <td className="border-t p-2 align-top" key={key}>{key === 'knownCostUsd' ? fmtUsd(row[key]) : String(row[key] ?? '—')}</td>)}</tr>)}</tbody>
      </table></div>
      {rows.some(r => Array.isArray(r.tokensByRole) && (r.tokensByRole as RoleTokenRow[]).length > 0) && (
        <div className="overflow-x-auto">
          <h2 className="text-xl font-semibold mb-2">Tokens by role &amp; model (per run; USD extra)</h2>
          <table className="w-full text-sm">
            <thead><tr>{['Task', 'Agent', 'Setup', 'Role', 'Model', 'Turns / run', 'New input', 'Written to cache', 'Read from cache', 'Output', 'Cost (USD, extra)'].map(h => <th className="p-2 text-left" key={h}>{h}</th>)}</tr></thead>
            <tbody>{rows.flatMap((row) => ((row.tokensByRole as RoleTokenRow[] | undefined) ?? []).map((u) => (
              <tr key={`${row.task}-${row.agent}-${row.setup}-${row.model}-${row.agentVersion}-${u.role}-${u.model}`}>
                <td className="border-t p-2">{String(row.task ?? '—')}</td>
                <td className="border-t p-2">{String(row.agent ?? '—')}</td>
                <td className="border-t p-2">{String(row.setup ?? '—')}</td>
                <td className="border-t p-2">{u.role}</td>
                <td className="border-t p-2">{u.model}</td>
                <td className="border-t p-2">{u.turns}</td>
                <td className="border-t p-2">{fmtTok(u.newInputTokens)}</td>
                <td className="border-t p-2">{fmtTok(u.cacheWriteTokens)}</td>
                <td className="border-t p-2">{fmtTok(u.cacheReadTokens)}</td>
                <td className="border-t p-2">{fmtTok(u.outputTokens)}</td>
                <td className="border-t p-2">{fmtUsd(u.costUsd)}</td>
              </tr>
            )))}</tbody>
          </table>
        </div>
      )}
      {runs.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-xl font-semibold">Runs &amp; judge verdicts</h2>
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead><tr>{['Run', 'Task', 'Test ver', 'Checks ver', 'Model', 'Effort', 'Checks pass', 'Extra', 'Details'].map(h => <th className="p-2 text-left" key={h}>{h}</th>)}</tr></thead>
            <tbody>{runs.map((r) => (
              <tr key={r.id}>
                <td className="border-t p-2 font-mono text-xs">{r.runKey ?? r.id}</td>
                <td className="border-t p-2">{r.taskId}</td>
                <td className="border-t p-2">{r.testVersion ?? '—'}</td>
                <td className="border-t p-2">{r.checksVersion ?? '—'}</td>
                <td className="border-t p-2">{r.modelId}</td>
                <td className="border-t p-2">{r.effort ?? '—'}</td>
                <td className="border-t p-2">{r.compiles === true ? 'pass' : r.compiles === false ? 'fail' : '—'}</td>
                <td className="border-t p-2">{r.isExtra ? 'extra' : 'counted'}</td>
                <td className="border-t p-2">
                  <button type="button" onClick={() => openRunDetail(r.id)} className="text-blue-700 underline">
                    View judgements
                  </button>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        </div>
      )}
      {selectedDetail && (
        <section className="rounded-md border bg-white p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-lg font-semibold">Run detail: {selectedDetail.run.runKey ?? selectedDetail.run.id}</h3>
            {selectedDetail.checkJudgeDisagreement && (
              <span className="rounded-sm bg-amber-100 px-2 py-1 text-xs font-medium text-amber-900">
                Check / judge disagreement (checks decide passed; judges give quality)
              </span>
            )}
          </div>
          {selectedDetail.run.taskDescription && <p className="text-sm text-gray-600">{selectedDetail.run.taskDescription}</p>}
          <div className="grid gap-4 md:grid-cols-2">
            {selectedDetail.judges.map((j) => (
              <div key={j.id} className="rounded-sm border p-3 space-y-2 text-sm">
                <div className="flex flex-wrap items-center gap-2 font-semibold">
                  <span>{j.judgeRole} ({j.judgeModel})</span>
                  {j.selfJudged && <span className="rounded-sm bg-purple-100 px-1.5 py-0.5 text-xs text-purple-900">self-judged</span>}
                  {j.disagreesWithChecks && <span className="rounded-sm bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">disagrees with checks</span>}
                </div>
                <p>Done: <strong>{j.taskDone === true ? 'yes' : j.taskDone === false ? 'no' : '—'}</strong> · Tests pass: <strong>{j.testsPass === true ? 'yes' : j.testsPass === false ? 'no' : '—'}</strong> · Quality: <strong>{j.quality ?? '—'}/5</strong> · Rubric: {j.rubricVersion ?? '—'}</p>
                {j.reasoning && <p className="text-gray-700 whitespace-pre-wrap">{j.reasoning}</p>}
                {j.scores && (
                  <ul className="list-disc pl-5 text-xs text-gray-700 space-y-1">
                    {Object.entries(j.scores).map(([k, v]) => (
                      <li key={k}><strong>{k}</strong>: {v?.score ?? '—'}/5 — {v?.reason ?? ''}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
            {selectedDetail.judges.length === 0 && <p className="text-sm text-gray-500">No judge verdicts recorded yet.</p>}
          </div>
        </section>
      )}
    </div>}
  </main>
}
