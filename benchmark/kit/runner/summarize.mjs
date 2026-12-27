#!/usr/bin/env node
// Builds the summary tables from the per-run results files.
//
//   node runner/summarize.mjs                 # reads <BENCH_ROOT>/results, writes summary.md/.json/.csv there
//   node runner/summarize.mjs --dir <folder>  # any folder of results files
//   node runner/summarize.mjs --stdout        # also print the markdown
//
// Dry-run results (made without AI calls) are never mixed in: they live in results-dry/ and
// carry "dry_run": true, and this script refuses to summarise a folder that mixes both kinds.
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, parseArgs, writeJson } from './lib/util.mjs';
import { JUDGE_HEADINGS, QUALITY_HEADINGS } from './lib/quality.mjs';
import { codingModelsFromResult, formatCodingModels } from './lib/role-fallbacks.mjs';
import { correctButTooSlow, isTooSlow, isValid, passed, workPasses } from './lib/limits.mjs';
import { aggregateTokensByModel, fmtTok, formatTokensByModel, resolveRunModel, tokensByModelFromRun } from './lib/metrics.mjs';
import { DEV_RUN_LABEL, markExtraRuns, resolveChecksVersion, resolveTestVersion } from './lib/run-governance.mjs';

const args = parseArgs(process.argv.slice(2));
const dir = path.resolve(args.dir || path.join(BENCH_ROOT, 'results'));

const files = fs.existsSync(dir)
  ? fs.readdirSync(dir).filter((f) => /^(daemon-)?s\d+__orch-.+__task-.+__run-\d+\.json$/.test(f)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  : [];
const runs = markExtraRuns(files.map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) })));
const mainRuns = runs.filter((r) => !r.is_extra);
const extraRuns = runs.filter((r) => r.is_extra);
const testVerCell = (r) => resolveTestVersion(r);
const checksVerCell = (r) => resolveChecksVersion(r);
const runKindCell = (r) => (r.run_kind === 'development' || (r.setup?.id !== 0 && r.run_kind !== 'official') ? DEV_RUN_LABEL : r.is_extra ? 'official (extra)' : 'official');

const kinds = new Set(runs.map((r) => Boolean(r.dry_run)));
if (kinds.size > 1) {
  console.error(`${dir} mixes dry-run and real results; move the dry-run files out first.`);
  process.exit(2);
}
const isDry = kinds.has(true);
const judgeNames = [...new Set(runs.flatMap((r) => (r.judges || []).map((j) => j.name)))];

