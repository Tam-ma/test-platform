#!/usr/bin/env node
// Corrects finished results files in place; nothing else about a run is changed or deleted.
//   node runner/amend-results.mjs --dir <results folder> [--cost] [--invalid "<reason>"]
// --cost: work out the AI turns, tokens and cost again from the run's saved events (metrics.mjs).
// --invalid: mark the runs as not valid (outcome setup_problem, never a pass) with the reason.
// The first time, the file as it was is kept next to it as <file>.before-amend.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, nowIso, readJson, writeJson } from './lib/util.mjs';
import { collectMetrics } from './lib/metrics.mjs';
import { codingModels } from './lib/role-fallbacks.mjs';
import { markInvalid } from './lib/ui/request-gate.mjs';

const args = parseArgs(process.argv.slice(2));
if (!args.dir || (!args.cost && typeof args.invalid !== 'string')) {
  console.error('usage: node runner/amend-results.mjs --dir <results folder> [--cost] [--invalid "<reason>"]');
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
      const m = collectMetrics(readJson(eventsFile), {}, { workflowId: r.workflow?.id ?? null, projectId: r.configuration?.project_id ?? 'default', requestAt: r.timeline?.request_at ?? r.started_at, accounts: r.configuration?.accounts ?? [] });
      // The app's turn list, which names a turn's sub-agent, is not saved: take that from the old rows.
      const stage = new Map((r.ai?.turns ?? []).map((t) => [`${t.started_at} ${t.account}`, t.stage]));
      for (const t of m.ai.turns) if (t.stage === 'unknown') t.stage = stage.get(`${t.started_at} ${t.account}`) ?? t.stage;
      note.cost = { before_usd: r.ai?.totals?.cost_usd_est ?? null, after_usd: m.ai.totals.cost_usd_est, turns_before: r.ai?.totals?.turns ?? null, turns_after: m.ai.totals.turns };
      r.ai = { ...m.ai, cost_note: r.ai?.cost_note };
      r.coding_models = codingModels({ stageModels: r.stage_models, ai: r.ai, orchestrator: r.orchestrator, setup: r.setup });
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
