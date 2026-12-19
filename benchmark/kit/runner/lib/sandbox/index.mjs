// One run's sandbox, start to end:
//
//   const sb = await beginRun({ runId });     // roots, env, write profile, "before" snapshot, tracker
//   spawn(...sb.wrap('npm', ['run', 'dev']), { env: sb.env() });   // write-sandboxed child
//   sb.track(child.pid);                      // and the app's pid after launch
//   const end = await sb.end();               // kill the tree, free ports, audit, clean up
//   result.machine_leaks = end.machine_leaks; // clean === false  =>  setup_problem
//
// See benchmark/README.md "Sandbox, cleanup and the leak audit".
import fs from 'node:fs';
import path from 'node:path';
import { compare, cleanLeaks, defaultScanTargets, leakRecord, snapshot } from './audit.mjs';
import { killRun, Tracker } from './procs.mjs';
import { createRunRoot, defaultBases, ENDED, loadRunRoot, sandboxEnv, touchAlive } from './run-root.mjs';
import { sandboxAvailable, wrap, writeProfile, writeShims } from './seatbelt.mjs';
import { retain, sweepOld } from './retention.mjs';

export { retain, sweepOld, defaultBases, loadRunRoot };

/**
 * extraRoots: folders outside the run roots that the run uses for its whole life (a test seat's data
 * folder): processes in them are the run's, they are writable, but they are never deleted.
 * adoptParent(row): a parent of a run process that started after the run and matches is the run's
 * too (the app, which LaunchServices starts outside the runner's tree, found through its daemon).
 * runnerChildren: everything this process starts after beginRun is the run's (a runner that runs one
 * run at a time).
 */
export async function beginRun({ runId, bases = {}, scanTargets = defaultScanTargets(), ignore = [], extraRoots = [], extraWritable = [], adoptParent = null, runnerChildren = false, graceMs = 10_000, intervalMs = 2000, requireSandbox = true } = {}) {
  const haveSandbox = sandboxAvailable();
  if (requireSandbox && !haveSandbox) throw new Error('sandbox: sandbox-exec is not available on this machine; not starting');
  const rr = createRunRoot({ runId, ...bases });
  const extra = extraRoots.filter(Boolean).map((p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } });
  const trackRoots = [...rr.roots, ...extra];
  const before = snapshot(scanTargets);
  const start = Date.now();
  const profile = writeProfile(rr, { extraWritable: [...extraWritable, ...extra] });
  let lastBeat = 0;
  const tracker = new Tracker({
    roots: trackRoots,
    intervalMs,
    runStart: start,
    adoptParent,
    runnerChildren,
    watchDirs: scanTargets.map((t) => t.dir),
    onSample: () => { if (Date.now() - lastBeat > 30_000) { lastBeat = Date.now(); touchAlive(rr); } },
  }).start();
  let ended = null;

  const sb = {
    rr,
    profile,
    tracker,
    sandboxed: haveSandbox,
    /** Environment for anything the run starts. keepHome for the person agent, judges and the app (CLI logins). */
    env: (opts = {}, base = process.env) => sandboxEnv(rr, base, opts),
    /** [cmd, args] running cmd under the write profile. */
    wrap: (cmd, args = []) => (haveSandbox ? wrap(profile, cmd, args) : [cmd, args]),
    /** Shims (PATH-first) that run each named real program under the profile. */
    shims: (tools) => writeShims(rr, profile, tools),
    track: (pid) => tracker.track(pid),
    /** Stop everything the run started, audit the machine, clean the run's leaks. Idempotent; never throws. */
    end: async () => {
      if (ended) return ended;
      ended = (async () => {
        let containment = { terminated: [], killed: [], survivors: [], bystanders: [] };
        const problems = [];
        try { containment = await killRun(tracker, { graceMs }); } catch (e) { problems.push(`stopping the run's processes failed: ${e.message}`); }
        let leaks = [];
        let unattributed = [];
        let cleaned = [];
        try {
          const after = snapshot(scanTargets);
          ({ leaks, unattributed } = compare(before, after, { runId: rr.runId, roots: trackRoots, procs: [...tracker.seen.values()], written: [...tracker.written] }, { ignore }));
          cleaned = cleanLeaks(rr, leaks);
        } catch (e) {
          problems.push(`the leak audit failed: ${e.message}`);
        }
        // One failed sample is noise (a process exiting under lsof); three in a row means the run was not watched.
        if (tracker.maxErrorStreak >= 3) for (const p of [...new Set(tracker.errors)].slice(0, 5)) leaks.push({ kind: 'audit_error', where: 'tracker', detail: `${tracker.maxErrorStreak} samples in a row failed: ${p}`, cleanable: false });
        for (const p of problems) leaks.push({ kind: 'audit_error', where: 'audit', detail: p, cleanable: false });
        for (const s of containment.survivors) leaks.push({ kind: 'process', where: `pid ${s.pid}`, detail: `survived SIGKILL: ${s.command.slice(0, 200)}`, cleanable: false });
        const record = {
          ...leakRecord({ leaks, unattributed, cleaned }),
          containment: { stopped: containment.terminated.length, force_killed: containment.killed.length, survivors: containment.survivors, bystanders: containment.bystanders.map((b) => ({ pid: b.pid, command: b.command.slice(0, 200) })) },
          ports_seen: [...tracker.ports.keys()],
          write_sandbox: haveSandbox,
        };
        try { fs.writeFileSync(path.join(rr.root, 'machine-leaks.json'), JSON.stringify(record, null, 2) + '\n'); } catch {}
        try { fs.writeFileSync(path.join(rr.root, ENDED), new Date().toISOString() + '\n'); } catch {}
        return { containment, machine_leaks: record };
      })();
      return ended;
    },
    retain: () => retain(rr),
    /**
     * Remove all three roots (a run that never started: nothing to keep). Only after end() and only
     * when its audit was clean; otherwise the root stays as the evidence. Returns true when removed.
     */
    discard: async () => {
      if (!ended) return false;
      const { machine_leaks } = await ended;
      if (!machine_leaks.clean) return false;
      for (const d of [rr.projects, rr.local, rr.root]) fs.rmSync(d, { recursive: true, force: true });
      return true;
    },
  };
  return sb;
}

/**
 * End the run on Ctrl-C, SIGTERM or SIGHUP too: stop and audit, then exit. `onEnded` gets the end
 * record (e.g. to write a result file marked setup_problem). Repeated signals while it stops are
 * ignored, so a second Ctrl-C cannot cut the cleanup short.
 */
export function endOnSignals(sb, onEnded = async () => {}) {
  let busy = false;
  const handler = async (sig) => {
    if (busy) return;
    busy = true;
    try {
      const end = await sb.end();
      await onEnded(end, sig);
    } catch {
      // the end record is already on disk
    } finally {
      process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
    }
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, handler);
  return () => { for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(s, handler); };
}
