// Puts a fresh data folder into the state a run starts from. Nothing here makes an AI call.
//
// The benchmark changes exactly two things inside the app:
//   1. the automation level (config/policy.json), and
//   2. the orchestrator's model (config/roles.json).
// Everything else is the app's own: the accounts and the per-role model ranking are replayed
// from a snapshot of the person's own app (config/ranking.json), and the app picks every
// sub-agent from that ranking by role, as it does for any user.
import crypto from 'node:crypto';
import { expandHome } from './app.mjs';
import fs from 'node:fs';
import { BENCH_ROOT, mask } from './util.mjs';

// The roles the app routes by (apps/desktop settings-routing.ts ROUTING_ROLE, plus the two it
// adds). The Settings names are in brackets.
export const APP_ROLES = [
  ['orchestrator', 'chat'],
  ['researcher', 'research'],
  ['analyst', 'clarity'],
  ['planner', 'planning'],
  ['architect', 'planning'],
  ['tester', 'testing'],
  ['implementer', 'coding'],
  ['reviewer', 'review'],
  ['debugger', 'debug'],
  ['tech-writer', 'docs'],
  ['ux-designer', 'design'],
  ['triager', 'clarity'],
];

/** Apply command-line overrides to the roles file. */
export function resolveRoles(roles, args = {}) {
  const r = JSON.parse(JSON.stringify(roles));
  if (args['orchestrator-model']) r.orchestrator.model = args['orchestrator-model'];
  if (args['orchestrator-account']) r.orchestrator.account = args['orchestrator-account'];
  // A dry run starts no judge: its sign-in folder (a ${BENCH_...} variable) need not be set.
  if (!args['dry-run']) {
    for (const j of r.judges || []) {
      for (const k of Object.keys(j.env || {})) j.env[k] = expandHome(j.env[k]);
    }
  }
  return r;
}

/** The id that proves two runs started from the same ranking. */
export function rankingId(ranking) {
  return crypto.createHash('sha256').update(JSON.stringify({ accounts: ranking.accounts, chains: ranking.chains, tiers: ranking.tiers || {} })).digest('hex').slice(0, 12);
}

/**
 * @param fixture  dry run only: stand-in programs for the accounts
 * @returns a record of what was configured and what the app answered, for the results file
 */
