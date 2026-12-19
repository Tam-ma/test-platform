// Read-only watcher of the daemon that Tamma Desktop starts for its data folder. It connects
// WITHOUT the Desktop's session secret, so the daemon treats it as an ordinary client: it can
// read the event log and the turn list, and cannot approve, decide or change anything. It never
// calls anything that acts. It exists for the metrics (which turn belongs to which sub-agent; the
// app only lists recent turns) and for the timeline's app events.
import fs from 'node:fs';
import path from 'node:path';
import { DaemonClient } from '../daemon.mjs';
import { checkCreatedWorktreeIsolation, extractCreatedWorktreePaths } from '../isolation.mjs';
import { sleep } from '../util.mjs';

// The only methods this file ever calls.
const READ_ONLY = new Set(['events.replay', 'provider.turn.list', 'workflow.status']);

export class Observer {
  constructor({ home, intervalMs = 2000, isolationOpts = null }) {
    this.home = home;
    this.intervalMs = intervalMs;
    this.isolationOpts = isolationOpts;
    this.turnMap = {};
    this.events = [];
    this.cursor = 0;
    this.stopped = false;
    this.connectedAt = null;
    this.errors = [];
    this.checkedWorktrees = new Set();
    this.worktreeChecks = [];
    this.isolationViolations = [];
  }

  async call(method, params) {
    if (!READ_ONLY.has(method)) throw new Error(`observer: ${method} is not a read-only call`);
    return this.client.tryCall(method, params);
  }

  async connect() {
    while (!this.stopped) {
      if (fs.existsSync(path.join(this.home, 'daemon.sock'))) {
        try {
          this.client = await DaemonClient.connect(this.home, { name: 'tamma-benchmark-observer', timeoutMs: 5000 });
          this.connectedAt = new Date().toISOString();
          return true;
        } catch (e) {
          this.lastConnectError = e.message;
        }
      }
      await sleep(1000);
    }
    return false;
  }

  /** Poll until stop(). */
  async run() {
    if (!(await this.connect())) return;
    while (!this.stopped) {
      await this.pollOnce();
      await sleep(this.intervalMs);
    }
  }

  async pollOnce() {
    if (!this.client || this.client.closed) {
      // The Desktop may have restarted its daemon.
      this.client = null;
      try {
        this.client = await DaemonClient.connect(this.home, { name: 'tamma-benchmark-observer', timeoutMs: 3000 });
      } catch {
        return;
      }
    }
    const turns = await this.call('provider.turn.list', {});
    if (turns.ok) for (const t of turns.result.turns || []) this.turnMap[t.turn_id] = { sub_thread_id: t.sub_thread_id ?? null, workflow_id: t.workflow_id };
    else if (this.errors.length < 20) this.errors.push(`provider.turn.list: ${turns.error}`);
    for (let i = 0; i < 50; i++) {
      const page = await this.call('events.replay', { after_seq: this.cursor, limit: 128 });
      if (!page.ok) {
        if (this.errors.length < 20) this.errors.push(`events.replay: ${page.error}`);
        break;
      }
      const batch = page.result.events || [];
      this.events.push(...batch);
      if (this.isolationOpts && batch.length) {
        for (const wt of extractCreatedWorktreePaths(batch)) {
          if (this.checkedWorktrees.has(wt.path)) continue;
          this.checkedWorktrees.add(wt.path);
          const wtCheck = checkCreatedWorktreeIsolation(wt.path, this.isolationOpts);
          this.worktreeChecks.push({ ...wtCheck, event_type: wt.type, at: wt.at, worktree_id: wt.worktree_id });
          if (!wtCheck.ok) {
            this.isolationViolations.push(...(wtCheck.violations || []));
          }
        }
      }
      if (!page.result.has_more || page.result.next_after_seq === this.cursor) {
        this.cursor = page.result.next_after_seq ?? this.cursor;
        break;
      }
      this.cursor = page.result.next_after_seq;
    }
  }

  /** The work the orchestrator started for the project (the last one), from the events. */
  workflowId() {
    const started = this.events.filter((e) => e.type === 'ORC.TOOL.COMPLETED' && e.payload?.tool === 'workflow.start' && e.payload?.workflowId);
    // Housekeeping runs (repo hygiene when a project is added, commit-and-push) are not the person's
    // request. Newer builds mark every run with `origin`; older ones only have the definition id.
    const housekeeping = (e) => {
      const p = e.payload ?? {};
      if (p.origin) return p.origin !== 'orchestrator';
      return ['repo-hygiene', 'git-commit-push'].includes(p.definition_id ?? p.definitionId);
    };
    return started.at(-1)?.payload.workflowId ?? this.events.filter((e) => e.type === 'WORKFLOW.RUN.STARTED' && !housekeeping(e)).at(-1)?.payload?.workflow_id ?? null;
  }

  projectId() {
    return this.events.filter((e) => e.type === 'PROJECT.REGISTRATION.RECORDED').at(-1)?.payload?.project_id ?? null;
  }

  isolationViolation() {
    return this.isolationViolations.length > 0 ? `isolation violation: ${this.isolationViolations.join(' | ')}` : null;
  }

  /** Has the orchestrator's work reached an end? (For the runner's safety stop only.) */
  workEnded() {
    const wf = this.workflowId();
    if (!wf) return null;
    const inWf = (e) => e.payload?.workflow_id === wf || e.payload?.workflowId === wf;
    const check = this.events.findLast((e) => e.type === 'WORKFLOW.COMPLETION.CHECKED' && inWf(e));
    if (check?.payload?.verdict === 'all_done') return { how: 'all_done', at: check.recorded_at };
    // An end only counts while nothing restarted the run after it: Tamma auto-continues a failed
    // run (WORKFLOW.RUN.RESUMED, resumed_by tamma:auto-continue), and v0.1.48 tabby was stopped by
    // the kit 10 min after a FAILED that Tamma had already resumed (seq 1496 -> 1518).
    const idx = this.events.findLastIndex((e) => /^WORKFLOW\.RUN\.(FAILED|REJECTED|CANCELLED)$/.test(e.type) && inWf(e));
    if (idx < 0) return null;
    const end = this.events[idx];
    const later = this.events.slice(idx + 1).some((e) => inWf(e) && /^WORKFLOW\.(RUN\.(RESUMED|STARTED)|STAGE\.STARTED)$/.test(e.type));
    return later ? null : { how: end.type, at: end.recorded_at };
  }

  async stop() {
    this.stopped = true;
    if (this.client) {
      await this.pollOnce();
      this.client.close();
    }
  }
}