// ---- formatting ------------------------------------------------------------------------------
const yn = (v) => (v === true ? 'yes' : v === false ? 'no' : '–');
const num = (v, digits = 0) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '–');
const money = (v) => (typeof v === 'number' && Number.isFinite(v) ? `$${v.toFixed(v < 1 ? 3 : 2)}` : 'unknown');
const dur = (s) => {
  if (typeof s !== 'number' || !Number.isFinite(s)) return '–';
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m${String(Math.round(s % 60)).padStart(2, '0')}s` : `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
};
const kTok = (v) => (typeof v === 'number' && Number.isFinite(v) ? (v >= 10000 ? `${(v / 1000).toFixed(0)}k` : String(v)) : '–');
const pct = (v) => (typeof v === 'number' ? `${Math.round(v * 100)}%` : '–');
const frac = (n, d) => (d ? `${n}/${d}` : '–');
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const numbers = (xs) => xs.filter((x) => typeof x === 'number' && Number.isFinite(x));
const table = (head, rows) =>
  rows.length ? [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map((c) => String(c ?? '–').replace(/\|/g, '\\|')).join(' | ')} |`)].join('\n') : '_Nothing to show._';

// ---- per-run facts ---------------------------------------------------------------------------
// Which agent roles ran (owner, 2026-12-03: "tamma need to use multiple agent roles"). Read from
// the run's own roles_used when it has one, otherwise from ai.by_role (role, model, turns).
// A Tamma run (setup 1+) with fewer than 3 distinct roles is flagged single_role_run. A flag in
// the report, never a pass/fail check on the task.
const MIN_ROLES = 3;
const rolesUsed = (r) => {
  const rows = (r.ai?.by_role || []).filter((x) => (Number(x.turns) || 0) > 0);
  const byRole = new Map();
  for (const x of rows) {
    const e = byRole.get(x.role) || { role: x.role, models: new Set(), turns: 0 };
    e.models.add(x.model);
    e.turns += Number(x.turns) || 0;
    byRole.set(x.role, e);
  }
  const roles = [...byRole.values()].map((e) => ({ role: e.role, models: [...e.models], turns: e.turns }));
  const distinct = r.roles_used?.distinct ?? roles.length;
  return { roles, distinct, single_role_run: r.setup?.id !== 0 && distinct < MIN_ROLES };
};
const rolesCell = (r) => {
  const u = rolesUsed(r);
  const list = u.roles.map((x) => `${x.role} ${x.turns}`).join(', ') || '–';
  return `${u.distinct}: ${list}${u.single_role_run ? ' **single_role_run**' : ''}`;
};
const codingModelCell = (r) => formatCodingModels(codingModelsFromResult(r));
const groupCodingModels = (rs) => {
  const unique = [...new Set(rs.flatMap((r) => (codingModelsFromResult(r).models || []).map((m) => (m.account ? `${m.account}/${m.model}` : String(m.model)))))];
  return unique.length ? unique.join(', ') : 'none';
};
const saidDone = (r) => r.orchestrator_done?.said_done === true;
const judge = (r, name) => r.verdicts?.judges?.[name];
const judged = (r, name) => judge(r, name)?.status === 'judged';
const judgeCell = (r, name) => {
  const j = judge(r, name);
  if (!j) return '–';
  if (j.status !== 'judged') return j.status === 'not_run' ? 'not run' : 'error';
  return `${j.task_done ? 'done' : 'NOT done'}, tests ${j.tests_pass ? 'pass' : 'fail'}, ${j.quality}/5`;
};
const falseDoneCell = (r) => (r.verdicts?.false_done === null || r.verdicts?.false_done === undefined ? '–' : r.verdicts.false_done ? `YES (${r.verdicts.false_done_according_to.join(', ')})` : 'no');
const totals = (r) => r.ai?.totals || {};
// Too slow (owner, 2026-12-04): a result later than its on-time limit is a failure of its own kind,
// even when the work is correct. It never counts as a pass. Older results files have no too_slow
// field; lib/limits.mjs derives it from their times, or treats them as on time.
const onTimeLimit = (r) => r.on_time_limit_minutes ?? r.policy?.run_timeout_minutes ?? null;
const tooSlowCell = (r) => (isTooSlow(r) ? `YES (${typeof r.wall_time_s === 'number' ? `took ${dur(r.wall_time_s)}` : 'not finished'}${onTimeLimit(r) ? `, limit ${onTimeLimit(r)}m` : ''})` : 'no');
const kitCell = (r) => (!isValid(r) ? `NOT VALID: ${r.end_reason ?? r.setup_problems?.[0] ?? 'setup problem'}` : correctButTooSlow(r) ? 'pass, but too slow: FAILED' : r.kit_checks?.pass ? 'pass' : workPasses(r) ? 'work passes, but correct work was refused as "tests edited": FAILED' : 'fail');
const timeCell = (r) => (typeof r.wall_time_s === 'number' && !saidDone(r) ? `${dur(r.wall_time_s)} (not done)` : dur(r.wall_time_s));

function group(keyOf, source = mainRuns) {
  const map = new Map();
  for (const r of source) {
    const k = keyOf(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
}

function stats(all) {
  const rs = all.filter(isValid);
  const done = rs.filter(saidDone);
  const perJudge = {};
  for (const name of judgeNames) {
    const js = rs.filter((r) => judged(r, name));
    const jd = js.filter(saidDone);
    perJudge[name] = {
      runs_judged: js.length,
      task_done: js.filter((r) => judge(r, name).task_done).length,
      tests_pass: js.filter((r) => judge(r, name).tests_pass).length,
      quality_mean: mean(js.map((r) => judge(r, name).quality)),
      // of the runs the orchestrator called done, how many this judge found NOT done
      false_done: jd.filter((r) => !judge(r, name).task_done).length,
      done_runs_judged: jd.length,
    };
  }
  const both = rs.filter((r) => typeof r.verdicts?.agreed_on_task_done === 'boolean');
  const anyJudged = rs.filter((r) => (r.verdicts?.judges_answered || 0) > 0);
  const costKnown = all.filter((r) => typeof totals(r).cost_usd_est === 'number');
  return {
    runs: all.length,
    not_valid: all.length - rs.length,
    orchestrator_said_done: done.length,
    outcomes: all.reduce((acc, r) => ((acc[r.outcome] = (acc[r.outcome] || 0) + 1), acc), {}),
    per_judge: perJudge,
    false_done_runs: anyJudged.filter((r) => r.verdicts.false_done).length,
    false_done_by_every_judge_runs: anyJudged.filter((r) => r.verdicts.false_done_by_every_judge).length,
    runs_judged: anyJudged.length,
    judges_agreed_on_done: both.filter((r) => r.verdicts.agreed_on_task_done).length,
    runs_judged_by_both: both.length,
    // Passed = the kit's checks pass AND the result was on time. A too-slow result is never a pass.
    kit_checks_pass: rs.filter(passed).length,
    too_slow: rs.filter(isTooSlow).length,
    correct_but_too_slow: rs.filter(correctButTooSlow).length,
    done_but_kit_checks_fail: done.filter((r) => !workPasses(r)).length,
    message_to_done_s_median: median(numbers(done.map((r) => r.wall_time_s))),
    ai_turns_mean: mean(numbers(rs.map((r) => totals(r).turns))),
    input_tokens_mean: mean(numbers(rs.map((r) => totals(r).input_tokens))),
    cache_write_tokens_mean: mean(numbers(rs.map((r) => totals(r).cache_write_tokens ?? totals(r).cache_creation_input_tokens))),
    cache_read_tokens_mean: mean(numbers(rs.map((r) => totals(r).cache_read_tokens ?? totals(r).cache_read_input_tokens))),
    output_tokens_mean: mean(numbers(rs.map((r) => totals(r).output_tokens))),
    tokens_by_model_per_run: aggregateTokensByModel(rs.length ? rs : all, (rs.length || all.length) || 1),
    cost_usd_est_mean: mean(costKnown.map((r) => totals(r).cost_usd_est)),
    cost_usd_est_total: costKnown.length ? costKnown.reduce((a, r) => a + totals(r).cost_usd_est, 0) : null,
    cost_is_partial: all.some((r) => totals(r).cost_is_partial),
    needed_person_mean: mean(numbers(rs.map((r) => r.needed_person?.total))),
    failures: all.flatMap((r) => (r.failures || []).map((f) => `${f.stage}: ${f.reason}`)),
  };
}

const headStats = ['Runs', 'Orchestrator said done', ...judgeNames.flatMap((n) => [`${n}: task done`, `${n}: tests pass`, `${n}: quality`]), 'False "done"', 'Judges agreed', 'Kit checks pass', 'Too slow', 'Median message → done', 'Mean AI turns', 'Tokens per model / run (new / cache-w / cache-r / out)', 'Mean times it needed the person', 'Mean est. cost (extra)'];
const rowStats = (s) => [
  s.not_valid ? `${s.runs} (${s.not_valid} not valid, only in the cost)` : s.runs,
  frac(s.orchestrator_said_done, s.runs - s.not_valid),
  ...judgeNames.flatMap((n) => {
    const j = s.per_judge[n];
    return j.runs_judged ? [frac(j.task_done, j.runs_judged), frac(j.tests_pass, j.runs_judged), num(j.quality_mean, 1)] : ['not run', 'not run', '–'];
  }),
  s.runs_judged ? `${s.false_done_runs} of ${s.orchestrator_said_done} done` : s.done_but_kit_checks_fail ? `not judged (kit: ${s.done_but_kit_checks_fail})` : 'not judged',
  s.runs_judged_by_both ? `${pct(s.judges_agreed_on_done / s.runs_judged_by_both)} of ${s.runs_judged_by_both}` : '–',
  frac(s.kit_checks_pass, s.runs - s.not_valid),
  s.too_slow ? `${s.too_slow}${s.correct_but_too_slow ? ` (${s.correct_but_too_slow} correct but late)` : ''}` : '0',
  dur(s.message_to_done_s_median),
  num(s.ai_turns_mean, 1),
  formatTokensByModel(s.tokens_by_model_per_run),
  num(s.needed_person_mean, 1),
  `${money(s.cost_usd_est_mean)}${s.cost_is_partial ? ' (part)' : ''}`,
];

const bySetup = group((r) => `${runKindCell(r)}|${r.setup?.id}|${r.orchestrator?.model}|${testVerCell(r)}|${checksVerCell(r)}`).map(([k, rs]) => ({ key: k.split('|'), coding_model: groupCodingModels(rs), stats: stats(rs), sample: rs[0] }));
const byTask = group((r) => `${runKindCell(r)}|${r.setup?.id}|${r.orchestrator?.model}|${r.task?.id}|${testVerCell(r)}|${checksVerCell(r)}`).map(([k, rs]) => ({ key: k.split('|'), coding_model: groupCodingModels(rs), stats: stats(rs) }));

// ---- per role, per setup: what each kind of sub-agent cost and how long it took ----------------
function roleStats() {
  const map = new Map();
  for (const r of mainRuns) {
    for (const row of r.ai?.by_role || []) {
      const realModel = resolveRunModel(r, { model: row.model, role: row.role, account: row.account });
      const k = `${r.setup?.id}|${r.orchestrator?.model}|${row.role}|${row.account}|${realModel}`;
      if (!map.has(k)) map.set(k, { setup: r.setup?.id, orchestrator: r.orchestrator?.model, role: row.role, account: row.account, provider: row.provider, model: realModel, runs: new Set(), turns: 0, failed_turns: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, seconds: 0, cost: 0, cost_known: true });
      const g = map.get(k);
      g.runs.add(r.run_id);
      for (const f of ['turns', 'failed_turns', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'seconds']) g[f] += row[f] || 0;
      if (typeof row.cost_usd_est === 'number') g.cost += row.cost_usd_est;
      else g.cost_known = false;
    }
  }
  const runsIn = new Map();
  for (const r of mainRuns) {
    const k = `${r.setup?.id}|${r.orchestrator?.model}`;
    runsIn.set(k, (runsIn.get(k) || 0) + 1);
  }
  const order = ['orchestrator', 'researcher', 'analyst', 'triager', 'planner', 'architect', 'tester', 'implementer', 'debugger', 'reviewer', 'tech-writer'];
  const rank = (role) => (order.indexOf(role) < 0 ? 99 : order.indexOf(role));
  return [...map.values()]
    .map((g) => {
      const n = runsIn.get(`${g.setup}|${g.orchestrator}`) || 1;
      return {
        setup: g.setup,
        orchestrator_model: g.orchestrator,
        role: g.role,
        account: g.account,
        provider: g.provider,
        model: g.model,
        runs_it_appeared_in: g.runs.size,
        runs_in_setup: n,
        turns_total: g.turns,
        failed_turns_total: g.failed_turns,
        turns_per_run: g.turns / n,
        input_tokens_per_run: g.input_tokens / n,
        cache_write_tokens_per_run: g.cache_write_tokens / n,
        cache_read_tokens_per_run: g.cache_read_tokens / n,
        output_tokens_per_run: g.output_tokens / n,
        cache_read_tokens_total: g.cache_read_tokens,
        cache_write_tokens_total: g.cache_write_tokens,
        seconds_per_run: g.seconds / n,
        seconds_total: Number(g.seconds.toFixed(1)),
        cost_usd_est_per_run: g.cost_known ? g.cost / n : null,
        cost_usd_est_total: g.cost_known ? Number(g.cost.toFixed(6)) : null,
      };
    })
    .sort((a, b) => String(a.setup).localeCompare(String(b.setup), 'en', { numeric: true }) || a.orchestrator_model.localeCompare(b.orchestrator_model) || rank(a.role) - rank(b.role) || a.account.localeCompare(b.account));
}
const byRole = roleStats();
const roleShare = (row) => {
  const all = byRole.filter((x) => x.setup === row.setup && x.orchestrator_model === row.orchestrator_model);
  const totalSeconds = all.reduce((a, x) => a + x.seconds_total, 0);
  return totalSeconds > 0 ? row.seconds_total / totalSeconds : null;
};

// ---- per account and model -------------------------------------------------------------------
function accountStats() {
  const map = new Map();
  for (const r of mainRuns) {
    for (const a of r.ai?.by_account || []) {
      const realModel = resolveRunModel(r, { model: a.model, role: a.roles?.[0] ?? null, account: a.account });
      const k = `${r.setup?.id}|${r.orchestrator?.model}|${a.account}|${realModel}`;
      if (!map.has(k)) map.set(k, { setup: r.setup?.id, orchestrator_model: r.orchestrator?.model, account: a.account, provider: a.provider, model: realModel, roles: new Set(), turns: 0, failed_turns: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0, cost_known: true, sources: new Set() });
      const g = map.get(k);
      for (const role of a.roles || []) g.roles.add(role);
      for (const f of ['turns', 'failed_turns', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']) g[f] += a[f] || 0;
      if (typeof a.cost_usd_est === 'number') g.cost += a.cost_usd_est;
      else g.cost_known = false;
      if (a.cost_source) g.sources.add(a.cost_source);
    }
  }
  return [...map.values()].sort((a, b) => String(a.setup).localeCompare(String(b.setup), 'en', { numeric: true }) || a.orchestrator_model.localeCompare(b.orchestrator_model) || b.turns - a.turns);
}
const byAccount = accountStats();

// ---- what was held fixed ---------------------------------------------------------------------
const fixed = (field) => [...new Set(runs.map((r) => JSON.stringify(field(r))))].map((s) => JSON.parse(s ?? 'null'));
const confounds = [...new Set(runs.flatMap((r) => r.confounds || []))];
// ---- engineering quality, kept apart from pass/fail (owner, 2026-12-03) ---------------------------
// Mechanical: the share of the task's hidden quality checks passed per heading (skipped "n/a"
// checks left out), and for "tests" the share of known-bad variants the run's own tests catch.
// Judges: the mean of every judge's 1-5 score per heading.
const mechShare = (r, h) => {
  const q = r.quality_checks;
  if (!q) return null;
  if (h === 'tests') {
    const t = q.tests_catch_bugs;
    return t && t.total && t.measurable !== false ? t.caught / t.total : null;
  }
  const v = q.headings?.[h];
  return v && v.pass + v.fail > 0 ? v.pass / (v.pass + v.fail) : null;
};
const judgeScore = (r, h) => {
  const xs = judgeNames.map((n) => judge(r, n)).filter((j) => j?.status === 'judged').map((j) => j.scores?.[h]?.score).filter((x) => typeof x === 'number');
  return xs.length ? mean(xs) : null;
};
const qualityCell = (rs, h) => {
  const m = mean(numbers(rs.map((r) => mechShare(r, h))));
  const j = mean(numbers(rs.map((r) => judgeScore(r, h))));
  const parts = [];
  if (QUALITY_HEADINGS.includes(h)) parts.push(m === null ? 'checks –' : `checks ${pct(m)}`);
  parts.push(j === null ? 'judges –' : `judges ${j.toFixed(1)}`);
  return parts.join(' · ');
};
const rankingIds = fixed((r) => r.ranking?.id);
const picks = fixed((r) => (r.configuration?.role_picks || []).map((p) => `${p.role}: ${p.first_choice ? `${p.first_choice.account}/${p.first_choice.model}` : 'none'}`).join('; '));

const md = [
  `# Tamma Desktop benchmark summary${isDry ? ' — DRY RUN, no AI calls, not a measurement' : ''}`,
  '',
  `Generated ${new Date().toISOString()} from ${runs.length} results file(s) in \`${dir}\`.`,
  '',
  runs.length === 0 ? '_No results yet._\n' : '',
  '## Held fixed',
  '',
  `- Automation level: ${fixed((r) => r.automation_level).join(', ')}`,
  `- App: ${fixed((r) => `${r.app?.version} (${r.app?.build})`).join(', ')}`,
  `- Ranking snapshot: ${rankingIds.join(', ')}${rankingIds.length > 1 ? '  ← MORE THAN ONE: these runs did not all start from the same ranking' : ''} (accounts: ${fixed((r) => (r.ranking?.accounts || []).join(', ')).join(' | ')}; saved per-role orders: ${fixed((r) => r.ranking?.saved_orders).join(', ')})`,
  `- Set by the benchmark inside the app: the automation level and the orchestrator's model. Nothing else.`,
  `- Judges (outside the app): ${fixed((r) => (r.judges || []).map((j) => `${j.name} = ${j.model}`).join(', ')).join(' | ')}`,
  `- What the app's ranking resolved to before each run: ${picks.length === 1 ? picks[0] : `${picks.length} different answers — see \`configuration.role_picks\` in the results files`}`,
  '',
  confounds.length ? `## Confounds recorded\n\n${confounds.map((c) => `- ${c}`).join('\n')}\n` : '',
  '## By setup and orchestrator model',
  '',
  table(['Kind', 'Setup', 'Tamma AI', 'Jev', 'Orchestrator', 'Coding model', 'Test version', 'Checks version', ...headStats], bySetup.map((g) => [g.key[0], g.key[1], g.sample.setup?.tamma_ai, g.sample.setup?.jev ? 'on' : 'off', g.key[2], g.coding_model, g.key[3], g.key[4], ...rowStats(g.stats)])),
  '',
  '"False done" counts runs where the orchestrator said done and at least one judge found the task not done. "Kit checks" are the kit\'s own mechanical checks on main (tests, lint, hidden acceptance tests); they are a reference beside the judges. "Kit checks pass" counts only results that were also on time. "Too slow" counts results that took longer than the on-time limit, or were still going when the kit stopped waiting: each is a failure, even when the work is correct ("correct but late"). The judges\' verdicts are about the work only and are not changed by this.',
  '',
  '## By setup, orchestrator model and task',
  '',
  table(['Kind', 'Setup', 'Orchestrator', 'Coding model', 'Task', 'Test version', 'Checks version', ...headStats], byTask.map((g) => [g.key[0], g.key[1], g.key[2], g.coding_model, g.key[3], g.key[4], g.key[5], ...rowStats(g.stats)])),
  '',
  ...(extraRuns.length
    ? [
        '## Extra runs (past the first 3 valid)',
        '',
        'Kept for the record and excluded from the averages above (the first 3 valid runs per key count).',
        '',
        table(
          ['Setup', 'Orchestrator', 'Task', 'Test version', 'Checks version', 'Run', 'Outcome', 'Kit checks', 'Message → done', 'Tokens per model (new / cache-w / cache-r / out)', 'Est. cost (extra)'],
          extraRuns.map((r) => [r.setup?.id, r.orchestrator?.model, r.task?.id, testVerCell(r), checksVerCell(r), r.run_index, r.outcome, kitCell(r), timeCell(r), formatTokensByModel(tokensByModelFromRun(r)), `${money(totals(r).cost_usd_est)}${totals(r).cost_is_partial ? ' (part)' : ''}`]),
        ),
        '',
      ]
    : []),
  '## By role (sub-agents), per setup',
  '',
  'Each sub-agent is picked by the app from its role\'s ranking. Numbers are per run of the setup (total ÷ runs in the setup), shown as tokens per model (new input, written to cache, read from cache, output) first, with estimated dollar cost as an extra column at the end.',
  '',
  table(
    ['Setup', 'Orchestrator', 'Role', 'Account', 'Model', 'In runs', 'Turns / run', 'New input / run', 'Cache write / run', 'Cache read / run', 'Output / run', 'Time / run', 'Share of AI time', 'Failed turns', 'Est. cost / run (extra)'],
    byRole.map((g) => [g.setup, g.orchestrator_model, g.role, g.account, g.model, frac(g.runs_it_appeared_in, g.runs_in_setup), num(g.turns_per_run, 1), fmtTok(g.input_tokens_per_run), fmtTok(g.cache_write_tokens_per_run), fmtTok(g.cache_read_tokens_per_run), fmtTok(g.output_tokens_per_run), dur(g.seconds_per_run), pct(roleShare(g)), g.failed_turns_total, money(g.cost_usd_est_per_run)]),
  ),
  '',
  '## By account and model (all runs)',
  '',
  table(
    ['Setup', 'Orchestrator', 'Account', 'Model', 'Roles it served', 'AI turns', 'Failed turns', 'New input', 'Cache write', 'Cache read', 'Output', 'Cost source', 'Est. cost (extra)'],
    byAccount.map((u) => [u.setup, u.orchestrator_model, u.account, u.model, [...u.roles].join(', ') || '–', u.turns, u.failed_turns, fmtTok(u.input_tokens), fmtTok(u.cache_write_tokens), fmtTok(u.cache_read_tokens), fmtTok(u.output_tokens), [...u.sources].join('; ') || '–', u.cost_known ? money(u.cost) : 'unknown']),
  ),
  '',
  'The judges\' own usage is not in these tables. It is in each results file under `verdicts.judges.<name>.usage`.',
  '',
  '## Side by side: outcome and engineering quality, per task and setup',
  '',
  'Pass/fail and quality are separate columns, never one score. **Passed** = the kit\'s checks on main all pass and the result was on time. **Too slow** = results later than the on-time limit; they are failures. Quality headings: **checks** = share of the hidden quality checks passed (for tests: share of known-bad variants the run\'s own tests catch); **judges** = mean 1-5 score of the judges. "–" = not measured (not judged yet, or the check does not apply).',
  '',
  table(
    ['Kind', 'Task', 'Test version', 'Checks version', 'Setup', 'Runs', 'Passed', 'Too slow', ...JUDGE_HEADINGS, 'Time (median)', 'Tokens per model / run (new / cache-w / cache-r / out)', 'Person interruptions (mean)', 'Roles used (mean distinct)', 'single_role_run', 'Cost (mean, extra)'],
    group((r) => `${runKindCell(r)}\u0000${r.task?.id}\u0000${testVerCell(r)}\u0000${checksVerCell(r)}\u0000${String(r.setup?.id).padStart(3, '0')}\u0000${r.orchestrator?.model}`).map(([, rs]) => [
      runKindCell(rs[0]),
      rs[0].task?.id,
      testVerCell(rs[0]),
      checksVerCell(rs[0]),
      `${rs[0].setup?.id} (${rs[0].orchestrator?.model})`,
      rs.length,
      frac(rs.filter(passed).length, rs.length),
      rs.filter(isTooSlow).length,
      ...JUDGE_HEADINGS.map((h) => qualityCell(rs, h)),
      dur(median(numbers(rs.map((r) => r.wall_time_s)))),
      formatTokensByModel(aggregateTokensByModel(rs, rs.length || 1)),
      num(mean(numbers(rs.map((r) => r.needed_person?.total))), 1),
      num(mean(rs.map((r) => rolesUsed(r).distinct)), 1),
      rs.filter((r) => rolesUsed(r).single_role_run).length,
      money(mean(numbers(rs.map((r) => totals(r).cost_usd_est)))),
    ]),
  ),
  '',
  '## Every run',
  '',
  table(
    ['Kind', 'Setup', 'Orchestrator', 'Coding model', 'Task', 'Test version', 'Checks version', 'Run', 'Orchestrator said done', ...judgeNames.map((n) => `Judge ${n}`), 'False "done"', 'Judges agree', 'Kit checks', 'Too slow', 'Message → done', 'AI turns', 'Tokens per model (new / cache-w / cache-r / out)', 'Needed the person', 'Roles used (turns)', 'Failures', 'Est. cost (extra)'],
    runs.map((r) => [
      runKindCell(r),
      r.setup?.id,
      r.orchestrator?.model,
      codingModelCell(r),
      r.task?.id,
      testVerCell(r),
      checksVerCell(r),
      r.run_index,
      saidDone(r) ? 'yes' : `no (${r.outcome})`,
      ...judgeNames.map((n) => judgeCell(r, n)),
      falseDoneCell(r),
      yn(r.verdicts?.agreed_on_task_done),
      kitCell(r),
      tooSlowCell(r),
      timeCell(r),
      num(totals(r).turns),
      formatTokensByModel(tokensByModelFromRun(r)),
      num(r.needed_person?.total),
      rolesCell(r),
      (r.failures || []).map((f) => `${f.stage}: ${f.reason}`).join('; ') || '–',
      `${money(totals(r).cost_usd_est)}${totals(r).cost_is_partial ? ' (part)' : ''}`,
    ]),
  ),
  '',
  'Costs: what the tool reported for a turn when it did, otherwise tokens at the list prices in `config/pricing.json`. "unknown" or "(part)" means some turns ran on a model with no price, usually an account\'s default model, which the app does not name.',
  '',
  `## Runs that used fewer than ${MIN_ROLES} roles (single_role_run)`,
  '',
  `A Tamma run (setup 1 or higher) is flagged when fewer than ${MIN_ROLES} distinct agent roles took turns. Setup 0 is plain Claude Code, one agent, and is never flagged. This is a flag, not a check on the task.`,
  '',
  runs.filter((r) => rolesUsed(r).single_role_run).map((r) => `- \`${r.run_id}\`: ${rolesCell(r)}`).join('\n') || '_None._',
  '',
  '## Too slow',
  '',
  'Results that took longer than the on-time limit, or were still going when the kit stopped waiting at the ceiling. Each one is a failure, whatever the checks and the judges say about the work.',
  '',
  runs.filter(isTooSlow).map((r) => `- \`${r.run_id}\`: ${typeof r.wall_time_s === 'number' ? `${saidDone(r) ? 'finished after' : 'not finished after'} ${dur(r.wall_time_s)}` : 'not finished'}; on-time limit ${onTimeLimit(r) ?? '?'} min${r.ceiling_minutes ? `, ceiling ${r.ceiling_minutes} min` : ''}; the work itself: kit checks ${r.kit_checks?.pass ? 'pass (correct but late)' : 'fail'}`).join('\n') || '_None._',
  '',
  '## Failures',
  '',
  runs.some((r) => (r.failures || []).length)
    ? runs.filter((r) => (r.failures || []).length).map((r) => `- \`${r.run_id}\`: ${r.failures.map((f) => `${f.stage}: ${f.reason}${f.detail ? ` — ${String(f.detail).slice(0, 300)}` : ''}`).join('; ')}`).join('\n')
    : '_None._',
  '',
].join('\n');

