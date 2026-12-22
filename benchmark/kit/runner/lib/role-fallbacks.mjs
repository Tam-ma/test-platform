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

const CODING_ROLES = new Set(['developer', 'implementer']);

/** Extract the resolved model name from a PROVIDER_RUN.ROLE.RESOLVED payload. */
export function resolvedModelOf(p) {
  return p?.actualModel || p?.resolvedModel || p?.launchedModel || p?.model || p?.requestedModel || null;
}

function reasonFor(resolved, failovers) {
  const p = resolved.payload || {};
  const model = resolvedModelOf(p) ?? 'unknown';
  const sameRole = failovers.filter((f) => (f.payload?.role ?? null) === p.role && (!f.payload?.workflowId || !p.workflowId || f.payload.workflowId === p.workflowId) && Number(f.seq) < Number(resolved.seq));
  const last = sameRole[sameRole.length - 1];
  if (last) {
    const f = last.payload || {};
    if (last.type === 'PROVIDER_FAILOVER.QUOTA.FELL_BACK') return `quota: ${f.fromAccountId}${f.fromModel ? `/${f.fromModel}` : ''} is out (window ${f.window ?? '?'}, resets ${iso(f.resetsAt) ?? '?'}), moved to position ${f.toPosition ?? '?'}`;
    return `${last.type.replace(/^PROVIDER_FAILOVER\./, '').toLowerCase()}: ${JSON.stringify(f).slice(0, 200)}`;
  }
  if (p.reviewer_independence) return `reviewer independence (${p.reviewer_independence}): the reviewer must not use the producer's provider`;
  if (p.fellBack) return `fell back to chain position ${p.rankPosition} (the app recorded no reason event)`;
  return `the role's chain starts at ${p.accountId}/${model} (position ${p.rankPosition}), not the chosen model`;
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
    const model = resolvedModelOf(p);
    if (p.accountId === chosen.account && model === chosen.model) continue;
    const reason = reasonFor(e, failovers);
    const key = [p.role, p.workRole, p.accountId, model ?? 'unknown', reason].join('|');
    const g = groups.get(key) ?? { role: p.role, work_role: p.workRole, ran_on: `${p.accountId}/${model ?? 'unknown'}`, chain_position: p.rankPosition, fell_back: Boolean(p.fellBack), reason, times: 0, first_at: e.recorded_at, workflows: [] };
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
    const on = `${p.accountId}/${resolvedModelOf(p) ?? 'unknown'}`;
    by[role] = by[role] || {};
    by[role][on] = (by[role][on] || 0) + 1;
  }
  return by;
}

const isKnownModel = (m) => Boolean(m && m !== 'undefined' && m !== 'unknown' && m !== '(account default)');

function resolveModelFromStage(stageModelsObj, role, account) {
  const entries = Object.keys(stageModelsObj?.[role] || {});
  const matches = new Set();
  for (const k of entries) {
    const slash = k.indexOf('/');
    if (slash < 0) continue;
    const acct = k.slice(0, slash);
    const mod = k.slice(slash + 1);
    if (acct === account && isKnownModel(mod)) matches.add(mod);
  }
  // Enrich only when there is a single unambiguous model for this account in stage_models.
  return matches.size === 1 ? [...matches][0] : null;
}

/**
 * Which account(s) and model(s) actually did the coding in a run (as distinct from the
 * orchestrator, which may be a different model when `--all-roles-model` is off).
 *
 * Reads coding roles (`developer`, legacy `implementer`) from `ai.by_role`, enriching
 * `(account default)` with `stage_models` only when unambiguous, and falling back to
 * `stage_models` only when `ai.by_role` is absent (never relabelling failed-only attempts as
 * completed turns). For setup 0 (single-agent CLI), reports the agent's own model.
 */
