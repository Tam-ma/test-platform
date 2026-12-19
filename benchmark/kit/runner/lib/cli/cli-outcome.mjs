// Single unified classification for CLI benchmark runs.
// Drives `outcome`, `end_reason`, timeout failure recording, `ceilingReached` (for `too_slow`),
// and active task time up to the recorded stop time (ignoring late completions during cleanup).

export function classifyCliRun({
  person = null,
  finalStatus = null,
  orchestratorDone = null,
  workflowId = null,
  exhausted = false,
  blockingGaps = [],
  deadlineMs = Infinity,
  stoppedWaitingMs = null,
  hasRunnerError = false,
}) {
  const finish = person?.finish ?? null;
  const finishOutcome = finish?.outcome ?? null;
  const finishAtMs = finish?.at ? Date.parse(finish.at) : NaN;
  const rawStopMs = Number.isFinite(finishAtMs)
    ? finishAtMs
    : typeof stoppedWaitingMs === 'number' && Number.isFinite(stoppedWaitingMs)
      ? stoppedWaitingMs
      : null;

  // Hard cutoff for crediting completion: the earlier of the ceiling deadline and the person's
  // recorded stop time. The post-ceiling grace period is only for the person to report work that
  // already finished before `deadlineMs`, never to credit completions that arrive after `deadlineMs`.
  const cutoffMs =
    rawStopMs !== null
      ? Math.min(rawStopMs, deadlineMs)
      : Number.isFinite(deadlineMs)
        ? deadlineMs
        : null;

  const doneAtMs = orchestratorDone?.at ? Date.parse(orchestratorDone.at) : NaN;
  const doneAfterDeadline =
    (Number.isFinite(doneAtMs) && doneAtMs > deadlineMs) ||
    (orchestratorDone?.said_done === true && !Number.isFinite(doneAtMs) && rawStopMs !== null && rawStopMs > deadlineMs);
  const doneAfterStop =
    doneAfterDeadline ||
    (Number.isFinite(doneAtMs) && cutoffMs !== null && doneAtMs > cutoffMs);
  const completedAtMs = finalStatus?.completed_at ? Date.parse(finalStatus.completed_at) : NaN;
  const workflowCompletedAfterDeadline =
    finalStatus?.status === 'completed' &&
    ((Number.isFinite(completedAtMs) && completedAtMs > deadlineMs) ||
      (!Number.isFinite(completedAtMs) && (doneAfterDeadline || (rawStopMs !== null && rawStopMs > deadlineMs))));

  const explicitTimeout = finishOutcome === 'timeout' || person?.stopped_by_runner === 'deadline';
  const pastDeadline = !person?.quota_refused && rawStopMs !== null && rawStopMs > deadlineMs;
  const saidDoneInTime = orchestratorDone?.said_done === true && !doneAfterStop && !doneAfterDeadline && !explicitTimeout;
  const workflowCompletedInTime = finalStatus?.status === 'completed' && !doneAfterStop && !workflowCompletedAfterDeadline && !explicitTimeout;

  // Explicit timeouts, post-ceiling completions during the grace period, and post-deadline stops
  // without an in-time completion are never overridden by late completions.
  const timedOut = !person?.quota_refused && (explicitTimeout || doneAfterDeadline || (!saidDoneInTime && !workflowCompletedInTime && pastDeadline));
  // Always cap stopMs at the ceiling deadline on timeouts so post-ceiling grace time is never
  // counted as active task time (whether finish("done"), finish("timeout"), or runner deadline).
  const stopMs =
    timedOut && Number.isFinite(deadlineMs) && rawStopMs !== null
      ? Math.min(rawStopMs, deadlineMs)
      : rawStopMs;

  let outcome;
  let end_reason;
  let ceilingReached = false;

  if (person?.quota_refused) {
    outcome = 'blocked_by_person_quota';
    end_reason = 'blocked_person_quota';
  } else if (exhausted && !workflowId) {
    outcome = 'blocked_by_quota';
    end_reason = 'blocked_quota';
  } else if (timedOut) {
    outcome = 'timeout';
    end_reason = 'harness_timeout';
    ceilingReached = true;
  } else if (saidDoneInTime) {
    outcome = 'done';
    end_reason = 'workflow_finished';
  } else if (workflowCompletedInTime) {
    outcome = 'completed_not_confirmed';
    end_reason = 'workflow_finished';
  } else if ((blockingGaps || []).length > 0) {
    outcome = 'gave_up';
    end_reason = 'blocked_cli_gap';
  } else if (finishOutcome === 'gave_up') {
    outcome = 'gave_up';
    end_reason = 'blocked_gave_up';
  } else if (finalStatus?.status === 'failed' || finalStatus?.status === 'cancelled') {
    outcome = finalStatus.status;
    end_reason = 'workflow_failed';
  } else if (!workflowId) {
    outcome = 'not_started';
    end_reason = 'blocked_not_started';
  } else if (hasRunnerError) {
    outcome = 'failed';
    end_reason = 'runner_error';
  } else {
    outcome = finalStatus?.status || 'failed';
    end_reason = 'harness_stopped';
  }

  return {
    outcome,
    end_reason,
    ceilingReached,
    timedOut,
    explicitTimeout,
    doneAfterDeadline,
    doneAfterStop,
    saidDoneInTime,
    timeoutSource: !timedOut
      ? null
      : finishOutcome === 'timeout'
        ? 'person_finish_timeout'
        : person?.stopped_by_runner === 'deadline'
          ? 'runner_deadline'
          : doneAfterDeadline
            ? 'completed_after_deadline'
            : 'stop_time_after_deadline',
    stopMs,
  };
}

