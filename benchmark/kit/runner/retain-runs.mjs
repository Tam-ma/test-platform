#!/usr/bin/env node
// After a results folder is imported into the test platform: shrink each run's sandbox root to what
// is kept (result JSON, timeline, recording, app database, judge outputs, machine-leaks.json) and
// remove its app data folder and project. benchmark/README.md "Sandbox".
//   usage: node runner/retain-runs.mjs --results-dir <dir> [--dry]
import fs from 'node:fs';
import path from 'node:path';
import { loadRunRoot, retain } from './lib/sandbox/index.mjs';
import { defaultBases } from './lib/sandbox/run-root.mjs';
import { parseArgs } from './lib/util.mjs';

const args = parseArgs(process.argv.slice(2));
const dir = args['results-dir'] ? path.resolve(String(args['results-dir'])) : null;
if (!dir || !fs.existsSync(dir)) {
  console.error('usage: node runner/retain-runs.mjs --results-dir <dir> [--dry]');
  process.exit(2);
}
const runsBase = fs.existsSync(defaultBases().runsBase) ? fs.realpathSync(defaultBases().runsBase) : null;
let done = 0;
// Results and the attempts the batch set aside (attempts/) both name their run roots.
const files = [dir, path.join(dir, 'attempts')].filter((d) => fs.existsSync(d)).flatMap((d) => fs.readdirSync(d).filter((n) => n.endsWith('.json') && !n.includes('.timeline')).map((n) => path.join(d, n)));
for (const file of files) {
  let r;
  try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
  const root = r?.sandbox?.run_root;
  if (!root || !runsBase) continue;
  // Only a root directly under the runs base, by name: never a path taken as given.
  const id = path.basename(root);
  const real = path.join(runsBase, id);
  if (!fs.existsSync(path.join(real, '.bench-run.json'))) continue;
  // `.retained` is written first; a retention cut short (its local or project folder still there) is done again.
  let rr;
  try { rr = loadRunRoot(real); } catch (e) { console.error(`skipped ${real}: ${e.message}`); continue; }
  if (fs.existsSync(path.join(real, '.retained')) && !fs.existsSync(rr.local) && !fs.existsSync(rr.projects)) continue;
  if (args.dry) { console.log(`would retain ${real}`); continue; }
  try {
    const st = retain(rr);
    done++;
    console.log(`retained ${real}: kept ${st.kept.length} file(s), removed ${(st.removedBytes / 1e6).toFixed(1)} MB${st.errors.length ? `, ${st.errors.length} error(s): ${st.errors.slice(0, 3).join('; ')}` : ''}`);
  } catch (e) {
    console.error(`could not retain ${real}: ${e.message}`);
  }
}
console.log(`retain-runs: ${done} run folder(s) shrunk`);