export async function configure(client, { roles, ranking, policy, projectDir, fixture = null, unattended = null, acceptPartialRanking = false, appVersion = null, allRolesModel = false }) {
  const record = { accounts: [], ranking: null, role_picks: [], confounds: [], problems: [] };

  // 1. automation level and tutorial: set before this by `tamma unattended automation-level`
  //    and `tamma unattended tutorial --complete` (setups.mjs unattendedSetup). Read back here.
  const tut = await client.tryCall('governance.tutorial.status', {});
  record.tutorial = tut.ok ? { completed: tut.result.completed, version: tut.result.version, by: 'tamma unattended tutorial --complete' } : { error: tut.error };
  if (!tut.ok || tut.result.completed !== true) record.problems.push(`the automation tutorial is not finished: ${tut.ok ? JSON.stringify(tut.result).slice(0, 200) : tut.error}`);
  else record.confounds.push(`The benchmark finished the app's automation tutorial (version ${tut.result.version}) at level ${policy.automation_level} with \`tamma unattended tutorial --complete\`, as the person has in their own app.`);
  const dial = await client.call('governance.dial.get', {});
  record.automation_level = dial.value;
  if (dial.value !== policy.automation_level) record.problems.push(`automation level is ${dial.value}, wanted ${policy.automation_level}`);

  // 2. the accounts of the ranking, as they are in the person's own app
  record.ranking = { id: rankingId(ranking), taken_at: ranking.taken_at ?? null, taken_from: ranking.taken_from ?? null, saved_orders: (ranking.chains || []).length, accounts: ranking.accounts, chains: ranking.chains, tiers: ranking.tiers || {} };
  if (!ranking.accounts.some((a) => a.account === roles.orchestrator.account)) {
    record.problems.push(`the orchestrator account "${roles.orchestrator.account}" is not in the ranking snapshot (accounts: ${ranking.accounts.map((a) => a.account).join(', ')})`);
    return record;
  }
  // Read the kinds of work before any account exists (with an account, this call seals the folder).
  const rolesBefore = await client.tryCall('provider.roles.get', {});

  // v0.1.22: the first program the daemon starts seals the folder and closes unattended setup
  // for good, and the ranking can only be saved while setup is open. Registering a Codex,
  // OpenCode or ACP (e.g. Kimi) account starts its program at once (seen 2026-12-03); an
  // Antigravity or Claude account does not, and an account's sign-in check always does. So:
  // register the accounts that do not seal, save the ranking, then register the others and
  // check every account. The others are then in no saved order (recorded below).
  // v0.1.24 (tamma-desktop #246 / #253): registering these accounts no longer seals the folder
  // (probes/probe-codex-orch.mjs: chat -> codex/<model> is accepted after registering Codex), so
  // every account is registered before the ranking and all of them are in the saved order.
  const vp = String(appVersion ?? '0').split('.').map((x) => Number.parseInt(x, 10) || 0);
  const sealingApp = !appVersion || vp[0] === 0 && (vp[1] < 1 || (vp[1] === 1 && vp[2] < 24));
  const sealsOnRegister = (driver) => sealingApp && /^(codex|opencode|acpRegistry:)/.test(String(driver));
  const late = ranking.accounts.filter((a) => sealsOnRegister(a.driver));
  const registered = [];
  const registerAccount = async (acct) => {
    const custom = acct.account_home && typeof acct.account_home === 'object' ? expandHome(String(acct.account_home.custom).replace('{BENCH_ROOT}', BENCH_ROOT)) : null;
    if (custom && fixture) fs.mkdirSync(custom, { recursive: true });
    const home = custom ? { custom } : acct.account_home || 'system';
    const spec = { instance_id: acct.account, driver: acct.driver, account_home: home, models: acct.models || [], enabled: acct.enabled !== false };
    if (fixture) spec.config = fixture.configFor(acct);
    else if (acct.binary) spec.config = { binary: expandHome(acct.binary) };
    const reg = await client.tryCall('provider.account.register', spec);
    if (!reg.ok) {
      record.problems.push(`the app refused to add account "${acct.account}": ${reg.error}`);
      record.accounts.push({ account: acct.account, driver: acct.driver, refused: reg.error });
      return;
    }
    registered.push({ acct, reg });
  };
  for (const acct of ranking.accounts.filter((x) => !late.includes(x))) await registerAccount(acct);
  if (record.accounts.some((a) => a.refused)) return record;

  // 3-4. the ranking: the orchestrator's model, and either the saved per-role orders from
  //      config/ranking.json ("chains") or the app's suggested order for every other kind of work.
  //      Everything here must happen while unattended setup is open. `provider.roles.set` accepts
  //      `{ role, entries: [{ instance_id, model }] }` during unattended setup (tammad
  //      ipc/governance.rs), so saved per-role orders with explicit model IDs replay directly.
  const WORK_ROLE_ALIAS = {
    chat: 'chat',
    orchestrator: 'chat',
    orc: 'chat',
    developer: 'developer',
    implementer: 'developer',
    coder: 'developer',
    debugger: 'developer',
    repairer: 'developer',
    devops: 'developer',
    tester: 'tester',
    qa: 'tester',
    architect: 'architect',
    planner: 'architect',
    reviewer: 'reviewer',
    security: 'reviewer',
    writer: 'writer',
    'tech-writer': 'writer',
    tech_writer: 'writer',
    ux_designer: 'ux_designer',
    'ux-designer': 'ux_designer',
    lead: 'lead',
    researcher: 'lead',
    analyst: 'lead',
    triager: 'lead',
  };
  const savedChains = Array.isArray(ranking.chains) ? ranking.chains : [];
  const registeredIds = new Set(registered.map(({ acct }) => acct.account));
  const savedByWorkRole = new Map();
  for (const chain of savedChains) {
    const rawRole = String(chain?.scope?.role || (typeof chain?.id === 'string' && chain.id.startsWith('desktop-') ? chain.id.slice('desktop-'.length) : '')).trim().toLowerCase();
    const workRole = WORK_ROLE_ALIAS[rawRole];
    if (!workRole || savedByWorkRole.has(workRole)) continue;
    const entries = (chain.entries || [])
      .filter((e) => e && typeof e.instance_id === 'string' && registeredIds.has(e.instance_id))
      .map((e) => ({ instance_id: e.instance_id, model: typeof e.model === 'string' ? e.model : '' }));
    if (entries.length) savedByWorkRole.set(workRole, entries);
  }
  const usingSavedChains = !allRolesModel && savedByWorkRole.size > 0;
  record.roles_ranking = {
    source: usingSavedChains ? 'ranking_chains' : 'app_suggested',
    how: usingSavedChains
      ? 'provider.roles.set (replayed per-role orders with explicit models from config/ranking.json)'
      : 'provider.roles.set (the call `tamma unattended ranking --accept-suggested` sends; the command itself is refused in v0.1.22, see configure.mjs)',
    suggested: null,
    saved_by_benchmark: [],
  };
  if (!rolesBefore.ok) {
    record.problems.push(`could not read the app's roles (provider.roles.get): ${rolesBefore.error}`);
    return record;
  }
  const DRIVER_RANK = (d) => (/^claude/i.test(d) ? 0 : /^codex$/i.test(d) ? 1 : /^gemini$/i.test(d) ? 2 : 3);
  const pool = registered.filter(({ acct }) => (acct.billing ?? 'subscription') === 'subscription' && acct.enabled !== false);
  const suggested = pool
    .map(({ acct }, i) => ({ acct, i }))
    .sort((x, y) => {
      const px = x.acct.account === roles.orchestrator.account ? 0 : 1;
      const py = y.acct.account === roles.orchestrator.account ? 0 : 1;
      return px - py || DRIVER_RANK(x.acct.driver) - DRIVER_RANK(y.acct.driver) || x.i - y.i || x.acct.account.toLowerCase().localeCompare(y.acct.account.toLowerCase());
    })
    .map(({ acct }) => ({ instance_id: acct.account, model: acct.fallback_model ?? '' })); // blank: the account's own default model
  record.roles_ranking.suggested = suggested.map((e) => ({ account: e.instance_id, model: e.model || '(account default)' }));
  const orchestratorRole = (rolesBefore.result.roles || []).find((r) => r.id === 'chat') ? 'chat' : 'orchestrator';
  // --all-roles-model: every kind of work starts on the orchestrator's account and model (the
  // weaker-model runs: the whole of Tamma on that model, as the plain-agent baselines are), with
  // the app's suggested order after it as the fallback. Without it, the chat role is pinned to
  // roles.orchestrator and every other role uses its saved order from config/ranking.json (if
  // present) or the app's suggested order.
  const pinned = { instance_id: roles.orchestrator.account, model: roles.orchestrator.model };
  const stageEntries = allRolesModel ? [pinned, ...suggested.filter((e) => e.instance_id !== pinned.instance_id)] : suggested;
  const setRoles = (rolesBefore.result.roles || []).map((r) => ({
    role: r.id,
    entries: r.id === orchestratorRole ? [pinned] : (usingSavedChains && savedByWorkRole.get(r.id)) || stageEntries,
  }));
  record.all_roles_model = allRolesModel ? `${pinned.instance_id}/${pinned.model} first for every kind of work` : false;
  const set = await client.tryCall('provider.roles.set', { roles: setRoles, ...(rolesBefore.result.revision !== undefined ? { expected_revision: rolesBefore.result.revision } : {}) });
  if (!set.ok) record.problems.push(`could not save the ranking (provider.roles.set): ${set.error}`);
  else {
    record.roles_ranking.saved_by_benchmark = setRoles.map((r) => r.role);
    if (usingSavedChains) {
      record.roles_ranking.replayed_chains = setRoles.map((r) => ({
        role: r.role,
        order: r.entries.map((e) => `${e.instance_id}/${e.model || '(account default)'}`),
      }));
    } else {
      record.confounds.push(`No saved ranking in the snapshot; the benchmark saved the app's suggested order (${suggested.map((e) => e.instance_id).join(' > ')}) for every kind of work, as a person pressing "Use the suggested order" would, and the orchestrator's model for the chat role.`);
    }
  }
  record.orchestrator_pin = { account: roles.orchestrator.account, model: roles.orchestrator.model, role: orchestratorRole, order_id: 'desktop-orchestrator', switching: 'one entry: no other account or model to switch to', how: 'provider.roles.set (the Roles page shape)' };
  if (unattended) {
    // The folder must still be open here; this records that it was (and proves the order).
    const st = unattended('automation-level', [String(policy.automation_level)]);
    record.roles_ranking.setup_still_open = st.ok;
    if (!st.ok) record.problems.push(`unattended setup closed before the ranking was saved: ${st.output}`);
  }

  // 4a. the accounts whose registration seals the folder, now that the ranking is saved
  for (const acct of late) await registerAccount(acct);
  if (record.accounts.some((a) => a.refused)) return record;
  record.ranking_left_out = late.map((a) => a.account);
  if (late.length) {
    const why = `Accounts ${late.map((a) => a.account).join(', ')} are in no saved order: in v0.1.22 registering a ${[...new Set(late.map((a) => a.driver))].join(' / ')} account seals an unattended data folder, so the ranking had to be saved before they were added. The app routes no work to them; the person's own app would rank them.`;
    record.confounds.push(why);
    if (!acceptPartialRanking) record.problems.push(`${why} Pass --accept-partial-ranking to run anyway.`);
  }

  // 4b. each account's sign-in check (it starts programs, so the folder is sealed after it)
  for (const { acct, reg } of registered) {
    const check = await client.tryCall('provider.account.setup.check', { instance_id: acct.account }, { timeoutMs: 90000 });
    const c = check.ok ? check.result : {};
    record.accounts.push({
      account: acct.account,
      driver: reg.result.driver,
      vendor: reg.result.vendor,
      billing: reg.result.billing,
      account_folder: mask(String(reg.result.account_folder ?? '')),
      models_listed: reg.result.models || [],
      program: fixture ? 'dry-run stand-in' : mask(String(c.binary?.program ?? '')),
      program_version: fixture ? null : (c.binary?.version ?? null),
      signed_in: fixture ? 'stand-in' : (c.auth?.state ?? (check.ok ? null : `check failed: ${check.error}`)),
      ready: fixture ? true : (c.ready ?? null),
    });
  }
  const orchestratorAccount = record.accounts.find((a) => a.account === roles.orchestrator.account);
  if (orchestratorAccount.ready !== true) record.problems.push(`the orchestrator account "${orchestratorAccount.account}" is not ready: ${orchestratorAccount.signed_in}`);
  for (const a of record.accounts) {
    if (a.account !== orchestratorAccount.account && a.ready !== true) {
      // Not a reason to stop: the app itself skips accounts that are not signed in.
      record.confounds.push(`Account "${a.account}" in the ranking is not ready (${a.signed_in}); the app will skip it.`);
    }
  }

  const after = await client.tryCall('provider.roles.get', {});
  if (after.ok) {
    record.roles_ranking.suggested_by_app_after = (after.result.suggested || []).map((e) => e.instance_id);
    const ours = record.roles_ranking.suggested.map((e) => e.account);
    const theirs = record.roles_ranking.suggested_by_app_after.filter((a) => !(record.ranking_left_out || []).includes(a));
    record.roles_ranking.matches_app = JSON.stringify(ours.filter((a) => theirs.includes(a))) === JSON.stringify(theirs);
    if (!usingSavedChains && !record.roles_ranking.matches_app) record.confounds.push(`The order the kit saved (${ours.join(' > ')}) differs from the app's own suggestion read afterwards (${record.roles_ranking.suggested_by_app_after.join(' > ')}).`);
    record.roles_ranking.after = (after.result.roles || []).map((r) => ({ role: r.id, saved: r.saved, order: (r.entries || []).map((e) => `${e.instance_id}/${e.model || '(account default)'}`) }));
    const missing = record.roles_ranking.after.filter((r) => !r.saved).map((r) => r.role);
    if (missing.length) record.problems.push(`the app still has no ranking for: ${missing.join(', ')} (work would be refused with ROLES.NEEDS_RANKING)`);
  }

  // 5. the project
  const project = await client.call('project.add', { path: projectDir });
  record.project_id = project.project_id;
  if (project.git_identity_warning) record.problems.push(`project: ${project.git_identity_warning}`);
  if (policy.preset_project_commands?.enabled) {
    // config.set_local needs the Desktop session in v0.1.22; there is no unattended command.
    record.problems.push('policy.preset_project_commands is on, but v0.1.22 lets only Tamma Desktop write project.test_command / lint_command (config.set_local); turn it off');
    record.preset_commands = null;
  } else {
    record.preset_commands = null;
  }

  // 6. ask the app, role by role, what its ranking resolves to right now. This is the app's own
  //    answer (provider.routing.simulate), recorded so that runs can be compared.
  for (const [role, settingsName] of APP_ROLES) {
    const sim = await client.tryCall('provider.routing.simulate', { role, project_id: project.project_id, workflow_id: `bench-preflight-${role}` });
    const s = sim.ok ? sim.result : null;
    record.role_picks.push({
      role,
      settings_name: settingsName,
      order_used: s?.chain_id ?? null,
      first_choice: s?.selected ? { account: s.selected.instance_id, model: s.selected.model || '(account default)' } : null,
      ranking: (s?.decisions || []).map((d) => ({ account: d.instance_id, model: d.model || '(account default)', eligible: d.eligible, excluded_because: d.exclusions || [] })),
      error: sim.ok ? null : sim.error,
    });
  }
  const orc = record.role_picks.find((r) => r.role === 'orchestrator');
  if (!orc?.first_choice || orc.first_choice.account !== roles.orchestrator.account || orc.first_choice.model !== roles.orchestrator.model) {
    record.problems.push(`the app would not run the orchestrator on ${roles.orchestrator.account}/${roles.orchestrator.model} (it selected ${orc?.first_choice ? `${orc.first_choice.account}/${orc.first_choice.model}` : orc?.error})`);
  }
  record.roles_ranking.primary_fallbacks = record.role_picks
    .filter((p) => p.ranking?.length && !p.ranking[0].eligible)
    .map((p) => ({
      role: p.role,
      primary: `${p.ranking[0].account}/${p.ranking[0].model}`,
      excluded_because: p.ranking[0].excluded_because,
      selected: p.first_choice ? `${p.first_choice.account}/${p.first_choice.model}` : null,
    }));
  // The app's review step needs an account other than the author's. With one account it fails.
  const usable = record.accounts.filter((a) => a.ready === true);
  if (usable.length < 2) {
    record.confounds.push('Only one account is ready. The app needs a second account to review work and fails its review step without one (workflow.review.no_second_account).');
  }
  return record;
}

