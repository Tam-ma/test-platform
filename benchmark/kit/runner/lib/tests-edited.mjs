// Did Tamma refuse work as "tests edited" when no test file had changed?
//
// Tamma keeps the failing tests written first as a list of files with their git blobs, and refuses a
// later attempt whose tests differ (rerunReason red_tests_edited). In the 0.1.70 run of 23 Dec it
// compared a list of 8 files with one of 9 (data/rooms.json, unchanged since the start): correct work
// was refused until the run went to debugging, about 40 minutes. The app's own store has both lists,
// so the kit compares them file by file. A file only on the later list is compared with the start commit.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { scrubBenchSecrets } from './util.mjs';
import { TESTS_EDITED } from './limits.mjs';
import { queryStore } from './store-read.mjs';

const blobAt = (projectDir, base) => (file) => {
  const r = spawnSync('git', ['--no-optional-locks', '-C', projectDir, 'ls-tree', '-z', base, '--', `:(literal)${file}`], { encoding: 'utf8', env: scrubBenchSecrets(process.env) });
  if (r.status !== 0) throw new Error(`git ls-tree ${base} failed`);
  return /^\d+ blob ([0-9a-f]+)\t/.exec(r.stdout)?.[1] ?? null;
};

/**
 * One coding run's lists. Returns { verdict, changed, only_in_one_list }: 'false' (nothing changed),
 * 'real' (a test file changed) or 'unknown' (the app kept no list of the refused tests, or a file is missing from it).
 * startBlob(file) is the file's blob in the start commit, null when it was not there.
 */
export function judgeRefusal(snapshots, startBlob) {
  const [first, ...later] = (snapshots ?? []).map((s) => new Map(s.files));
  if (!first || !later.length) return { verdict: 'unknown', changed: [], only_in_one_list: [] };
  const changed = new Set();
  const oneList = new Set();
  let unclear = false;
  for (const now of later) {
    for (const file of new Set([...first.keys(), ...now.keys()])) {
      if (!first.has(file) || !now.has(file)) oneList.add(file);
      // Gone from the later list: deleted, or only not listed. The app does not say which.
      if (!now.has(file)) { unclear = true; continue; }
      const was = first.has(file) ? first.get(file) : startBlob(file);
      if ((was ?? null) !== (now.get(file) ?? null)) changed.add(file);
    }
  }
  return { verdict: changed.size ? 'real' : unclear ? 'unknown' : 'false', changed: [...changed].sort(), only_in_one_list: [...oneList].sort() };
}

/** Every coding run with such refusals: [{ run_id, refused_at, verdict, changed, only_in_one_list }]. */
export function testsEditedRefusals(events, { store, projectDir }) {
  const byRun = new Map();
  for (const e of events) {
    if (e.type !== 'DEVRUN.RUN.STEPPED' || e.payload?.rerunReason !== 'red_tests_edited') continue;
    if (!byRun.has(e.payload.runId)) byRun.set(e.payload.runId, []);
    byRun.get(e.payload.runId).push(e.recorded_at);
  }
  if (!byRun.size) return [];
  const facts = new Map();
  let error = null;
  try {
    for (const r of queryStore(store, 'select run_id, facts from dev_run_data')) facts.set(r.run_id, JSON.parse(r.facts));
  } catch (e) { error = String(e.message ?? e); }
  return [...byRun].map(([runId, at]) => {
    const f = facts.get(runId);
    let j;
    try { j = judgeRefusal(f?.red_snapshots, blobAt(projectDir, f?.base_oid)); } catch (e) { j = { verdict: 'unknown', changed: [], only_in_one_list: [], error: String(e.message ?? e) }; }
    return { run_id: runId, refused_at: at, ...j, ...(error ? { error } : {}) };
  });
}

/**
 * Put the finding on the result. A false refusal fails the run (kit_checks), with the reason; one
 * that cannot be judged is only recorded. Safe to run again. Returns the failing check's detail, or null.
 */
export function applyTestsEdited(result, refusals) {
  // What an earlier check could still judge stays judged after the app's store is gone.
  const known = new Map((result.tests_edited_refusals ?? []).filter((r) => r.verdict !== 'unknown').map((r) => [r.run_id, r]));
  refusals = refusals.map((r) => (r.verdict === 'unknown' ? known.get(r.run_id) ?? r : r));
  result.tests_edited_refusals = refusals;
  const wrong = refusals.filter((r) => r.verdict === 'false');
  const kit = result.kit_checks;
  if (!wrong.length || !kit) return null;
  const detail = wrong.map((r) => `Tamma refused the work ${r.refused_at.length} time(s) as "tests edited" from ${r.refused_at[0]}, but no test file had changed${r.only_in_one_list.length ? `; on only one of the two lists it compared: ${r.only_in_one_list.join(', ')}` : ''}`).join(' | ');
  kit.checks = [...(kit.checks ?? []).filter((c) => c.id !== TESTS_EDITED), { id: TESTS_EDITED, ok: false, detail }];
  kit.pass = false;
  return detail;
}

export const storeOf = (dataFolder) => dataFolder && path.join(dataFolder, 'workflows', 'workflows.sqlite');
