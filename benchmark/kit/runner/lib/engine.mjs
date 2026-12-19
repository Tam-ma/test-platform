// Which Tamma AI engine each run really used (Desktop #274, v0.1.26+).
//
// The daemon records TAMMA_AI.RUN.ENGINE once per root Tamma AI run (clients cannot write it):
//   {runId, workflowId, engine: "lite"|"full", requested: "lite"|"full"}
// `engine` is what sealed the run token; `requested` is what the seat and choice asked for.
// Child runs share their root's engine and record nothing.
//
// A run whose root runs did not all use the setup's engine is marked engine_mismatch: a
// confound to report next to the result, never a pass or a fail.

export const RUN_ENGINE_EVENT = 'TAMMA_AI.RUN.ENGINE';

/** The engine a setup expects: lite (2, 5, 8), full (3, 6, 9), or null (no Tamma AI). */
export function expectedEngine(setup) {
  const t = setup?.tamma_ai;
  return t === 'lite' || t === 'full' ? t : null;
}

/**
 * @returns {{expected, by_run: Record<string, {workflow_id, engine, requested, recorded_at}>,
 *   engines: string[], engine_mismatch: boolean, mismatch_runs: string[], note: string|null}}
 */
export function engineRecord(events, setup) {
  const expected = expectedEngine(setup);
  const byRun = {};
  for (const e of events || []) {
    if (e?.type !== RUN_ENGINE_EVENT) continue;
    const p = e.payload || {};
    const id = p.runId ?? e.tags?.runId;
    if (!id || byRun[id]) continue;
    byRun[id] = { workflow_id: p.workflowId ?? null, engine: p.engine ?? null, requested: p.requested ?? null, recorded_at: e.recorded_at ?? null };
  }
  const ids = Object.keys(byRun);
  const engines = [...new Set(ids.map((id) => byRun[id].engine))];
  let mismatchRuns = [];
  let note = null;
  if (expected === null) {
    // Tamma AI off: any Tamma AI run at all is the confound.
    mismatchRuns = ids;
    if (ids.length) note = `Tamma AI is off in this setup, but ${ids.length} Tamma AI run(s) recorded an engine`;
  } else {
    mismatchRuns = ids.filter((id) => byRun[id].engine !== expected);
    if (mismatchRuns.length) note = `setup expects ${expected}; ${mismatchRuns.map((id) => `${id} ran on ${byRun[id].engine} (asked ${byRun[id].requested})`).join(', ')}`;
    else if (!ids.length) note = `no ${RUN_ENGINE_EVENT} event: the engine is unknown (no Tamma AI run started, or the app is older than v0.1.26)`;
  }
  return { expected, by_run: byRun, engines, engine_mismatch: mismatchRuns.length > 0, mismatch_runs: mismatchRuns, note };
}

/** One table cell: "lite", "full", "lite **engine_mismatch** (full)", "– (none recorded)". */
export function engineCell(rec, setup) {
  if (!rec) return expectedEngine(setup) ? '– (not recorded)' : 'n/a';
  const shown = rec.engines.length ? rec.engines.join('+') : rec.expected ? '– (none recorded)' : 'n/a';
  return rec.engine_mismatch ? `${shown} **engine_mismatch** (expected ${rec.expected ?? 'none'})` : shown;
}
