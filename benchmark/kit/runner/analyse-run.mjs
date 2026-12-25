#!/usr/bin/env node
// Writes where each run's time went, next to its result:
//   node runner/analyse-run.mjs --dir <results folder> [--log <log file>]
//
//   <results folder>/analysis/<run>.json      the timings
//   <results folder>/analysis/<run>.md        the same, to read
//   <results folder>/analysis/<run>.cause.md  why it slowed or stopped, written by a person or agent;
//                                             it is copied into <run>.md and never overwritten here
//
// It works on any run, also one that was cut, failed or left no result file (then --log says what
// happened). Results in the sibling results-* folders are searched for the previous comparable run.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyseRun, analysisMarkdown, noResultMarkdown, previousRun } from './lib/run-analysis.mjs';
import { turnTranscripts } from './lib/ui/person-waits.mjs';

const { values: args } = parseArgs({ options: { dir: { type: 'string' }, log: { type: 'string' } } });
if (!args.dir) { console.error('usage: analyse-run.mjs --dir <results folder> [--log <log file>]'); process.exit(2); }
const dir = path.resolve(args.dir);
const isRun = (f) => /^s\d+__orch-.+__run-\d+\.json$/.test(f);
const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const eventsOf = (r) => { const raw = r.artifacts?.events ? readJson(r.artifacts.events) : null; return Array.isArray(raw) ? raw : raw?.events ?? null; };
const { beat_minutes: limits, beat_answers_version: limitAnswers = {} } = readJson(new URL('../config/policy.json', import.meta.url)).limits;
const outDir = path.join(dir, 'analysis');
fs.mkdirSync(outDir, { recursive: true });

const files = list(dir).filter(isRun).sort();
let written = 0;
for (const f of files) {
  const result = readJson(path.join(dir, f));
  if (!result) { console.error(`${f}: not readable, skipped`); process.exitCode = 1; continue; }
  const parent = path.dirname(dir);
  const others = list(parent).filter((d) => d.startsWith('results')).flatMap((d) => list(path.join(parent, d)).filter(isRun).map((x) => path.join(parent, d, x)))
    .filter((x) => x !== path.join(dir, f)).map(readJson).filter(Boolean);
  const previous = previousRun(result, others);
  const turnsDir = result.artifacts?.data_folder && path.join(result.artifacts.data_folder, 'turns', result.configuration?.project_id || 'default');
  const analysis = analyseRun({
    result, events: eventsOf(result), turns: turnsDir ? turnTranscripts(turnsDir) : null, previous, previousEvents: previous && eventsOf(previous), beatMinutes: limits[result.task?.id] ?? null, beatAnswers: limitAnswers[result.task?.id] ?? null,
  });
  const base = path.join(outDir, f.slice(0, -'.json'.length));
  fs.writeFileSync(`${base}.json`, `${JSON.stringify(analysis, null, 2)}\n`);
  fs.writeFileSync(`${base}.md`, analysisMarkdown(analysis, read(`${base}.cause.md`)));
  console.log(`${base}.md`);
  written += 1;
}
if (!files.length) {
  const base = path.join(outDir, 'no-result');
  fs.writeFileSync(`${base}.md`, noResultMarkdown({ dir, log: args.log ? read(args.log) ?? '' : '', cause: read(`${base}.cause.md`) }));
  console.log(`${base}.md`);
} else if (!written) process.exitCode = 1;
