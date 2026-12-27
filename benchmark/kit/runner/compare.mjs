#!/usr/bin/env node
// Per-task comparison tables across results folders: one row per run, then one summary row per
// (tool, model). Read-only. Includes the "asked by" column (runner/asked-by.mjs).
//
//   node runner/compare.mjs --dirs <dir1,dir2,...> --tasks t1,t2 [--out <file.md>] [--json <file.json>]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, writeJson } from './lib/util.mjs';
import { askedBy } from './asked-by.mjs';
import { codingModelsFromResult, fallbackCell, formatCodingModels, roleFallbacks } from './lib/role-fallbacks.mjs';
import { engineCell, engineRecord } from './lib/engine.mjs';
import { correctButTooSlow, isTooSlow, isValid, passed, workPasses } from './lib/limits.mjs';
import { aggregateTokensByModel, formatTokensByModel, tokensByModelFromRun } from './lib/metrics.mjs';
import { DEV_RUN_LABEL, markExtraRuns, resolveChecksVersion, resolveTestVersion } from './lib/run-governance.mjs';

const args = parseArgs(process.argv.slice(2));
const dirs = String(args.dirs).split(',').map((d) => path.resolve(d.trim()));
const TASKS = String(args.tasks).split(',').map((s) => s.trim());
const MIN_ROLES = 3;

/** Same as runCost in batch.mjs (not imported: importing batch.mjs would start a batch). */
function runCost(r) {
  const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const ai = n(r.ai?.totals?.cost_usd_est);
  const person = r.person_agent ? n(r.person_agent.cost_usd) || (r.person_agent.sessions || []).reduce((a, s) => a + n(s.cost_usd), 0) : 0;
  const judges = Object.values(r.verdicts?.judges || {}).reduce((a, j) => a + n(j.usage?.cost_usd_reported ?? j.usage?.cost_usd), 0);
  return { ai, person, judges, total: ai + person + judges };
}

const runs = [];
for (const d of dirs) {
  if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d).filter((x) => /^s\d+__orch-.+__task-.+__run-\d+\.json$/.test(x))) {
    const r = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
    if (TASKS.includes(r.task?.id)) runs.push({ ...r, _file: path.join(d, f) });
  }
}

