'use client'

import { FormEvent, useState } from 'react'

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
  runKind: 'Kind', task: 'Task', testVersion: 'Test version', checksVersion: 'Checks version', agent: 'Agent', setup: 'Setup', model: 'Model', agentVersion: 'Version',
  runs: 'Runs', extraRuns: 'Extra runs', passed: 'Passed', measuredPasses: 'Runs with checks', falseDone: 'False done',
  setupProblems: 'Not valid', setupProblemReasons: 'Why not valid', machineLeaks: 'Left files or processes',
  singleRoleRuns: 'Single role', askedBeforeBuilding: 'Asked first', ambiguityBehaviourPassed: 'Ambiguity checks', medianSeconds: 'Median seconds',
  tokensPerModel: 'Tokens per model / run (new / cache-w / cache-r / out)',
  knownCostUsd: 'Known cost (USD, extra)', partialCost: 'Partial cost',
}

export default function Benchmarks() {
  const [rows, setRows] = useState<Row[]>([])
  const [message, setMessage] = useState('')
  const [loading, setLoading] = useState(false)

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const base = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3187'
    const batch = encodeURIComponent(String(data.get('batch')).trim())
    const url = new URL(`${base}/v1/bench/batches/${batch}/comparison`)
    for (const field of ['agent', 'setup', 'model', 'task', 'agentVersion']) {
      const value = String(data.get(field) || '').trim()
      if (value) url.searchParams.set(field, value)
    }
    setRows([])
    setMessage('')
    setLoading(true)
    try {
      const response = await fetch(url, { headers: { 'X-API-Key': String(data.get('key')).trim() }, cache: 'no-store' })
      if (!response.ok) throw new Error(`Comparison request failed (HTTP ${response.status}).`)
      const result = await response.json()
      setRows(result.data)
      if (!result.data.length) setMessage('No runs match these filters.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not load comparison.')
    } finally {
      setLoading(false)
    }
  }

  return <main className="space-y-6">
    <h1 className="text-3xl font-bold">Agent benchmark comparison</h1>
    <form onSubmit={compare} className="grid gap-3 sm:grid-cols-3">
      {Object.entries({ key: 'Benchmark read key', batch: 'Batch ID', agent: 'Agent', setup: 'Setup', model: 'Model', task: 'Task', agentVersion: 'Agent version' }).map(([field, label]) =>
        <label key={field}>{label}<input className="block w-full rounded-sm border p-2" name={field}
          required={field === 'key' || field === 'batch'} autoComplete="off" type={field === 'key' ? 'password' : 'text'} /></label>)}
      <button disabled={loading} className="rounded-sm bg-blue-700 p-2 text-white">{loading ? 'Loading…' : 'Compare runs'}</button>
    </form>
    <p role="status">{message}</p>
    {rows.length > 0 && <div className="space-y-6">
      <div className="overflow-x-auto"><table>
        <thead><tr>{Object.values(columns).map(label => <th className="p-2 text-left" key={label}>{label}</th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={JSON.stringify(row)}>{Object.keys(columns).map(key =>
          <td className="border-t p-2" key={key}>{key === 'knownCostUsd' ? fmtUsd(row[key]) : String(row[key] ?? '—')}</td>)}</tr>)}</tbody>
      </table></div>
      {rows.some(r => Array.isArray(r.tokensByRole) && (r.tokensByRole as RoleTokenRow[]).length > 0) && (
        <div className="overflow-x-auto">
          <h2 className="text-xl font-semibold mb-2">Tokens by role &amp; model (per run; USD extra)</h2>
          <table>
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
    </div>}
  </main>
}
