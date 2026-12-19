#!/usr/bin/env node
// One model's Jev stretch (setups 4-9) as one "Jev group": one key read for the group.
//
//   node runner/jev-group.mjs --model <m> --name-prefix <p> --setups 4,5,6,7,8,9 -- <batch.mjs args>
//
// - Starts only when kit/state/jev-ready exists (the owner chose this moment; one NOTIFY line while
//   it waits). Reads the owner's Jev key once (Desktop v0.1.25 read it silently through the /usr/bin/security trust, a Desktop bug; switch to the method Desktop specifies when the fix lands), into a 0600
//   file under BENCH_ROOT, and runs `batch.mjs --setup <n>` for each setup in turn with only the
//   file's path in BENCH_JEV_KEY_FILE (each batch borrows it; no batch reads the Keychain).
// - The key file is wiped and deleted when the group ends, on a crash or signal, and before any
//   quota wait longer than 2 hours (the batch exits 6 with the reset time). After such a wait the
//   group waits for kit/state/jev-ready again, reads the key again, and reruns that setup's batch (its
//   finished runs are kept, so it goes on where it stopped).
// - The flag is removed when the group ends (and when the key is dropped for a long wait), so
//   every key read happens only when the owner says so.
// - Exit 3 (plan-loop guard) or 5 (real money cap) from a batch ends the group with that code.
// - --fit-thresholds (the Opus group): after the key is read and before setup 4, run the live Jev
//   threshold fit with the same key file (runner/lib/jev-fit.mjs), unless config/jev-thresholds.json
//   is already there. The fit counts toward --real-money-cap. If it fails: wipe the key, remove the
//   flag, report, and exit 7 (no Jev setup runs without thresholds).
import './lib/scrub-startup.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_ROOT, KIT_DIR, parseArgs, sleep } from './lib/util.mjs';
import { getCapturedBenchEnv } from './lib/bench-env.mjs';
import { dropOwnerJevKey, readOwnerJevKeyOnce, useStandInJevKeyReader } from './lib/setups.mjs';
import { THRESHOLDS_FILE, fitThresholds } from './lib/jev-fit.mjs';

const dash = process.argv.indexOf('--');
const args = parseArgs(process.argv.slice(2, dash < 0 ? undefined : dash));
const batchArgs = dash < 0 ? [] : process.argv.slice(dash + 1);
const MODEL = String(args.model);
const PREFIX = String(args['name-prefix']);
const SETUPS = String(args.setups ?? '4,5,6,7,8,9').split(',').map(Number);
const READY = process.env.JEV_GROUP_TEST_READY_FILE || path.join(KIT_DIR, 'state', 'jev-ready');
const BATCH = process.env.JEV_GROUP_TEST_BATCH || path.join(KIT_DIR, 'runner', 'batch.mjs');
const POLL_MS = Number(process.env.JEV_GROUP_TEST_POLL_MS || 60000);
const FIT = Boolean(args['fit-thresholds']);
const JEV_EVAL = String(args['jev-eval'] ?? '');
const CAP = Number(args['real-money-cap'] ?? 15);
if (process.env.JEV_GROUP_TEST_STANDIN_KEY) {
  useStandInJevKeyReader((fd) => {
    fs.writeSync(fd, 'standin-key-not-real');
    fs.appendFileSync(process.env.JEV_GROUP_TEST_STANDIN_KEY, 'read\n');
    return { status: 0 };
  });
}
const LOG = path.join(BENCH_ROOT, 'logs', `jev-group-${PREFIX}.log`);
const log = (line) => {
  const l = `[${new Date().toISOString()}] ${line}`;
  console.log(l);
  fs.appendFileSync(LOG, `${l}\n`);
};

let keyFile = null;
function dropKey(why) {
  if (!keyFile) return;
  dropOwnerJevKey();
  keyFile = null;
  log(`Jev key file wiped and deleted (${why})`);
}
function removeFlag() {
  fs.rmSync(READY, { force: true });
}