const tool = (r) => (r.setup?.id !== 0 ? 'Tamma' : ({ codex: 'Codex', antigravity: 'Antigravity' }[r.setup?.agent] ?? 'Claude Code'));
const model = (r) => String(r.orchestrator?.model ?? '?').replace(/^claude-/, '').replace(/-5-5$/, '');
const MODEL_ORDER = ['opus', 'sonnet', 'haiku', 'gpt-6.1-terra', 'gpt-6-luna', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low'];
const acc = (r) => r.kit_checks?.checks?.find((c) => c.id === 'acceptance_tests');
const totalByTask = {};
for (const r of runs) {
  const m = /(\d+)\/(\d+) pass/.exec(acc(r)?.detail ?? '');
  if (m) totalByTask[r.task.id] = Number(m[2]);
}
/** The full acceptance output the kit saved (the results file keeps only the first 12 failures). */
function evidenceCounts(r) {
  const wd = r.artifacts?.work_dir;
  // A re-scored run (runner/rescore.mjs --apply) keeps its new evidence in the newest rescore-* folder.
  const rescored = r.kit_checks_rescored && wd && fs.existsSync(wd) ? fs.readdirSync(wd).filter((x) => x.startsWith('rescore-')).sort().map((x) => path.join(wd, x, 'evidence')).reverse() : [];
  const cands = [r.kit_checks?.evidence_dir, ...rescored, wd && path.join(wd, 'evidence'), wd && path.join(wd, 'evaluate', 'evidence')].filter(Boolean).map((d) => path.join(d, 'acceptance-checks.txt'));
  const f = cands.find((x) => fs.existsSync(x));
  if (!f) return null;
  // node:test lists every failing test a second time after "✖ failing tests:": count only up to there.
  const all = fs.readFileSync(f, 'utf8').split('\n');
  const cut = all.findIndex((l) => /failing tests:/.test(l));
  const lines = cut >= 0 ? all.slice(0, cut) : all;
  const ok = lines.filter((l) => l.startsWith('✔')).length;
  const bad = lines.filter((l) => l.startsWith('✖') && !/failing tests:/.test(l)).length;
  return ok + bad ? { ok, total: ok + bad } : null;
}
function hidden(r) {
  const a = acc(r);
  if (!a) return 'not run';
  if (!a.ok) {
    const e = evidenceCounts(r);
    if (e) return `${e.ok}/${totalByTask[r.task.id] ?? e.total}`;
  }
  const m = /(\d+)\/(\d+) pass/.exec(a.detail ?? '');
  if (m) return `${m[1]}/${m[2]}`;
  const failing = new Set(String(a.detail ?? '').split(' | ').map((s) => s.trim()).filter((s) => s.startsWith('✖') && !/failing tests:/.test(s)).map((s) => s.replace(/\s*\([\d.]+ms\)$/, '')));
  const total = totalByTask[r.task.id];
  return total ? `${total - failing.size}/${total}` : `${failing.size} failing`;
}
function roles(r) {
  if (r.setup?.id === 0) return { cell: `1 (${tool(r)})`, distinct: 1, single: false };
  const by = new Map();
  for (const x of (r.ai?.by_role || []).filter((y) => (Number(y.turns) || 0) > 0)) by.set(x.role, (by.get(x.role) || 0) + Number(x.turns));
  const distinct = by.size;
  const single = distinct < MIN_ROLES;
  return { cell: `${distinct}: ${[...by].map(([k, v]) => `${k} ${v}`).join(', ')}${single ? ' **single_role_run**' : ''}`, distinct, single };
}
/** Tamma only: roles that ran on another account or model than the chosen one (from the result, else from its events). */
function fallbacks(r) {
  if (r.setup?.id === 0) return null;
  const hasUndefined = (rf) => (rf?.fallbacks || []).some((x) => /\/undefined$/.test(String(x?.ran_on ?? '')));
  if (r.role_fallbacks && !hasUndefined(r.role_fallbacks)) return r.role_fallbacks;
  const f = r.artifacts?.events;
  if (!f || !fs.existsSync(f)) return r.role_fallbacks ?? null;
  return roleFallbacks(JSON.parse(fs.readFileSync(f, 'utf8')), { account: r.orchestrator?.account, model: r.orchestrator?.model });
}
/** Tamma only: the engine each Tamma AI run used (from the result, else from its events). */
function engine(r) {
  if (!r.setup || r.setup.id === 0) return null;
  if (r.engine_by_run) return r.engine_by_run;
  const f = r.artifacts?.events;
  if (!f || !fs.existsSync(f)) return null;
  return engineRecord(JSON.parse(fs.readFileSync(f, 'utf8')), r.setup);
}
const engineCol = (r) => (!r.setup || r.setup.id === 0 ? 'n/a' : engineCell(engine(r), r.setup));
const dur = (s) => (typeof s === 'number' ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s` : '–');
const money = (v) => `$${v.toFixed(2)}`;
/** Antigravity reports no cost: show the share of the Gemini weekly limit the run used. */
const quotaUsed = (r) => {
  const a = r.antigravity;
  const b = a?.quota_before?.gemini_weekly_left_pct;
  const e = a?.quota_after?.gemini_weekly_left_pct;
  return typeof b === 'number' && typeof e === 'number' ? ` + Gemini weekly ${b - e}%` : '';
};
const interruptions = (r) => {
  const np = r.needed_person;
  if (!np) return '–';
  const kinds = Object.entries(np.by_kind || {}).map(([k, v]) => `${k} ${v}`).join(', ');
  return `${np.total}${kinds ? ` (${kinds})` : ''}`;
};
const saidDone = (r) => r.orchestrator_done?.said_done === true;
const serverDoneNotVerified = (r) => r.orchestrator_done?.server_done_not_verified === true;
const cause = (r) => {
  if (!isValid(r)) return `not valid: ${String(r.end_reason ?? r.setup_problems?.[0] ?? 'setup problem').slice(0, 200)}`;
  if (r.kit_checks?.pass) return '';
  const f = (r.failures || [])[0];
  const failing = (r.kit_checks?.checks || []).filter((c) => !c.ok);
  const firstTest = failing.find((c) => c.id === 'acceptance_tests')?.detail?.split(' | ').find((s) => s.startsWith('✖'))?.replace(/^✖\s*/, '').replace(/\s*\([\d.]+ms\)$/, '');
  if (firstTest) return `hidden check failed: ${firstTest.slice(0, 160)}${failing.length > 1 ? ` (+ ${failing.filter((c) => c.id !== 'acceptance_tests').map((c) => c.id).join(', ')})` : ''}`;
  if (failing.length) return `kit checks failed: ${failing.map((c) => c.id).join(', ')}`;
  return f ? `${f.stage}: ${String(f.reason).slice(0, 160)}` : String(r.outcome);
};

const head = ['Kind', 'Tool', 'Model', 'Coding model', 'Test version', 'Checks version', 'Run', 'Outcome', 'Kit pass', 'Hidden checks', 'Asked by', 'Open questions hit', 'Roles', 'Role fallbacks', 'Engine', 'Time', 'Tokens per model (new / cache-w / cache-r / out)', 'Interruptions', 'Said done but failed', 'Server done, not verified', 'Video', 'Failure cause', 'Cost (extra: AI / person / judges)'];
const esc = (c) => String(c ?? '–').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const table = (rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');

const out = ['# Per-task comparison', '', `Folders: ${dirs.join(', ')}`, '', 'Asked by: where each clarifying question came from (workflow stage / Orchestrator / agent on its own; see runner/asked-by.mjs). "Open questions hit" is a keyword check against the task\'s open questions. **pass_by_llm_initiative** = passed, and the questions that hit the open questions came only from a model asking on its own.', ''];
const json = [];
for (const t of TASKS) {
  const rs = markExtraRuns(runs.filter((r) => r.task.id === t)).sort((a, b) => resolveTestVersion(a).localeCompare(resolveTestVersion(b), 'en', { numeric: true }) || MODEL_ORDER.indexOf(model(a)) - MODEL_ORDER.indexOf(model(b)) || tool(a).localeCompare(tool(b)) || a.run_index - b.run_index);
  out.push(`## ${t}`, '');
  const rows = [];
  const groups = new Map();
  for (const r of rs) {
    const ab = askedBy(r);
    const c = runCost(r);
    const ro = roles(r);
    const cm = formatCodingModels(codingModelsFromResult(r));
    const falseDone = isValid(r) && saidDone(r) && !workPasses(r);
    const tokensByModel = tokensByModelFromRun(r);
    const tv = resolveTestVersion(r);
    const cv = resolveChecksVersion(r);
    const kind = r.run_kind === 'development' || (r.setup?.id !== 0 && r.run_kind !== 'official') ? DEV_RUN_LABEL : r.is_extra ? 'official (extra)' : 'official';
    rows.push([kind, tool(r), model(r), cm, tv, cv, r.run_index, r.outcome, !isValid(r) ? 'not valid' : correctButTooSlow(r) ? 'pass, but TOO SLOW: FAILED' : r.kit_checks?.pass ? 'pass' : isTooSlow(r) ? 'FAIL, and too slow' : 'FAIL', hidden(r), `${ab.asked_by}${ab.pass_by_llm_initiative ? ' **pass_by_llm_initiative**' : ''}`, ab.open_questions_hit, ro.cell, r.setup?.id === 0 ? 'n/a' : fallbackCell(fallbacks(r)), engineCol(r), dur(r.wall_time_s), formatTokensByModel(tokensByModel), interruptions(r), falseDone ? 'YES' : 'no', serverDoneNotVerified(r) ? 'YES' : 'no', r.video?.path ?? r.video?.file ?? (typeof r.video === 'string' ? r.video : '–'), cause(r), `${money(c.total)} (${r.antigravity ? 'AI unknown' : money(c.ai)} / ${money(c.person)} / ${money(c.judges)})${quotaUsed(r)}`]);
    json.push({ task: t, test_version: tv, checks_version: cv, run_kind: kind, is_extra: Boolean(r.is_extra), tool: tool(r), model: model(r), coding_model: cm, run: r.run_index, file: r._file, outcome: r.outcome, kit_pass: Boolean(r.kit_checks?.pass), too_slow: isTooSlow(r), passed: passed(r), on_time_limit_minutes: r.on_time_limit_minutes ?? null, ceiling_minutes: r.ceiling_minutes ?? null, hidden: hidden(r), asked_by: ab.asked_by, open_questions: ab.open_questions, pass_by_llm_initiative: ab.pass_by_llm_initiative, questions: ab.questions, steps: ab.steps, roles: ro, role_fallbacks: fallbacks(r), engine: engine(r), engine_mismatch: Boolean(engine(r)?.engine_mismatch), wall_time_s: r.wall_time_s, tokens_by_model: tokensByModel, cost: c, interruptions: r.needed_person ?? null, said_done_but_failed: falseDone, server_done_not_verified: serverDoneNotVerified(r), cause: cause(r) });
    // Never mix different test versions or checks versions in one summary row.
    const k = `${kind}|${tool(r)}|${model(r)}|${tv}|${cv}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ r, c, falseDone, ab });
  }
  out.push(table(rows), '', '**Summary**', '');
  const sh = ['Kind', 'Tool', 'Model', 'Test version', 'Checks version', 'Runs', 'Passed', 'Too slow', 'Said done but failed', 'pass_by_llm_initiative', 'Median time', 'Tokens per model / run (new / cache-w / cache-r / out)', 'Interruptions (total)', 'Total cost (extra)'];
  const srows = [...groups].map(([k, g]) => {
    const [kd, tl, m, tv, cv] = k.split('|');
    const ok = g.filter((x) => isValid(x.r));
    const times = ok.map((x) => x.r.wall_time_s).filter((x) => typeof x === 'number').sort((a, b) => a - b);
    const tokRows = aggregateTokensByModel(ok.length ? ok.map((x) => x.r) : g.map((x) => x.r), (ok.length || g.length) || 1);
    return [kd, tl, m, tv, cv, ok.length < g.length ? `${g.length} (${g.length - ok.length} not valid, only in the cost)` : g.length, `${ok.filter((x) => passed(x.r)).length}/${ok.length}`, ok.filter((x) => isTooSlow(x.r)).length, g.filter((x) => x.falseDone).length, ok.filter((x) => x.ab.pass_by_llm_initiative).length, dur(times[Math.floor(times.length / 2)]), formatTokensByModel(tokRows), ok.reduce((a, x) => a + (x.r.needed_person?.total ?? 0), 0), money(g.reduce((a, x) => a + x.c.total, 0))];
  });
  out.push([`| ${sh.join(' | ')} |`, `| ${sh.map(() => '---').join(' | ')} |`, ...srows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n'), '');
}
const md = out.join('\n');
if (args.out) fs.writeFileSync(path.resolve(String(args.out)), md);
if (args.json) writeJson(path.resolve(String(args.json)), { at: new Date().toISOString(), dirs, rows: json });
console.log(md);
