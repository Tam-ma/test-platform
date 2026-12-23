// The first message of a run must be the task's request and nothing else. The gate reads the app's
// message box before anything that could send it, and stops the run when the text differs.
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

/** Actions that can send what is in the message box. */
const canSend = (name, args) => ['click', 'double_click'].includes(name) || (name === 'key' && /(^|\+)(return|enter)$/i.test(String(args?.key ?? '').trim()) && !/shift\+/i.test(String(args.key)));

/**
 * readComposer(): the box's whole text, null when the box is not on screen; throws when it is there
 * but cannot be read. `before` returns null (go on) or why the run must stop; `after` notes a send.
 */
export function createRequestGate({ request, readComposer, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let sent = !request;
  let ready = false;
  return {
    get sent() {
      return sent;
    },
    async before(name, args) {
      if (sent) return null;
      ready = false;
      // Typing on top of text that is already there would send both.
      const typing = name === 'type' && norm(args?.text).length > 0 && norm(request).startsWith(norm(args.text).slice(0, 40));
      if (!canSend(name, args) && !typing) return null;
      const text = await readComposer();
      if (text === null || norm(text) === '') return null;
      if (typing) return { reason: 'the message box already held text before the request was typed', difference: describeDifference(text, request) };
      if (!sameRequest(text, request)) return { reason: 'the message box does not hold exactly the request', difference: describeDifference(text, request) };
      ready = true;
      return null;
    },
    async after() {
      for (let i = 0; i < 8 && ready && !sent; i++) {
        const text = await readComposer().catch(() => undefined);
        if (text !== undefined && (text === null || !sameRequest(text, request))) sent = true;
        else await wait(250);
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
