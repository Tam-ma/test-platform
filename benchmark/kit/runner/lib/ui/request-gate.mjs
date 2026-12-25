// The first message of a run must be the task's request and nothing else. The gate reads the app's
// message box before anything that could send it, and stops the run when the text differs.
import fs from 'node:fs';
import crypto from 'node:crypto';

export const COMPOSER_ID = 'workflow-composer';
export const REQUEST_MISMATCH = 'request_mismatch';

const norm = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
/** Whether `text` is the request, apart from white space at its end (the app trims it). */
export const sameRequest = (text, request) => norm(text) === norm(request);

/** What differs, without the text itself: leftover text can be the task's hidden answer. */
export function describeDifference(text, request) {
  const a = norm(text);
  const b = norm(request);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const at = a.indexOf(b);
  return {
    chars: a.length,
    expected_chars: b.length,
    first_difference_at: i,
    ...(b && at >= 0 ? { extra_before: at, extra_after: a.length - at - b.length } : {}),
    sha256: crypto.createHash('sha256').update(a).digest('hex'),
  };
}

/**
 * What an action could do with the text in the message box: 'send' (it is there to send it), 'maybe'
 * (a click whose target the kit cannot name as the box itself, or a plain Return), or null.
 */
export function sendKind(name, args, targetText = '') {
  if (name === 'key') {
    const key = String(args?.key ?? '').trim();
    if (!/(^|\+)(return|enter)$/i.test(key) || /shift\+/i.test(key)) return null;
    return /(cmd|command|ctrl|control)\+/i.test(key) ? 'send' : 'maybe';
  }
  if (name !== 'click' && name !== 'double_click') return null;
  const t = args?.target ?? {};
  if (t.id === COMPOSER_ID || targetText.includes(`id=${COMPOSER_ID}`)) return null;
  return [t.label, t.label_contains].some((l) => /^send\b/i.test(String(l ?? ''))) || /^button (title=)?"Send\b/.test(targetText) ? 'send' : 'maybe';
}

/**
 * readComposer(): the box's whole text, null when the box is not on screen; throws when it is there
 * but cannot be read. targetText(target): the tree line of a ref, when known. isSent()/noteSent():
 * the run's own record that the request went out, which outlives this process (the person's session
 * can be resumed, with a new gate). `before` returns null (go on) or why not: with `stop` the run
 * ends (the text was about to be sent), without it only this action is refused and the person can
 * correct the text. Typing never sends, so it is always allowed.
 */
export function createRequestGate({ request, readComposer, targetText = () => '', isSent = () => false, noteSent = () => {}, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let sent = !request;
  let ready = false;
  const isOut = () => (sent ||= Boolean(isSent()));
  return {
    get sent() {
      return isOut();
    },
    async before(name, args) {
      ready = false;
      if (isOut()) return null;
      const kind = sendKind(name, args, targetText(args?.target));
      if (!kind) return null;
      const stop = kind === 'send';
      let text;
      for (let tries = 0; ; tries++) {
        try {
          text = await readComposer();
          break;
        } catch (e) {
          if (tries === 2) return { stop, reason: String(e.message || e), difference: null };
          await wait(1000);
        }
      }
      if (text === null || norm(text) === '') return null;
      if (!sameRequest(text, request)) return isOut() ? null : { stop, reason: 'the message box does not hold exactly the request', difference: describeDifference(text, request) };
      ready = true;
      return null;
    },
    async after() {
      for (let i = 0; i < 8 && ready && !sent; i++) {
        const text = await readComposer().catch(() => undefined);
        // Only an emptied box means it went out: one that is gone can be another view of the app.
        if (typeof text === 'string' && norm(text) === '') {
          sent = true;
          noteSent();
        } else await wait(250);
      }
    },
  };
}

/** The first message the app really received, checked against the request: null when it is right or not sent yet. */
export function submittedMismatch(events, request) {
  const first = events.find((e) => e.type === 'ORC.MESSAGE.SUBMITTED' && e.payload?.author === 'user');
  if (!first || typeof first.payload.text !== 'string' || sameRequest(first.payload.text, request)) return null;
  return { at: first.recorded_at, ...describeDifference(first.payload.text, request) };
}

/**
 * Turns the result into a setup problem (never a pass) when the kit stopped the run before sending,
 * or when what the app received was not the request. What the run had is kept next to it.
 */
export function markRequestMismatch(result, { finish = null, events = [], request }) {
  const stopped = finish?.[REQUEST_MISMATCH] ?? null;
  const received = submittedMismatch(events, request);
  if (!stopped && !received) return false;
  const why = received
    ? 'the message the app received was not exactly the request (text left over from another run, or typed wrongly)'
    : `stopped before the request was sent: ${stopped.reason}`;
  result.request_mismatch = received ? { received: true, ...received } : { received: false, ...stopped };
  markInvalid(result, why);
  return true;
}

/**
 * When the kit stops waiting: the whole time limit counts from the moment the request was sent, so
 * opening the app and adding the project take nothing from it. Before that, cfg.deadline_ms holds.
 */
export function runDeadline(cfg) {
  if (!cfg.limit_ms || !cfg.request_sent_file) return cfg.deadline_ms;
  let sent = NaN;
  try { sent = Date.parse(fs.readFileSync(cfg.request_sent_file, 'utf8')); } catch { /* not sent yet */ }
  return Number.isFinite(sent) ? sent + cfg.limit_ms : cfg.deadline_ms;
}

/** A result that must not be used: outcome `setup_problem`, no pass, with the reason; nothing is deleted. */
export function markInvalid(result, why) {
  if (result.outcome !== 'setup_problem') result.outcome_before_setup_check = result.outcome;
  result.end_reason_before_setup_check ??= result.end_reason ?? null;
  result.outcome = 'setup_problem';
  result.end_reason = `invalid: ${why}`;
  if (!(result.setup_problems ?? []).includes(why)) result.setup_problems = [...(result.setup_problems ?? []), why];
  if (result.kit_checks && result.kit_checks.pass !== false) {
    result.kit_checks.pass_before_setup_check = result.kit_checks.pass;
    result.kit_checks.pass = false;
  }
}
