#!/usr/bin/env node
// Checks that a downloaded build can load the role prompts it plans with, from the live flow store.
//   BENCH_APP=<TammaDesktop.app> node runner/check-prompts.mjs
// No AI calls. Exit 0: every step has its prompt. Exit 1: planning would fail.
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv, resolveApp } from './lib/app.mjs';
import { checkPrompts } from './lib/prompt-check.mjs';

const app = resolveApp();
// Short: macOS limits the length of the daemon's socket path.
const dir = fs.mkdtempSync('/tmp/tp-');
try {
  const home = path.join(dir, 'h');
  const r = await checkPrompts({ tammad: app.tammad, home, logFile: path.join(dir, 'd.log'), env: cleanEnv(home) });
  console.log(JSON.stringify({ version: app.version, ...r }));
  process.exitCode = r.ok ? 0 : 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
