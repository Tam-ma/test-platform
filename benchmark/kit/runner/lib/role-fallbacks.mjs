// Which roles in a Tamma run did not run on the chosen account and model, and why.
//
// Read from the app's events:
// - PROVIDER_RUN.ROLE.RESOLVED: the account and model each role actually started on, with
//   fellBack, rankPosition and reviewer_independence;
// - PROVIDER_FAILOVER.* (e.g. QUOTA.FELL_BACK: fromAccountId, toAccountId, window, resetsAt):
//   the app's own reason for moving a role down its chain.
//
// A role "fell back" when it ran on another account or model than the one chosen for the run
// (--orchestrator-account / --orchestrator-model; with --all-roles-model every role should start there).

const iso = (ms) => (typeof ms === 'number' ? new Date(ms).toISOString() : null);

function reasonFor(resolved, failovers) {
  const p = resolved.payload || {};
  const sameRole = failovers.filter((f) => (f.payload?.role ?? null) === p.role && (!f.payload?.workflowId || !p.workflowId || f.payload.workflowId === p.workflowId) && Number(f.seq) < Number(resolved.seq));
  const last = sameRole[sameRole.length - 1];
  if (last) {
    const f = last.payload || {};
    if (last.type === 'PROVIDER_FAILOVER.QUOTA.FELL_BACK') return `quota: ${f.fromAccountId}${f.fromModel ? `/${f.fromModel}` : ''} is out (window ${f.window ?? '?'}, resets ${iso(f.resetsAt) ?? '?'}), moved to position ${f.toPosition ?? '?'}`;
    return `${last.type.replace(/^PROVIDER_FAILOVER\./, '').toLowerCase()}: ${JSON.stringify(f).slice(0, 200)}`;
  }
  if (p.reviewer_independence) return `reviewer independence (${p.reviewer_independence}): the reviewer must not use the producer's provider`;
  if (p.fellBack) return `fell back to chain position ${p.rankPosition} (the app recorded no reason event)`;
  return `the role's chain starts at ${p.accountId}/${p.model} (position ${p.rankPosition}), not the chosen model`;
}

/**
 * @param {object[]} events the app's events (events.json)
 * @param {{account: string, model: string}} chosen the run's chosen account and model
 * @returns {{all_on_chosen: boolean, roles_resolved: number, fallbacks: object[]}}
 */
export function roleFallbacks(events, chosen) {
  const list = Array.isArray(events) ? events : events?.events || [];
  const failovers = list.filter((e) => /^PROVIDER_FAILOVER\.(?!CHAIN\.UPDATED|ROLES\.ACCOUNT_APPENDED|SELECT\.SUCCEEDED)/.test(e.type));
  const resolved = list.filter((e) => e.type === 'PROVIDER_RUN.ROLE.RESOLVED');
  const groups = new Map();
  for (const e of resolved) {
    const p = e.payload || {};
    if (p.accountId === chosen.account && p.model === chosen.model) continue;
    const reason = reasonFor(e, failovers);
    const key = [p.role, p.workRole, p.accountId, p.model, reason].join('|');
    const g = groups.get(key) ?? { role: p.role, work_role: p.workRole, ran_on: `${p.accountId}/${p.model}`, chain_position: p.rankPosition, fell_back: Boolean(p.fellBack), reason, times: 0, first_at: e.recorded_at, workflows: [] };
    g.times += 1;
    if (p.workflowId && !g.workflows.includes(p.workflowId)) g.workflows.push(p.workflowId);
    groups.set(key, g);
  }
  const fallbacks = [...groups.values()];
  return { chosen: `${chosen.account}/${chosen.model}`, roles_resolved: resolved.length, all_on_chosen: fallbacks.length === 0, fallbacks };
}

/** Every role -> the account/model it ran on, with counts (from PROVIDER_RUN.ROLE.RESOLVED). */
export function stageModels(events) {
  const list = Array.isArray(events) ? events : events?.events || [];
  const by = {};
  for (const e of list.filter((x) => x.type === 'PROVIDER_RUN.ROLE.RESOLVED')) {
    const p = e.payload || {};
    const role = p.role ?? '?';
    const on = `${p.accountId}/${p.model}`;
    by[role] = by[role] || {};
    by[role][on] = (by[role][on] || 0) + 1;
  }
  return by;
}

/** One short cell for a table: "reviewer -> codex/gpt-6.2-sol x4 (quota: ...)". */
export function fallbackCell(rf) {
  if (!rf) return '–';
  if (rf.all_on_chosen) return rf.roles_resolved ? 'none' : '–';
  return rf.fallbacks.map((f) => `${f.role} -> ${f.ran_on} x${f.times} (${f.reason})`).join('; ');
}