export function codingModels({ stageModels: stageModelsObj, ai, orchestrator, setup } = {}) {
  const orchModel = orchestrator?.model ?? null;
  if (setup?.id === 0) {
    const models = orchModel
      ? [{
          role: 'agent',
          account: orchestrator?.account ?? null,
          model: orchModel,
          turns: typeof ai?.totals?.turns === 'number' ? ai.totals.turns : null,
          seconds: typeof ai?.totals?.ai_seconds === 'number' ? ai.totals.ai_seconds : null,
        }]
      : [];
    return {
      models,
      summary: formatCodingList(models),
      same_as_orchestrator: models.length > 0 ? true : null,
      source: 'setup_0',
    };
  }

  const hasByRole = Array.isArray(ai?.by_role);
  if (hasByRole) {
    const byRole = ai.by_role.filter((r) => CODING_ROLES.has(r.role) && (Number(r.turns) || 0) > 0);
    if (byRole.length > 0) {
      const models = byRole
        .map((r) => {
          const model = isKnownModel(r.model) ? r.model : (resolveModelFromStage(stageModelsObj, r.role, r.account) ?? r.model ?? 'unknown');
          return {
            role: r.role,
            account: r.account ?? null,
            model,
            turns: Number(r.turns) || 0,
            seconds: typeof r.seconds === 'number' ? Number(r.seconds.toFixed(1)) : null,
          };
        })
        .sort((a, b) => (b.turns - a.turns) || ((b.seconds ?? 0) - (a.seconds ?? 0)));
      return {
        models,
        summary: formatCodingList(models),
        same_as_orchestrator: orchModel ? models.every((m) => m.model === orchModel) : null,
        source: 'ai.by_role',
      };
    }
    // ai.by_role was recorded and had 0 completed coding turns (e.g. run stopped before coding, or
    // every coding attempt failed): do not fall back to stage_models resolution counts.
    return { models: [], summary: 'none', same_as_orchestrator: null, source: 'none' };
  }

  const fromStage = [];
  for (const role of CODING_ROLES) {
    for (const [k, count] of Object.entries(stageModelsObj?.[role] || {})) {
      const slash = k.indexOf('/');
      const account = slash >= 0 ? k.slice(0, slash) : null;
      const model = slash >= 0 ? k.slice(slash + 1) : k;
      if (!isKnownModel(model)) continue;
      fromStage.push({ role, account, model, turns: null, resolutions: Number(count) || 0, seconds: null });
    }
  }
  if (fromStage.length > 0) {
    fromStage.sort((a, b) => (b.resolutions ?? 0) - (a.resolutions ?? 0));
    return {
      models: fromStage,
      summary: formatCodingList(fromStage),
      same_as_orchestrator: orchModel ? fromStage.every((m) => m.model === orchModel) : null,
      source: 'stage_models',
    };
  }

  return { models: [], summary: 'none', same_as_orchestrator: null, source: 'none' };
}

function formatCodingList(models) {
  if (!Array.isArray(models) || models.length === 0) return 'none';
  return models
    .map((m) => {
      const id = m.account ? `${m.account}/${m.model}` : String(m.model);
      if (typeof m.turns === 'number' && m.turns > 0) return `${id} (${m.turns}t)`;
      if (typeof m.resolutions === 'number' && m.resolutions > 0) return `${id} (${m.resolutions}x)`;
      return id;
    })
    .join(', ');
}

/** Short human-readable string for logs and summary tables. */
export function formatCodingModels(cm) {
  if (!cm) return '–';
  if (typeof cm === 'string') return cm;
  if (Array.isArray(cm.models)) return formatCodingList(cm.models);
  return cm.summary || '–';
}

/** Read `result.coding_models`, or derive it for older results files that lack the field. */
export function codingModelsFromResult(r) {
  if (r?.coding_models && Array.isArray(r.coding_models.models)) return r.coding_models;
  return codingModels({
    stageModels: r?.stage_models,
    ai: r?.ai,
    orchestrator: r?.orchestrator,
    setup: r?.setup,
  });
}

/** One short cell for a table: "reviewer -> codex/gpt-6.2-sol x4 (quota: ...)". */
export function fallbackCell(rf) {
  if (!rf) return '–';
  if (rf.all_on_chosen) return rf.roles_resolved ? 'none' : '–';
  return rf.fallbacks.map((f) => `${f.role} -> ${f.ran_on} x${f.times} (${f.reason})`).join('; ');
}
