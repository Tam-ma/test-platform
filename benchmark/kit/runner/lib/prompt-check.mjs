// Can this build of the app load the role prompts it plans with? Newer builds download them from the
// flow store. A build that cannot read the store's index starts, answers, and fails at the planning
// step. This asks the build's own daemon, on an empty data folder, before any AI usage.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DaemonClient, startDaemon, stopDaemon } from './daemon.mjs';
import { readJson, sleep } from './util.mjs';

// 0.1.71 writes a key as roles/<role>/<action>; the store's index and earlier builds as <role>/<action>.
const keyOf = (p) => p?.key?.replace(/^roles\//, '') ?? (p?.role && p?.action ? `${p.role}/${p.action}` : null);

/**
 * `answer`: the daemon's `config.prompts`; `indexKeys`: the prompts the downloaded index lists;
 * `taken`: those whose saved copy is right. 0.1.71 does not list every prompt it took (none of the
 * roles orchestrator and reviewer), and lists the ones it refused.
 */
export function promptProblems(answer, indexKeys = [], taken = []) {
  const refused = new Set((answer?.refused ?? []).map((k) => String(k?.key ?? k).replace(/^roles\//, '')));
  // `fallback`: another prompt answers for it.
  const have = new Set((answer?.prompts ?? []).filter((p) => !p?.fallback).map(keyOf).filter((k) => k && !refused.has(k)));
  const wire = (role) => (answer?.wire_roles ?? []).find((w) => w.role === role)?.wire_role ?? role;
  const steps = answer?.stages ?? [];
  const without = steps.filter((s) => !have.has(`${s.role}/${s.action}`) && !have.has(`${wire(s.role)}/${s.action}`)).map((s) => `${s.role}/${s.action}`);
  const saved = new Set(taken);
  const unread = indexKeys.filter((k) => refused.has(k) || !(have.has(k) || saved.has(k)));
  const problems = [];
  if (!have.size) problems.push('the app has no role prompts');
  if (without.length) problems.push(`${without.length} of ${steps.length} steps have no prompt, for example ${without.slice(0, 3).join(', ')}`);
  if (unread.length) problems.push(`the app did not take ${unread.length} of the ${indexKeys.length} prompts the store lists`);
  return problems;
}

/**
 * The store's index the app saved under `home`: its number, the prompts it lists, and which of them
 * the app has taken (its own saved copy has the listed sha256).
 */
export function savedIndex(home) {
  const dir = path.join(home, 'flows');
  for (const d of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    try {
      // A signed envelope: the index itself is base64 in `payload`.
      const { payload } = readJson(path.join(dir, d, 'index.json'));
      const { prompts, seq } = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
      if (!prompts) continue;
      const taken = Object.keys(prompts).filter((key) => {
        try {
          return crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, d, prompts[key].path ?? `prompts/${key}.md`))).digest('hex') === prompts[key].sha256;
        } catch {
          return false;
        }
      });
      return { seq: seq ?? null, keys: Object.keys(prompts), taken };
    } catch {
      // not there yet, or half written
    }
  }
  return { seq: null, keys: [], taken: [] };
}

/** The whole of `config.prompts`: 0.1.71 answers in pages when the list is long. */
async function listPrompts(client, tries = 3) {
  const first = await client.tryCall('config.prompts', {});
  if (!first.ok) return first;
  const prompts = [...(first.result.prompts ?? [])];
  for (let after = first.result.next_after; after;) {
    const page = await client.tryCall('config.prompts', { after });
    if (!page.ok) return page;
    // The store changed meanwhile: what the first page says is refused or downloading is out of date.
    if (page.result.seq !== first.result.seq) return tries > 1 ? listPrompts(client, tries - 1) : { ok: false, error: 'the store kept changing while it was listed' };
    prompts.push(...(page.result.prompts ?? []));
    if (page.result.next_after === after) return { ok: false, error: `the list of prompts does not go on after ${after}` };
    after = page.result.next_after;
  }
  return { ok: true, result: { ...first.result, prompts } };
}

/**
 * Waits until the daemon on `home` has every prompt the store lists, and says what is missing if it
 * does not get there. `seconds`: how long that took (a new data folder downloads about 50 s).
 */
export async function waitForPrompts({ client, home, waitMs = 240000, stalledMs = 90000, everyMs = 1000 }) {
  const from = Date.now();
  const done = (r) => ({ ...r, seconds: Number(((Date.now() - from) / 1000).toFixed(1)) });
  let last = -1;
  let changedAt = from;
  let head = null; // the steps the build plans with, from an answer small enough to come through
  for (;;) {
    let r = await listPrompts(client);
    if (r.ok) head = r.result;
    else if (/frame ceiling/.test(r.error)) {
      // With most prompts loaded, 0.1.70's list is larger than one answer may be: count its saved copies.
      const index = savedIndex(home);
      r = { ok: true, result: { source: 'r2_store', seq: index.seq, stages: head?.stages ?? [], wire_roles: head?.wire_roles ?? [], prompts: index.taken.map((key) => ({ key })) } };
    }
    if (!r.ok) return done({ ok: false, problems: [`the app did not list its prompts: ${r.error}`] });
    const prompts = (r.result.prompts ?? []).length;
    // Builds before the store carry their prompts and name no store.
    if (r.result.source !== 'r2_store') return done({ ok: prompts > 0, source: 'built in', prompts, problems: prompts ? [] : ['the app has no role prompts'] });
    const { keys: listed, taken } = savedIndex(home);
    const problems = promptProblems(r.result, listed, taken);
    if (!listed.length) problems.unshift('the flow store index was not downloaded');
    if (!(r.result.stages ?? []).length) problems.push('the app did not say which steps it plans with');
    if (Array.isArray(r.result.downloading) ? r.result.downloading.length : r.result.downloading) problems.push('the prompts were still downloading');
    const got = prompts + listed.length + taken.length;
    if (got !== last) [last, changedAt] = [got, Date.now()];
    // Nothing new for a while with the index already here: more waiting will not help. (One request
    // may take 30 s, and the app tries a failed download again after about 60 s.)
    if (!problems.length || Date.now() - from > waitMs || (listed.length && Date.now() - changedAt > stalledMs)) {
      return done({ ok: !problems.length, source: 'flow store', seq: r.result.seq ?? null, prompts, listed: listed.length, steps: (r.result.stages ?? []).length, problems });
    }
    await sleep(everyMs);
  }
}

/** Starts the build's daemon on `home` (new) and checks that every step's prompt loads. */
export async function checkPrompts({ tammad, home, logFile, env }) {
  const own = await startDaemon({ tammadBin: tammad, home, logFile, env, sandbox: false });
  let client = null;
  try {
    client = await DaemonClient.connect(home);
    return await waitForPrompts({ client, home });
  } finally {
    await stopDaemon(own, client);
  }
}