/**
 * Compute active task time (seconds) and how it was measured.
 * When a run timed out or completed after the recorded stop time, measure only up to `stopMs`
 * rather than crediting a late completion that occurred during cleanup.
 */
export function computeActiveTaskTime({ metrics, requestAt, stopMs, endedSeen = null, timedOut = false, doneAfterStop = false }) {
  const reqMs = requestAt ? Date.parse(requestAt) : NaN;
  if (timedOut || doneAfterStop) {
    if (Number.isFinite(reqMs) && typeof stopMs === 'number' && Number.isFinite(stopMs)) {
      return {
        wall_time_s: Number((Math.max(0, stopMs - reqMs) / 1000).toFixed(1)),
        measured_to: timedOut ? 'harness_timeout' : 'kit_stopped_waiting',
      };
    }
    return { wall_time_s: null, measured_to: null };
  }
  if (typeof metrics?.timeline?.request_to_done_s === 'number' && Number.isFinite(metrics.timeline.request_to_done_s)) {
    return { wall_time_s: metrics.timeline.request_to_done_s, measured_to: 'done' };
  }
  if (Number.isFinite(reqMs)) {
    const endMs = endedSeen ?? stopMs;
    if (typeof endMs === 'number' && Number.isFinite(endMs)) {
      return {
        wall_time_s: Number((Math.max(0, endMs - reqMs) / 1000).toFixed(1)),
        measured_to: endedSeen ? 'work_ended_without_done' : 'kit_stopped_waiting',
      };
    }
  }
  return { wall_time_s: null, measured_to: null };
}

/**
 * Record the terminal outcome directly from `person` (whose `finish` came from finish.json, plus
 * `quota_refused` / `stopped_by_runner`) and `deadlineMs` / `stoppedWaitingMs` BEFORE any other
 * file read (timeline, gaps, command outputs, observer/daemon replay). Zero I/O, cannot throw.
 */
export function recordTerminalOutcome({ result, person, deadlineMs, stoppedWaitingMs }) {
  const classification = classifyCliRun({
    person,
    finalStatus: null,
    orchestratorDone: null,
    workflowId: null,
    exhausted: false,
    blockingGaps: [],
    deadlineMs,
    stoppedWaitingMs,
    hasRunnerError: false,
  });
  if (classification.timedOut || person?.quota_refused || person?.finish) {
    result.outcome = classification.outcome;
    result.end_reason = classification.end_reason;
  }
  return classification;
}

/**
 * Lock in preliminary classification and active time immediately after `runPerson()` returns,
 * BEFORE observer shutdown, daemon stop, or `reopenAndRead()` replay. If cleanup or replay throws,
 * calling `preserveClassificationOnError()` keeps any already-established timeout/quota outcome,
 * active time, and `ceilingReached` flag instead of losing them to a null classification.
 */
export function applyEarlyClassification({
  result,
  person,
  workflowId,
  blockingGaps,
  deadlineMs,
  stoppedWaitingMs,
  requestAt,
  startedMs,
  endedSeen = null,
}) {
  const classification = classifyCliRun({
    person,
    finalStatus: null,
    orchestratorDone: null,
    workflowId,
    exhausted: false,
    blockingGaps,
    deadlineMs,
    stoppedWaitingMs,
    hasRunnerError: false,
  });
  const active = computeActiveTaskTime({
    metrics: null,
    requestAt,
    stopMs: classification.stopMs ?? stoppedWaitingMs,
    endedSeen,
    timedOut: classification.timedOut,
    doneAfterStop: false,
  });
  result.outcome = classification.outcome;
  result.end_reason = classification.end_reason;
  result.wall_time_s = active.wall_time_s;
  result.timeline = {
    ...(result.timeline || {}),
    person_started_at: new Date(startedMs).toISOString(),
    person_finished_at: person?.finish?.at ?? null,
    request_sent_after_s: requestAt ? Number(((Date.parse(requestAt) - startedMs) / 1000).toFixed(1)) : null,
    wall_time_measured_to: active.measured_to,
  };
  return classification;
}

export function preserveClassificationOnError({
  classification,
  person,
  result,
  deadlineMs = Infinity,
  stoppedWaitingMs = null,
}) {
  const effective =
    classification ??
    (person
      ? classifyCliRun({
          person,
          finalStatus: null,
          orchestratorDone: null,
          workflowId: null,
          exhausted: false,
          blockingGaps: [],
          deadlineMs,
          stoppedWaitingMs,
          hasRunnerError: true,
        })
      : null);
  if (effective?.timedOut || person?.quota_refused) {
    result.outcome = effective.outcome;
    result.end_reason = effective.end_reason;
    return effective;
  }
  if (!result.end_reason) result.end_reason = 'runner_error';
  if (!result.outcome || result.outcome === 'not_started') result.outcome = 'failed';
  return effective;
}

