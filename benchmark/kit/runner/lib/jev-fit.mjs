// The live Jev threshold fit: `tamma-jev-eval run --live --key-file <file> --thresholds-out ...`.
//
// - The key is only ever a 0600 file path (--key-file); the harness gets PATH and HOME only, so no
//   secret variable reaches it.
// - The fit writes to a side file first; config/jev-thresholds.json is replaced only when the
//   harness exits 0 and the kit's own check of the file passes. Otherwise nothing is kept.
// - --max-cost is what is left of the real-money cap after the chain so far (chain-real-money.json),
//   and the fit's real cost is added there, so the $15 cap includes the fit.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR } from './util.mjs';
import { estimateRejectedJevCost, loadThresholds } from './setups.mjs';

export const REAL_MONEY_FILE = path.join(BENCH_ROOT, 'logs', 'chain-real-money.json');
export const THRESHOLDS_FILE = process.env.JEV_THRESHOLDS_FILE || path.join(KIT_DIR, 'config', 'jev-thresholds.json');
const SETUPS_FILE = process.env.JEV_FIT_TEST_SETUPS || path.join(KIT_DIR, 'config', 'setups.json');

export function realMoneySpent() {
  return fs.existsSync(REAL_MONEY_FILE) ? Number(JSON.parse(fs.readFileSync(REAL_MONEY_FILE, 'utf8')).jev_usd) || 0 : 0;
}
function addFitMoney(usd, estimatedUsd = 0) {
  const cur = fs.existsSync(REAL_MONEY_FILE) ? JSON.parse(fs.readFileSync(REAL_MONEY_FILE, 'utf8')) : { jev_usd: 0, runs: 0 };
  cur.jev_usd = (Number(cur.jev_usd) || 0) + usd + estimatedUsd;
  cur.fit_usd = (Number(cur.fit_usd) || 0) + usd;
  if (estimatedUsd > 0) cur.estimated_rejected_usd = (Number(cur.estimated_rejected_usd) || 0) + estimatedUsd;
  cur.fits = (cur.fits || 0) + 1;
  cur.updated_at = new Date().toISOString();
  fs.mkdirSync(path.dirname(REAL_MONEY_FILE), { recursive: true });
  fs.writeFileSync(REAL_MONEY_FILE, JSON.stringify(cur, null, 2));
  return cur.jev_usd;
}
function markThresholdsDone() {
  const s = JSON.parse(fs.readFileSync(SETUPS_FILE, 'utf8'));
  s.needs_done = s.needs_done || [];
  if (!s.needs_done.includes('jev_thresholds')) s.needs_done.push('jev_thresholds');
  fs.writeFileSync(SETUPS_FILE, `${JSON.stringify(s, null, 1)}\n`);
}

/** Per action: threshold and support, per context mode, plus the points nothing could be fitted for. */
export function summarizeThresholds(t) {
  const rows = [];
  const unfitted = [];
  for (const [mode, run] of Object.entries(t?.runs || {})) {
    for (const [point, actions] of Object.entries(run.thresholds || {})) {
      const entries = actions && typeof actions === 'object' ? Object.entries(actions) : [];
      if (!entries.length) unfitted.push(`${mode} ${point}`);
      for (const [action, v] of entries) rows.push({ mode, point, action, value: v });
    }
    for (const u of run.unfitted || run.not_fitted || run.skipped || []) unfitted.push(`${mode} ${typeof u === 'string' ? u : JSON.stringify(u)}`);
  }
  return { rows, unfitted };
}

/**
 * Run the live fit with an already-read key file.
 * @returns {{ok, code, cost_usd, problem, report_file, log_file, thresholds_file, summary}}
 */
export async function fitThresholds({ keyFile, bin, cap = 15, log = console.log, extraArgs = [] }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logs = path.join(BENCH_ROOT, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const reportFile = path.join(logs, `jev-fit-${stamp}.report.json`);
  const recordsFile = path.join(logs, `jev-fit-${stamp}.records.jsonl`);
  const logFile = path.join(logs, `jev-fit-${stamp}.log`);
  const side = path.join(path.dirname(THRESHOLDS_FILE), `.jev-thresholds.fit-${stamp}.json`);
  const out = { ok: false, code: null, cost_usd: null, problem: null, report_file: reportFile, log_file: logFile, thresholds_file: null, summary: null };
  if (!bin || !fs.existsSync(bin)) return { ...out, problem: `no tamma-jev-eval at ${bin}` };
  if (!keyFile || !fs.existsSync(keyFile)) return { ...out, problem: 'no Jev key file' };
  const left = cap - realMoneySpent();
  if (!(left > 0)) return { ...out, code: 5, problem: `real money already at the $${cap} cap; no fit` };
  const argv = ['run', '--live', '--key-file', keyFile, '--thresholds-out', side, '--report', reportFile, '--records', recordsFile, '--max-cost', left.toFixed(4), ...extraArgs];
  log(`Jev fit: ${path.basename(bin)} run --live --max-cost ${left.toFixed(2)} (log ${logFile})`);
  const code = await new Promise((resolve) => {
    const child = spawn(bin, argv, { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: ['ignore', 'ignore', fs.openSync(logFile, 'a')] });
    child.on('error', () => resolve(-1));
    child.on('exit', (c, sig) => resolve(c ?? (sig ? -1 : 0)));
  });
  out.code = code;
  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  } catch {
    // no report: the harness failed before it ran the cases
  }
  if (report && typeof report.total_cost_usd === 'number') {
    let recs = [];
    try {
      recs = fs.readFileSync(recordsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      // no records: no estimate
    }
    const est = estimateRejectedJevCost(recs);
    out.cost_usd = report.total_cost_usd;
    out.estimated_rejected_usd = est.estimated_usd;
    out.rejected_unbilled_calls = est.rejected_unbilled_calls;
    const total = addFitMoney(report.total_cost_usd, est.estimated_usd);
    if (total > cap) out.over_cap = total;
  }
  const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-4).join(' / ').slice(0, 600) : '';
  if (code !== 0 || !fs.existsSync(side)) {
    fs.rmSync(side, { force: true });
    return { ...out, problem: `tamma-jev-eval exit ${code}${report?.stopped ? ` (stopped: ${report.stopped})` : ''}: ${tail}` };
  }
  fs.renameSync(side, THRESHOLDS_FILE);
  const check = loadThresholds();
  if (!check.ok) {
    fs.rmSync(THRESHOLDS_FILE, { force: true });
    return { ...out, problem: `the fitted file failed the kit's check: ${check.problem}` };
  }
  markThresholdsDone();
  return { ...out, ok: true, thresholds_file: THRESHOLDS_FILE, sha256: check.sha256, summary: summarizeThresholds(check.data) };
}
