// One run's sandbox, start to end:
//
//   const sb = await beginRun({ runId });     // roots, env, write profile, "before" snapshot, tracker
//   spawn(...sb.wrap('npm', ['run', 'dev']), { env: sb.env() });   // write-sandboxed child
//   sb.track(child.pid, { group: true });     // and the app's pid after launch
//   const end = await sb.end();               // kill the tree, free ports, audit, clean up
//   result.machine_leaks = end.machine_leaks; // clean === false  =>  setup_problem
//
// See benchmark/README.md "Sandbox".
import fs from 'node:fs';
import path from 'node:path';
import { compare, cleanLeaks, defaultScanTargets, leakRecord, snapshot } from './audit.mjs';
import { killRun, Tracker } from './procs.mjs';
import { createRunRoot, defaultBases, sandboxEnv } from './run-root.mjs';
import { sandboxAvailable, wrap, writeProfile, writeShims } from './seatbelt.mjs';
import { retain, sweepOld } from './retention.mjs';

export { retain, sweepOld, defaultBases };

export async function beginRun({ runId, bases = {}, scanTargets = defaultScanTargets(), ignore = [], extraWritable = [], graceMs = 10_000, intervalMs = 3000, requireSandbox = true } = {}) {
  const rr = createRunRoot({ runId, ...bases });
  const before = snapshot(scanTargets);
  const start = Date.now();
  const profile = writeProfile(rr, { extraWritable });
  const haveSandbox = sandboxAvailable();
  if (requireSandbox && !haveSandbox) throw new Error('sandbox: sandbox-exec is not available on this machine; not starting');
  const tracker = new Tracker({ roots: rr.roots, intervalMs, watchDirs: scanTargets.map((t) => t.dir) }).start();
  let ended = null;

  const sb = {
    rr,
    profile,
    tracker,
    /** Environment for anything the run starts. keepHome for the person agent and judges (CLI logins). */
    env: (opts = {}, base = process.env) => sandboxEnv(rr, base, opts),
    /** [cmd, args] running cmd under the write profile. */
    wrap: (cmd, args = []) => (haveSandbox ? wrap(profile, cmd, args) : [cmd, args]),
    /** Shims (PATH-first) that run each named real program under the profile. */
    shims: (tools) => writeShims(rr, profile, tools),
    track: (pid, opts) => tracker.track(pid, opts),
    /** Stop everything the run started, audit the machine, clean the run's leaks. Idempotent. */
    end: async () => {
      if (ended) return ended;
      ended = (async () => {
        const pidsSeen = new Set([...tracker.seen.keys(), ...tracker.pids]);
        const containment = await killRun(tracker, { graceMs });
        for (const r of [...containment.terminated, ...containment.killed]) pidsSeen.add(r.pid);
        const after = snapshot(scanTargets);
        const { leaks, unattributed } = compare(before, after, { runId: rr.runId, roots: rr.roots, start, pids: [...pidsSeen], openedPaths: [...tracker.opened] }, { ignore });
        const cleaned = cleanLeaks(rr, leaks);
        const record = { ...leakRecord({ leaks, unattributed, cleaned }), containment: { stopped: containment.terminated.length, force_killed: containment.killed.length, survivors: containment.survivors }, ports_seen: [...tracker.ports.keys()] };
        if (containment.survivors.length) {
          record.clean = false;
          record.leaks.push(...containment.survivors.map((s) => ({ kind: 'process', where: `pid ${s.pid}`, detail: `survived SIGKILL: ${s.command.slice(0, 200)}`, cleaned: false })));
        }
        fs.writeFileSync(path.join(rr.root, 'machine-leaks.json'), JSON.stringify(record, null, 2) + '\n');
        return { containment, machine_leaks: record };
      })();
      return ended;
    },
    retain: () => retain(rr),
  };
  return sb;
}

/**
 * End the run on Ctrl-C or SIGTERM too: stop and audit, then exit. `onEnded` gets the end record
 * (e.g. to write a result file marked setup_problem).
 */
export function endOnSignals(sb, onEnded = async () => {}) {
  let busy = false;
  const handler = async (sig) => {
    if (busy) return;
    busy = true;
    try {
      const end = await sb.end();
      await onEnded(end, sig);
    } finally {
      process.exit(sig === 'SIGINT' ? 130 : 143);
    }
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
  return () => { process.off('SIGINT', handler); process.off('SIGTERM', handler); };
}
