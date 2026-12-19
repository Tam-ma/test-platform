// A run that ends `not_started` (the app never started the work) always says why, as a typed
// failure, never an empty `failures` list. The usual cause is the app's provider accounts being out
// of usage: the app then answers the request with "Your message was saved. Check your provider
// connection" and starts nothing. That becomes a `provider_quota` failure with each account's state.
import { mask } from './util.mjs';

const QUOTA_RE = /usage limit|out of usage|quota|rate.?limit|weekly limit|limit reached|\b429\b|check your provider connection|provider connection|credits? (exhausted|ran out)|insufficient (balance|credit)/i;

const clip = (s, n = 600) => mask(String(s ?? '').replace(/https?:\/\/\S+/g, '<link>').replace(/\s+/g, ' ').trim()).slice(0, n);

const isoOrNull = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(String(v ?? ''));
  return v != null && Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** Each app account's usage state after the run (from plan_usage_after), for the failure record. */
export function accountStates(planUsage = []) {
  return (planUsage || []).map((u) => ({
    account: u.account,
    status: u.status ?? null,
    used_pct: typeof u.live_pct === 'number' ? u.live_pct : null,
    resets_at: isoOrNull(u.resets_at),
    ...(u.error ? { error: clip(u.error, 200) } : {}),
  }));
}

const isOut = (a) => a.status === 'exhausted' || (typeof a.used_pct === 'number' && a.used_pct >= 100);

/** Texts the app and the person left that can say why nothing started. */
function evidence({ events = [], person = null }) {
  const texts = [];
  for (const e of events) {
    const t = String(e?.type ?? '');
    if (t === 'PROVIDER_FAILOVER.CHAIN.EXHAUSTED') texts.push({ from: 'app', kind: 'chain_exhausted', text: `${e.payload?.chainId ?? ''}: ${e.payload?.detail ?? ''}` });
    else if (/^ORC\.MESSAGE/.test(t) && e.payload?.author && e.payload.author !== 'user') texts.push({ from: 'app', kind: 'message', text: e.payload?.text ?? e.payload?.content ?? '' });
    else if (/ERROR|FAILED|QUOTA/.test(t)) texts.push({ from: 'app', kind: t, text: e.payload?.detail ?? e.payload?.message ?? e.payload?.error ?? '' });
  }
  if (person?.finish?.summary) texts.push({ from: 'person', kind: 'finish', text: person.finish.summary });
  const last = person?.sessions?.at?.(-1)?.last_text;
  if (last) texts.push({ from: 'person', kind: 'last_text', text: last });
  return texts.filter((x) => String(x.text).trim());
}

/**
 * The typed failure for a `not_started` run, or null when the run already has a failure that says
 * why. `result` is the run result so far; `events` the app's event log; `person` the person agent's
 * record. A quota failure is added when the accounts or the texts show one, even next to other
 * failures (it is the cause a reader needs); otherwise a plain `not_started` failure is added only
 * when there is none.
 */
export function notStartedFailure(result, { events = [], person = null, at = new Date().toISOString() } = {}) {
  if (result?.outcome !== 'not_started') return null;
  const failures = result.failures || [];
  if (failures.some((f) => f.stage === 'quota' || f.stage === 'person_quota' || f.stage === 'provider_quota')) return null;
  const accounts = accountStates(result.plan_usage_after);
  const texts = evidence({ events, person });
  const quotaTexts = texts.filter((x) => x.kind === 'chain_exhausted' || QUOTA_RE.test(String(x.text)));
  const out = accounts.filter(isOut);
  if (out.length || quotaTexts.length) {
    const said = quotaTexts.slice(0, 3).map((x) => `${x.from}: ${clip(x.text, 300)}`).join(' | ');
    return {
      stage: 'provider_quota',
      reason: out.length
        ? `the app never started the work: its provider account${out.length > 1 ? 's' : ''} ${out.map((a) => `"${a.account}"`).join(', ')} ${out.length > 1 ? 'are' : 'is'} out of usage`
        : 'the app never started the work: it reported its provider accounts as out of usage or unreachable',
      detail: clip(said || accounts.map((a) => `${a.account}: ${a.status ?? '?'}${a.used_pct != null ? ` ${a.used_pct}%` : ''}${a.resets_at ? `, resets ${a.resets_at}` : ''}`).join('; '), 2000),
      accounts,
      at,
    };
  }
  if (failures.length) return null;
  const why = texts.slice(-2).map((x) => `${x.from}: ${clip(x.text, 400)}`).join(' | ');
  return {
    stage: 'not_started',
    reason: 'the app never started the work, and the run recorded no other cause',
    detail: why || 'no message from the app or the person',
    accounts,
    at,
  };
}