async function getKey() {
  let told = false;
  for (;;) {
    if (!fs.existsSync(READY)) {
      if (!told) log(`NOTIFY: BLOCKED Jev group ${PREFIX} (${MODEL}, setups ${SETUPS.join(',')}): waiting for the owner to be ready for the key read (kit/state/jev-ready). Nothing is read until then.`);
      told = true;
      await sleep(POLL_MS);
      continue;
    }
    const k = readOwnerJevKeyOnce({ log });
    if (!k.problem) {
      keyFile = k.file;
      log(`Jev key read once for group ${PREFIX} (0600 file, deleted when the group ends or pauses)`);
      return;
    }
    dropOwnerJevKey();
    removeFlag();
    told = false;
    log(`NOTIFY: BLOCKED Jev group ${PREFIX}: the Jev key could not be read: ${k.problem}. Waiting for kit/state/jev-ready again.`);
  }
}

function runBatch(setup) {
  const name = `${PREFIX}-s${setup}`;
  const argv = [BATCH, '--name', name, '--setup', String(setup), '--models', MODEL, ...batchArgs];
  const isDaemonBatch = batchArgs.some((a, i) => a === '--driver=daemon' || (a === '--driver' && batchArgs[i + 1] === 'daemon'));
  log(`start batch ${name}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, {
      cwd: KIT_DIR,
      env: { ...process.env, ...(!isDaemonBatch ? getCapturedBenchEnv() : {}), BENCH_JEV_KEY_FILE: keyFile },
      stdio: 'inherit',
    });
    child.on('exit', (code) => resolve({ code, name }));
  });
}

/** The reset time a batch recorded before exiting 6 (long quota wait). */
function pausedUntil(name) {
  const st = JSON.parse(fs.readFileSync(path.join(BENCH_ROOT, 'logs', `batch-${name}.json`), 'utf8'));
  return Date.parse(st.jev_group_pause?.until ?? '') || Date.now() + 60 * 60 * 1000;
}

async function main() {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  log(`Jev group ${PREFIX}: ${MODEL}, setups ${SETUPS.join(',')}${FIT ? ', threshold fit first' : ''}`);
  if (FIT && fs.existsSync(THRESHOLDS_FILE)) log(`threshold fit skipped: ${THRESHOLDS_FILE} is already there`);
  else if (FIT) {
    await getKey();
    const f = await fitThresholds({ keyFile: keyFile, bin: JEV_EVAL, cap: CAP, log });
    if (!f.ok) {
      dropKey('threshold fit failed');
      removeFlag();
      log(`NOTIFY: PAUSED Jev group ${PREFIX}: the Jev threshold fit failed, so no Jev setup runs: ${f.problem} (cost $${f.cost_usd ?? '?'}; log ${f.log_file})`);
      return f.code === 5 ? 5 : 7;
    }
    log(`Jev threshold fit done: ${f.thresholds_file} (sha ${f.sha256}), cost $${f.cost_usd}`);
    if (f.over_cap) {
      dropKey('real money over the cap after the fit');
      removeFlag();
      log(`NOTIFY: PAUSED Jev group ${PREFIX}: real money $${f.over_cap.toFixed(2)} is over the $${CAP} cap after the fit.`);
      return 5;
    }
  }
  for (const setup of SETUPS) {
    for (;;) {
      if (!keyFile) await getKey();
      const { code, name } = await runBatch(setup);
      if (code === 6) {
        const until = pausedUntil(name);
        dropKey('quota wait longer than 2 hours');
        removeFlag();
        log(`NOTIFY: QUOTA Jev group ${PREFIX}: ${name} paused until ${new Date(until).toISOString()} (longer than 2 hours), so the key was deleted. After the reset it waits for kit/state/jev-ready and reads the key again.`);
        while (Date.now() < until) await sleep(Math.min(5 * 60 * 1000, until - Date.now()));
        continue;
      }
      if (code === 3 || code === 5) {
        dropKey(`batch ${name} paused the chain (exit ${code})`);
        removeFlag();
        return code;
      }
      break;
    }
  }
  dropKey('group finished');
  removeFlag();
  log(`Jev group ${PREFIX} finished; kit/state/jev-ready removed`);
  return 0;
}

const code = await main();
process.exit(code);