const csvHead = ['run_id', 'setup', 'tamma_ai', 'jev', 'orchestrator_model', 'coding_model', 'ranking_id', 'task', 'run', 'orchestrator_said_done', 'outcome', ...judgeNames.flatMap((n) => [`${n}_task_done`, `${n}_tests_pass`, `${n}_quality`]), 'false_done', 'judges_agreed_on_done', 'kit_checks_pass', 'too_slow', 'passed', 'on_time_limit_minutes', 'ceiling_minutes', 'message_to_done_s', 'ai_turns', 'input_tokens', 'cache_write_tokens', 'cache_read_tokens', 'output_tokens', 'tokens_by_model', 'needed_person', 'distinct_roles', 'roles_used', 'single_role_run', 'failures', 'cost_usd_est', 'cost_is_partial'];
const csv = [csvHead.join(',')]
  .concat(
    runs.map((r) =>
      [
        r.run_id, r.setup?.id, r.setup?.tamma_ai, r.setup?.jev, r.orchestrator?.model, codingModelCell(r), r.ranking?.id, r.task?.id, r.run_index, saidDone(r), r.outcome,
        ...judgeNames.flatMap((n) => (judged(r, n) ? [judge(r, n).task_done, judge(r, n).tests_pass, judge(r, n).quality] : ['', '', ''])),
        r.verdicts?.false_done, r.verdicts?.agreed_on_task_done, r.kit_checks?.pass, isTooSlow(r), passed(r), onTimeLimit(r), r.ceiling_minutes, r.wall_time_s, totals(r).turns, totals(r).input_tokens, totals(r).cache_write_tokens ?? totals(r).cache_creation_input_tokens ?? '', totals(r).cache_read_tokens ?? totals(r).cache_read_input_tokens ?? '', totals(r).output_tokens, formatTokensByModel(tokensByModelFromRun(r)), r.needed_person?.total,
        rolesUsed(r).distinct, rolesUsed(r).roles.map((x) => `${x.role}:${x.turns}`).join(' '), rolesUsed(r).single_role_run,
        (r.failures || []).map((f) => `${f.stage}: ${f.reason}`).join('; '), totals(r).cost_usd_est, totals(r).cost_is_partial,
      ]
        .map((v) => (v === undefined || v === null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v)))
        .join(','),
    ),
  )
  .join('\n');

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'summary.md'), md);
fs.writeFileSync(path.join(dir, 'summary.csv'), csv + '\n');
writeJson(path.join(dir, 'summary.json'), {
  generated_at: new Date().toISOString(),
  dry_run: isDry,
  runs: runs.length,
  counted_runs: mainRuns.length,
  extra_runs: extraRuns.length,
  extra_run_ids: extraRuns.map((r) => r.run_id),
  ranking_ids: rankingIds,
  by_setup: bySetup.map(({ key, coding_model, stats: s }) => ({ run_kind: key[0], setup: key[1], orchestrator_model: key[2], test_version: key[3], checks_version: key[4], coding_model, ...s })),
  by_task: byTask.map(({ key, coding_model, stats: s }) => ({ run_kind: key[0], setup: key[1], orchestrator_model: key[2], task: key[3], test_version: key[4], checks_version: key[5], coding_model, ...s })),
  by_role: byRole,
  too_slow_results: runs.filter(isTooSlow).map((r) => ({ run_id: r.run_id, setup: r.setup?.id, orchestrator_model: r.orchestrator?.model, coding_model: codingModelCell(r), task: r.task?.id, wall_time_s: r.wall_time_s ?? null, said_done: saidDone(r), on_time_limit_minutes: onTimeLimit(r), ceiling_minutes: r.ceiling_minutes ?? null, kit_checks_pass: Boolean(r.kit_checks?.pass) })),
  roles_per_run: runs.map((r) => ({ run_id: r.run_id, setup: r.setup?.id, task: r.task?.id, coding_model: codingModelCell(r), ...rolesUsed(r) })),
  quality_per_run: runs.map((r) => ({ run_id: r.run_id, setup: r.setup?.id, task: r.task?.id, passed: passed(r), kit_checks_pass: Boolean(r.kit_checks?.pass), too_slow: isTooSlow(r), checks: Object.fromEntries(QUALITY_HEADINGS.map((h) => [h, mechShare(r, h)])), judges: Object.fromEntries(JUDGE_HEADINGS.map((h) => [h, judgeScore(r, h)])) })),
  by_account: byAccount.map((u) => ({ ...u, roles: [...u.roles], sources: [...u.sources], cost_usd_est: u.cost_known ? Number(u.cost.toFixed(6)) : null, cost: undefined, cost_known: undefined })),
});
if (args.stdout) process.stdout.write(md + '\n');
console.error(`summary: ${runs.length} run(s) -> ${path.join(dir, 'summary.md')}`);
