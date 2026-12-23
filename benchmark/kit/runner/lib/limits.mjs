// The two time limits of a task (owner, 2026-12-04).
//
// The product works on a task until it is done and never stops by itself. So the kit has:
//   - an on-time limit: work that takes longer than this is a failure for being too slow, even
//     when the result is correct. The kit keeps waiting, to learn whether and when it finishes.
//   - a ceiling: the hard cut-off where the kit stops waiting and moves on.
//
// Where the numbers come from:
//   - a task with its own task.json limits.run_timeout_minutes: that value is its on-time limit,
//     and its ceiling is 3 times that;
//   - every other task: on-time = policy.json limits.on_time_minutes, ceiling = policy.json
//     limits.run_timeout_minutes (setup 0 passes its own cap from setups.json as baseCeiling);
//   - --timeout-minutes on the command line sets the ceiling.
//   - beat_minutes (owner, 2026-12-04: "target is to beat claude opus time"): when
//     policy.json limits.beat_minutes has the task's id, that number is the on-time limit. It is
//     the median time plain Claude Code with Opus took on the same task (setup 0, with person).
//     Setup 0 itself does not use it (it passes no beat_minutes).
// The on-time limit is never longer than the ceiling.
//
// Each results file records on_time_limit_minutes, ceiling_minutes, wall_time_s and too_slow.
// The kit's checks (kit_checks.pass) and the judges' verdicts stay about the work itself;
// too_slow is the kit's own, separate failure. A result passes only when its checks pass AND it
// is not too slow: use passed() for every pass count.

export const CEILING_FACTOR_FOR_TASK_LIMIT = 3;

const positive = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** The limits of one task, in minutes. */
export function resolveLimits({ policy, task, override = null, baseCeiling = null }) {
  const own = positive(Number(task?.limits?.run_timeout_minutes));
  const policyCeiling = positive(Number(policy?.limits?.run_timeout_minutes));
  const ceiling =
    positive(Number(override ?? NaN)) ??
    (own ? own * CEILING_FACTOR_FOR_TASK_LIMIT : null) ??
    positive(Number(baseCeiling ?? NaN)) ??
    policyCeiling;
  if (!ceiling) throw new Error('no time limit: set limits.run_timeout_minutes in config/policy.json');
  const beat = positive(Number(policy?.limits?.beat_minutes?.[task?.id] ?? NaN));
  const wanted = beat ?? own ?? positive(Number(policy?.limits?.on_time_minutes)) ?? ceiling;
  return {
    on_time_minutes: Math.min(wanted, ceiling),
    ceiling_minutes: ceiling,
    source: beat
      ? 'config/policy.json limits.beat_minutes (plain Claude Code + Opus median)'
      : own ? 'task.json limits.run_timeout_minutes (ceiling = 3x)' : 'config/policy.json limits',
  };
}

/**
 * The fields a results file carries. wallTimeS: how long the work took, or how long the kit had
 * waited when it stopped waiting. ceilingReached: the kit stopped waiting at the ceiling.
 */
export function slowRecord({ limits, wallTimeS, ceilingReached = false }) {
  const late = typeof wallTimeS === 'number' && Number.isFinite(wallTimeS) && wallTimeS > limits.on_time_minutes * 60;
  return {
    on_time_limit_minutes: limits.on_time_minutes,
    ceiling_minutes: limits.ceiling_minutes,
    too_slow: Boolean(ceilingReached) || late,
  };
}

/** The line for the result's failures list when the work was late (null when it was on time). */
export function tooSlowReason(result) {
  if (!result?.too_slow) return null;
  const took = typeof result.wall_time_s === 'number' ? `${Math.round(result.wall_time_s / 60)} minutes` : 'longer';
  const said = result.orchestrator_done?.said_done === true;
  return said
    ? `too slow: the task finished after ${took}; the on-time limit is ${result.on_time_limit_minutes} minutes`
    : `too slow: the task was still not finished after the on-time limit of ${result.on_time_limit_minutes} minutes`;
}

/**
 * Whether a result counts as too slow. New results carry too_slow. Older ones do not: they are
 * too slow only when their own times say so (cut off at the limit of the day, or a recorded time
 * past the limit they ran under); otherwise they are treated as on time.
 */
export function isTooSlow(r) {
  if (typeof r?.too_slow === 'boolean') return r.too_slow;
  if (r?.outcome === 'timeout') return true;
  const limit = positive(Number(r?.on_time_limit_minutes ?? r?.policy?.run_timeout_minutes ?? NaN));
  return Boolean(limit) && typeof r?.wall_time_s === 'number' && r.wall_time_s > limit * 60;
}

/** A result passes when the kit's checks pass and it was not too slow. */
export const passed = (r) => isValid(r) && Boolean(r?.kit_checks?.pass) && !isTooSlow(r);

/** A setup problem (a wrong request, a leak) says nothing about the agent: it is in no result, time or question figure. */
export const isValid = (r) => r?.outcome !== 'setup_problem';

/** Correct work that came too late: the kit's checks pass, but the result fails for its time. */
export const correctButTooSlow = (r) => workPasses(r) && isTooSlow(r);

/** The kit check that fails when the app refused work as "tests edited" though no test changed (tests-edited.mjs). */
export const TESTS_EDITED = 'tests_edited_refusal';
/** The kit's checks of the work itself pass. A false refusal on the way fails the run, but does not make its "done" false. */
export const workPasses = (r) => {
  const kit = r?.kit_checks;
  if (kit?.pass) return true;
  const work = (kit?.checks ?? []).filter((c) => c.id !== TESTS_EDITED);
  return !kit?.error && work.length > 0 && work.length < kit.checks.length && work.every((c) => c.ok);
};
