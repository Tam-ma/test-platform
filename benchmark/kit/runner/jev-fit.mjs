#!/usr/bin/env node
// One live Jev threshold fit, outside any batch:
//   node runner/jev-fit.mjs --jev-eval <path to tamma-jev-eval> [--cap 15]
// Reads the owner's Jev key once (one key read; macOS may or may not ask) into a 0600 file in kit/state, runs the
// fit (runner/lib/jev-fit.mjs), then wipes and deletes the key file whether the fit passed or not
// (also on a crash or Ctrl-C). Never creates kit/state/jev-ready and never starts a benchmark run.
import fs from 'node:fs';
import path from 'node:path';
import { KIT_DIR, parseArgs } from './lib/util.mjs';
import { dropOwnerJevKey, readOwnerJevKeyOnce } from './lib/setups.mjs';
import { fitThresholds } from './lib/jev-fit.mjs';

const args = parseArgs(process.argv.slice(2));
const bin = String(args['jev-eval'] ?? '');
const cap = Number(args.cap ?? 15);
const dir = path.join(KIT_DIR, 'state');
fs.mkdirSync(dir, { recursive: true });
if (!fs.existsSync(bin)) {
  console.error(`no tamma-jev-eval at ${bin}`);
  process.exit(2);
}
console.log('Reading the Jev key from the Keychain (macOS may or may not ask; if it asks, click Allow).');
const k = readOwnerJevKeyOnce({ log: console.log, dir });
if (k.problem) {
  dropOwnerJevKey();
  console.log(`KEY NOT READ: ${k.problem}`);
  process.exit(4);
}
let r;
try {
  r = await fitThresholds({ keyFile: k.file, bin, cap, log: console.log });
} finally {
  dropOwnerJevKey();
  console.log(`key file wiped and deleted: ${!fs.existsSync(k.file)}`);
}
console.log(JSON.stringify({ ...r, summary: undefined }, null, 1));
process.exit(r.ok ? 0 : r.code === 5 ? 5 : 1);
