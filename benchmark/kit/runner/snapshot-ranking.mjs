#!/usr/bin/env node
// Copies the person's own account list and "Models for each task" ranking out of their Tamma
// Desktop data folder into config/ranking.json, so every benchmark run can start from exactly
// that ranking. Read-only: it reads one file and changes nothing in the data folder.
//
//   node runner/snapshot-ranking.mjs                 # from ~/.tamma
//   node runner/snapshot-ranking.mjs --from <data folder> --out config/ranking.json
//
// The ranking is the INPUT the app routes by: the accounts it knows, and the per-role orders the
// person saved in Settings (none saved = the app's automatic order). Which account and model the
// app then picks for each role is asked from the app itself before every run and recorded.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KIT_DIR, parseArgs, writeJson } from './lib/util.mjs';

const args = parseArgs(process.argv.slice(2));
const from = path.resolve(args.from || path.join(os.homedir(), '.tamma'));
const out = path.resolve(args.out || path.join(KIT_DIR, 'config', 'ranking.json'));
const stateFile = path.join(from, 'providers', 'state.json');
if (!fs.existsSync(stateFile)) {
  console.error(`no ${stateFile}: is ${from} a Tamma Desktop data folder?`);
  process.exit(2);
}
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const instances = Object.values(state.registry?.instances || {});
const home = os.homedir();
// A sign-in folder named by a BENCH_*HOME* variable in local.env is written as `${NAME}`: the
// tracked config never holds a personal path.
const homeVars = Object.entries(process.env).filter(([k, v]) => /^BENCH_\w*HOME\w*$/.test(k) && v).map(([k, v]) => [k, v.replace(/^~(?=\/)/, home)]);
const tilde = (p) => {
  if (typeof p !== 'string') return p;
  const named = homeVars.find(([, v]) => path.resolve(v) === path.resolve(p));
  if (named) return `\${${named[0]}}`;
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
};

const accounts = [];
const skipped = [];
for (const a of instances) {
  if (a.state !== 'active' || a.removed_at_ms) {
    skipped.push({ account: a.instance_id, why: `state ${a.state}` });
    continue;
  }
  if (a.credential || (a.env && Object.keys(a.env).length)) {
    // API keys and custom environment are not copied anywhere.
    skipped.push({ account: a.instance_id, why: 'uses a stored credential or custom environment, which the snapshot does not copy' });
    continue;
  }
  if (a.account_home === 'isolated') {
    skipped.push({ account: a.instance_id, why: "its sign-in lives inside the app's own data folder ('Separate account'), so a fresh data folder cannot reuse it" });
    continue;
  }
  accounts.push({
    account: a.instance_id,
    driver: a.driver,
    account_home: typeof a.account_home === 'object' && a.account_home?.custom ? { custom: tilde(a.account_home.custom) } : a.account_home || 'system',
    enabled: a.enabled !== false,
    billing: a.billing || 'subscription',
    models: [...(a.models || []), ...(a.custom_models || [])],
    ...(a.config?.binary ? { binary: tilde(a.config.binary) } : {}),
  });
}
accounts.sort((x, y) => x.account.localeCompare(y.account));

const chains = Object.values(state.chains?.chains || {})
  .map((c) => ({ id: c.id, scope: c.scope || {}, entries: (c.entries || []).map((e) => ({ instance_id: e.instance_id, model: e.model, ...(e.tier ? { tier: e.tier } : {}), ...(e.allow_roles?.length ? { allow_roles: e.allow_roles } : {}), ...(e.deny_roles?.length ? { deny_roles: e.deny_roles } : {}) })), policy: c.policy || undefined }))
  .sort((x, y) => x.id.localeCompare(y.id));
const tiers = state.chains?.tiers || {};

const body = { accounts, chains, tiers };
const ranking = {
  _about: 'Snapshot of the accounts and per-role model ranking that every benchmark run starts from. Identical for all six setups. Made by runner/snapshot-ranking.mjs; re-run it (or edit this file) to change the ranking, then re-run every setup that should be compared.',
  ranking_id: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 12),
  taken_at: new Date().toISOString(),
  taken_from: tilde(from),
  saved_orders: chains.length,
  note: chains.length === 0 ? 'No per-role order has been saved in Settings ("Models for each task"). The app then uses its automatic order: every signed-in account, sorted by account id, each with its own default model.' : `${chains.length} saved order(s).`,
  ...body,
  not_copied: skipped,
};
writeJson(out, ranking);
console.log(`ranking ${ranking.ranking_id}: ${accounts.length} account(s) [${accounts.map((a) => a.account).join(', ')}], ${chains.length} saved order(s) -> ${out}`);
for (const s of skipped) console.log(`  not copied: ${s.account} — ${s.why}`);
