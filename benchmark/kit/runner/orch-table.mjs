#!/usr/bin/env node
// The orchestrator table: orchestrator x setup x task, for the orchestrator matrix (only the chat
// role's model varies; stage roles stay on the app's ranking).
//   node runner/orch-table.mjs --dirs <dir,...> --tasks t1,t2 [--out file.md] [--json file.json]
// Columns: runs, pass rate, false-done rate (said done but failed), plan rounds (plan revisions in
// the run's workflows.sqlite), questions asked and who asked them, median time, subscription share
// (each account's plan usage after minus before, summed over the runs), stage models seen.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, writeJson } from './lib/util.mjs';
import { askedBy } from './asked-by.mjs';
import { queryStore } from './lib/store-read.mjs';
import { isTooSlow, isValid, passed, workPasses } from './lib/limits.mjs';

const args = parseArgs(process.argv.slice(2));
const dirs = String(args.dirs).split(',').map((d) => path.resolve(d.trim()));
const TASKS = String(args.tasks).split(',').map((s) => s.trim());

const runs = [];
for (const d of dirs) {
  if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d).filter((x) => /^s\d+__orch-.+__task-.+__run-\d+\.json$/.test(x))) {
    const r = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
    if (TASKS.includes(r.task?.id) && r.setup?.id !== 0) runs.push({ ...r, _file: path.join(d, f) });
  }
}

/** Plan revisions the run produced (documents of type plan), from its workflows.sqlite. */
function planRounds(r) {
  const db = r.artifacts?.data_folder && path.join(r.artifacts.data_folder, 'workflows', 'workflows.sqlite');
  if (!db || !fs.existsSync(db)) return null;
  const n = Number(queryStore(db, "select count(*) as n from documents where document_type='plan'")[0]?.n);
  return Number.isFinite(n) ? n : null;
}
/** Each account's plan-usage change over the run (percentage points of its window). */
function usageDelta(r) {
  const before = Object.fromEntries((r.plan_usage_before || []).map((a) => [a.account, a.live_pct]));
  const d = {};
  for (const a of r.plan_usage_after || []) {
    const b = before[a.account];
    if (typeof a.live_pct === 'number' && typeof b === 'number' && a.live_pct >= b) d[a.account] = a.live_pct - b;
  }
  return d;
}
const orch = (r) => `${r.orchestrator?.account ?? '?'}/${r.orchestrator?.model ?? '?'}`;
const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};
const dur = (s) => (typeof s === 'number' ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s` : '–');
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}% (${a}/${b})` : '–');

const groups = new Map();
for (const r of runs) {
  const k = [orch(r), r.setup?.id, r.task.id].join('|');
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}
const head = ['Orchestrator', 'Setup', 'Task', 'Runs', 'Pass rate', 'Too slow', 'False-done rate', 'Server done, not verified', 'Plan rounds (per run)', 'Questions asked (by whom)', 'Median time', 'Subscription share (sum, % points)', 'Stage models seen'];
const rows = [];
const json = [];
for (const [k, all] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
  // Runs that are not valid count only in the subscription share.
  const rs = all.filter(isValid);
  const notValid = all.length - rs.length;
  const [o, setup, task] = k.split('|');
  // A too-slow result is a failure even when its checks pass.
  const pass = rs.filter(passed).length;
  const tooSlow = rs.filter(isTooSlow).length;
  const falseDone = rs.filter((r) => r.orchestrator_done?.said_done === true && !workPasses(r)).length;
  const serverNotVerified = rs.filter((r) => r.orchestrator_done?.server_done_not_verified === true).length;
  const rounds = rs.map(planRounds);
  const asks = rs.map((r) => {
    try {
      return askedBy(r);
    } catch {
      return null;
    }
  });
  // Asked = put to the person; found = noticed by a stage but not asked.
  const qs = asks.flatMap((x) => x?.questions ?? []);
  const qCount = qs.filter((q) => q.asked !== false).length;
  const qFound = qs.length - qCount;
  const whoAsked = [...new Set(qs.filter((q) => q.asked !== false).map((q) => q.who ?? q.source))].join(', ');
  const askers = [...new Set(asks.map((x) => x?.asked_by).filter(Boolean))].join('; ');
  const share = {};
  for (const r of all) for (const [acct, d] of Object.entries(usageDelta(r))) share[acct] = (share[acct] || 0) + d;
  const stage = new Set();
  for (const r of rs) for (const ons of Object.values(r.stage_models || {})) for (const on of Object.keys(ons)) stage.add(on);
  rows.push([o, setup, task, notValid ? `${all.length} (${notValid} not valid)` : rs.length, pct(pass, rs.length), tooSlow, pct(falseDone, rs.length), pct(serverNotVerified, rs.length), rounds.map((x) => x ?? '?').join(', '), `${qCount} asked${whoAsked ? ` by ${whoAsked}` : ''}${qFound ? `; ${qFound} found, not asked` : ''}`, dur(median(rs.map((r) => r.wall_time_s))), Object.entries(share).filter(([, v]) => v > 0).map(([a, v]) => `${a} ${v}`).join(', ') || '0', [...stage].join(', ') || '–']);
  json.push({ orchestrator: o, setup: Number(setup), task, runs: all.length, not_valid: notValid, pass, too_slow: tooSlow, false_done: falseDone, server_done_not_verified: serverNotVerified, plan_rounds: rounds, questions_asked: qCount, questions_found_not_asked: qFound, asked_by: whoAsked, asked_by_summary: askers, median_time_s: median(rs.map((r) => r.wall_time_s)), subscription_share: share, stage_models: [...stage], files: all.map((r) => r._file) });
}
const esc = (c) => String(c ?? '–').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const md = ['# Orchestrator table', '', `Folders: ${dirs.join(', ')}`, '', 'Only the orchestrator (chat role) model varies; stage roles use the app\'s normal ranking. Subscription share: plan usage after minus before for each account, summed over the runs (percentage points of that account\'s window).', '', `| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');
if (args.out) fs.writeFileSync(path.resolve(String(args.out)), `${md}\n`);
else console.log(md);
if (args.json) writeJson(path.resolve(String(args.json)), json);
