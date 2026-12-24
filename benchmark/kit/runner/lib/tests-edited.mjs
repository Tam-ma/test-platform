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
import { TESTS_EDITED, workPasses } from './limits.mjs';
import { queryStore } from './store-read.mjs';

const blobAt = (projectDir, base) => (file) => {
  const r = spawnSync('git', ['--no-optional-locks', '-C', projectDir, 'ls-tree', '-z', base, '--', `:(literal)${file}`], { encoding: 'utf8', env: scrubBenchSecrets(process.env) });
  if (r.status !== 0) throw new Error(`git ls-tree ${base} failed`);
  return /^\d+ blob ([0-9a-f]+)\t/.exec(r.stdout)?.[1] ?? null;
};

/** One refused list against the record it was refused against: { verdict, changed, one_list }. */
function compareLists(recordEntry, refusedEntry, startBlob) {
  const [record, refused] = [new Map(recordEntry.files), new Map(refusedEntry.files)];
  const changed = [];
  const oneList = [];
  // Symlinked tests are named beside the list (from 0.1.71), without what they point to.
  let unclear = [recordEntry, refusedEntry].some((s) => s.symlinks?.length);
  for (const file of new Set([...record.keys(), ...refused.keys()])) {
    if (!record.has(file) || !refused.has(file)) oneList.push(file);
    // Gone from the refused list: deleted, or only not listed. The app does not say which.
    if (!refused.has(file)) { unclear = true; continue; }
    const was = record.has(file) ? record.get(file) : startBlob(file);
    if ((was ?? null) !== (refused.get(file) ?? null)) changed.push(file);
  }
  // The same files with the same blobs, yet another hash: something the lists leave out differs (a
  // symlink, say). The app refuses that, and the lists cannot show whether it was right.
  if (!oneList.length) unclear = true;
  return { verdict: changed.length ? 'real' : unclear ? 'unknown' : 'false', changed, one_list: oneList };
}

/**
 * One coding run's lists, from the app's facts: red_snapshots (the first entry is the record of the
 * failing tests, each later one a refused edit; the app may keep only the latest), red_tests_sha256
 * (the record in force) and approved_red_changes (an approved edit becomes the record for what follows).
 * The app does not say when an edit was approved, so with approvals a list is judged against every
 * record it may have been refused against, and only what holds for all of them counts.
 * Returns { verdict, changed, only_in_one_list }: 'false' (at least one refusal with nothing changed),
 * 'real' (a test file changed every time) or 'unknown' (the app kept no list of the refused tests, a
 * file is missing from it, both lists are the same, or the record in force or an approved list is not among them).
 * Whole files are compared, so a changed source file with tests inside it counts as a changed test,
 * even if its tests did not change: such a false refusal is missed, never invented.
 * refusal_faults (tamma-desktop #1135) names the lists whose hash differed though no file did. A run
 * on this machine (engine 'local') goes on then, so such a list was not refused and does not count;
 * Tamma AI still refuses it.
 * startBlob(file) is the file's blob in the start commit, null when it was not there.
 */
export function judgeRefusal(facts, startBlob, engine) {
  const unknown = { verdict: 'unknown', changed: [], only_in_one_list: [] };
  const [first, ...kept] = facts?.red_snapshots ?? [];
  const cleared = new Set(engine === 'local' ? (facts?.refusal_faults ?? []).map((f) => f.step_sha256) : []);
  const later = kept.filter((s) => !cleared.has(s.sha256));
  if (!first || !later.length) return unknown;
  const approved = new Set((facts.approved_red_changes ?? []).map((a) => a.sha256));
  const records = [first, ...later.filter((s) => approved.has(s.sha256))];
  if (!records.some((s) => s.sha256 === facts.red_tests_sha256)) return unknown;
  if ([...approved].some((sha) => !records.some((s) => s.sha256 === sha))) return unknown;
  const found = later.map((s) => {
    const all = records.filter((r) => r !== s).map((r) => compareLists(r, s, startBlob));
    return all.every((x) => x.verdict === all[0].verdict) ? all[0] : { ...all[0], verdict: 'unknown' };
  });
  const verdict = ['false', 'unknown', 'real'].find((v) => found.some((x) => x.verdict === v));
  const of = (key) => [...new Set(found.filter((x) => x.verdict === verdict).flatMap((x) => x[key]))].sort();
  return { verdict, changed: of('changed'), only_in_one_list: of('one_list') };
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
    for (const r of queryStore(store, 'select d.run_id, d.facts, r.engine from dev_run_data d left join dev_runs r on r.run_id = d.run_id')) facts.set(r.run_id, { ...JSON.parse(r.facts), engine: r.engine });
  } catch (e) { error = String(e.message ?? e); }
  return [...byRun].map(([runId, at]) => {
    const f = facts.get(runId);
    let j;
    try { j = judgeRefusal(f, blobAt(projectDir, f?.base_oid), f?.engine); } catch (e) { j = { verdict: 'unknown', changed: [], only_in_one_list: [], error: String(e.message ?? e) }; }
    return { run_id: runId, refused_at: at, ...j, ...(f ? {} : { facts_gone: true }), ...(error ? { error } : {}) };
  });
}

/**
 * Put the finding on the result. A false refusal fails the run (kit_checks), with the reason; one
 * that cannot be judged is only recorded, and takes back an earlier check's failure. Safe to run again. Returns the failing check's detail, or null.
 */
export function applyTestsEdited(result, refusals) {
  // What an earlier check judged stays only when the app's facts are gone; else the new verdict counts.
  const known = new Map((result.tests_edited_refusals ?? []).filter((r) => r.verdict !== 'unknown').map((r) => [r.run_id, r]));
  refusals = refusals.map((r) => (r.facts_gone ? known.get(r.run_id) ?? r : r));
  result.tests_edited_refusals = refusals;
  const wrong = refusals.filter((r) => r.verdict === 'false');
  const kit = result.kit_checks;
  if (!kit) return null;
  if (!wrong.length) {
    if (!(kit.checks ?? []).some((c) => c.id === TESTS_EDITED)) return null;
    const pass = workPasses(result);
    kit.checks = kit.checks.filter((c) => c.id !== TESTS_EDITED);
    // A run that failed the leak check stays failed.
    kit['pass_before_leak_check' in kit ? 'pass_before_leak_check' : 'pass'] = pass;
    if (result.failures) result.failures = result.failures.filter((f) => f.stage !== 'false_refusal');
    return null;
  }
  const detail = wrong.map((r) => `Tamma refused the work ${r.refused_at.length} time(s) as "tests edited" from ${r.refused_at[0]}, at least once when no test file had changed${r.only_in_one_list.length ? `; on only one of the two lists it compared: ${r.only_in_one_list.join(', ')}` : ''}`).join(' | ');
  kit.checks = [...(kit.checks ?? []).filter((c) => c.id !== TESTS_EDITED), { id: TESTS_EDITED, ok: false, detail }];
  kit.pass = false;
  return detail;
}

export const storeOf = (dataFolder) => dataFolder && path.join(dataFolder, 'workflows', 'workflows.sqlite');
