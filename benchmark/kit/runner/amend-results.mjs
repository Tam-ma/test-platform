#!/usr/bin/env node
// Corrects finished results files in place; nothing else about a run is changed or deleted.
//   node runner/amend-results.mjs --dir <results folder> [--cost] [--refusals [--project <copy of the project>]] [--invalid "<reason>"]
// --cost: work out the AI turns, tokens and cost again from the run's saved events (metrics.mjs).
// --refusals: check again whether the app refused work as "tests edited" though no test changed
//   (tests-edited.mjs). --project: where the project's git folder is now, when it was moved.
// --invalid: mark the runs as not valid (outcome setup_problem, never a pass) with the reason.
// The first time, the file as it was is kept next to it as <file>.before-amend.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, nowIso, readJson, writeJson } from './lib/util.mjs';
import { collectMetrics } from './lib/metrics.mjs';
import { codingModels } from './lib/role-fallbacks.mjs';
import { applyTestsEdited, storeOf, testsEditedRefusals } from './lib/tests-edited.mjs';
import { markInvalid } from './lib/ui/request-gate.mjs';

const args = parseArgs(process.argv.slice(2));
if (!args.dir || (!args.cost && !args.refusals && typeof args.invalid !== 'string')) {
  console.error('usage: node runner/amend-results.mjs --dir <results folder> [--cost] [--refusals [--project <dir>]] [--invalid "<reason>"]');
  process.exit(2);
}
const dir = path.resolve(String(args.dir));
for (const f of fs.readdirSync(dir).filter((x) => /^s\d+__.*\.json$/.test(x) && !x.endsWith('.timeline.json')).sort()) {
  const file = path.join(dir, f);
  const r = readJson(file);
  const note = { at: nowIso() };
  if (args.cost) {
    const eventsFile = r.artifacts?.events;
    if (!eventsFile || !fs.existsSync(eventsFile)) {
      console.log(`${f}: cost not changed, the run's events are gone`);
      if (typeof args.invalid !== 'string') continue;
    } else {
      // The app's turn list, which names a turn's sub-agent, is not saved: take that from the old rows.
      const stageHints = new Map((r.ai?.turns ?? []).map((t) => [`${t.started_at} ${t.account}`, t.stage]));
      const m = collectMetrics(readJson(eventsFile), {}, { workflowId: r.workflow?.id ?? null, projectId: r.configuration?.project_id ?? 'default', requestAt: r.timeline?.request_at ?? r.started_at, accounts: r.configuration?.accounts ?? [], stageHints });
      note.cost = { before_usd: r.ai?.totals?.cost_usd_est ?? null, after_usd: m.ai.totals.cost_usd_est, turns_before: r.ai?.totals?.turns ?? null, turns_after: m.ai.totals.turns };
      r.ai = { ...m.ai, cost_note: r.ai?.cost_note };
      r.coding_models = codingModels({ stageModels: r.stage_models, ai: r.ai, orchestrator: r.orchestrator, setup: r.setup });
    }
  }
  if (args.refusals) {
    const eventsFile = r.artifacts?.events;
    if (!eventsFile || !fs.existsSync(eventsFile)) console.log(`${f}: refusals not checked, the run's events are gone`);
    else {
      const refusals = testsEditedRefusals(readJson(eventsFile), { store: storeOf(r.artifacts.data_folder), projectDir: typeof args.project === 'string' ? path.resolve(args.project) : r.artifacts.project_dir });
      const before = r.kit_checks?.pass ?? null;
      const reason = applyTestsEdited(r, refusals);
      if (reason && !(r.failures ?? []).some((x) => x.stage === 'false_refusal')) r.failures = [...(r.failures ?? []), { stage: 'false_refusal', reason: 'Tamma refused correct work as "tests edited" though no test file had changed', detail: reason, at: note.at }];
      note.refusals = { verdicts: refusals.map((x) => x.verdict), kit_pass_before: before, kit_pass_after: r.kit_checks?.pass ?? null };
    }
  }
  if (typeof args.invalid === 'string') {
    markInvalid(r, args.invalid);
    note.invalid = args.invalid;
  }
  r.amended = [...(r.amended ?? []), note];
  if (!fs.existsSync(`${file}.before-amend`)) fs.copyFileSync(file, `${file}.before-amend`);
  writeJson(file, r);
  console.log(`${f}: ${JSON.stringify(note)}`);
}
