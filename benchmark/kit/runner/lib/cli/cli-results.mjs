// Turns what happened in a CLI run into the results file's CLI-specific fields: the person's
// actions (tamma commands), the CLI gaps the person reported, the kit's own signals of gaps
// (refused commands, errors, output that sends the person to Tamma Desktop), and the timeline.
// needed_person comes from ui/ui-results.mjs neededPersonFromEvents (same events, same shape).
import fs from 'node:fs';
import { mask } from '../util.mjs';

export function cliPersonActions(timeline) {
  const cmds = timeline.filter((t) => t.tool === 'tamma');
  const acting = cmds.filter((t) => t.acting);
  const by_command = {};
  for (const t of cmds) {
    // Command words only (no ids, paths or texts), at most three.
    const k = t.help ? '(help)' : (t.words || []).filter((x) => /^[a-z][a-z-]*$/.test(x)).slice(0, 3).join(' ') || '(none)';
    by_command[k] = (by_command[k] || 0) + 1;
  }
  const terminal = timeline.filter((t) => t.tool === 'terminal');
  return {
    count: acting.length + terminal.length,
    tamma_commands: cmds.length,
    acting_commands: acting.length,
    help_reads: cmds.filter((t) => t.help).length,
    refused: cmds.filter((t) => t.refused).length,
    failed: cmds.filter((t) => !t.refused && t.ok === false).length,
    terminal: terminal.length,
    waits: timeline.filter((t) => t.tool === 'wait').length,
    tool_calls: timeline.length,
    by_command,
  };
}

/** The gaps the person reported, in order. */
export function reportedGaps(gaps) {
  return gaps.map((g, i) => ({ n: i + 1, at: g.at, kind: g.kind, step: g.step, command_tried: g.command_tried, what_happened: g.what_happened, missing: g.missing, blocking: g.blocking ?? null, tool_call: g.n }));
}

/** What the kit itself saw: refused commands, errors, and output that points at Tamma Desktop. */
export function gapSignals(timeline) {
  const out = [];
  for (const t of timeline.filter((x) => x.tool === 'tamma')) {
    const cmd = `tamma ${(t.args || []).join(' ')}`;
    if (t.refused) out.push({ n: t.n, kind: 'refused_by_kit', command: mask(cmd), why: t.refusal });
    else if (t.ok === false && !t.help) out.push({ n: t.n, kind: 'command_failed', command: mask(cmd), exit: t.exit, error: t.error ?? null });
    if (t.output_file && fs.existsSync(t.output_file)) {
      const body = fs.readFileSync(t.output_file, 'utf8');
      const m = body.match(/[^\n."]{0,160}(Tamma Desktop|in the app|in Desktop)[^\n."]{0,160}/);
      if (m && !t.help) out.push({ n: t.n, kind: 'output_mentions_desktop', command: mask(cmd), text: mask(m[0]).trim().slice(0, 320) });
    }
  }
  return out;
}

/** The timeline file: every tool call, then the app's events, both by time. */
export function buildCliTimeline({ runId, timeline, events, requestAt }) {
  return {
    schema: 'tamma-benchmark-cli-timeline/1',
    run_id: runId,
    request_at: requestAt,
    person_tool_calls: timeline,
    app_events: events.map((e) => ({ at: e.recorded_at, seq: e.seq, type: e.type, summary: eventSummary(e) })),
  };
}

function eventSummary(e) {
  const p = e.payload || {};
  const pick = (...keys) => keys.map((k) => (p[k] !== undefined && p[k] !== null ? `${k}=${typeof p[k] === 'object' ? JSON.stringify(p[k]).slice(0, 120) : String(p[k]).slice(0, 160)}` : null)).filter(Boolean).join(' ');
  if (e.type === 'ORC.MESSAGE.SUBMITTED' || e.type === 'ORC.MESSAGE.APPENDED') return mask(`${p.author}: ${String(p.text ?? '').slice(0, 300)}`);
  if (e.type === 'PROVIDER_RUN.TURN.STREAMED') return `${p.workflowId ?? ''} ${p.event?.type ?? ''}`.trim();
  return mask(pick('workflow_id', 'workflowId', 'stage_id', 'title', 'kind', 'status', 'verdict', 'decision', 'tool', 'flowTitle', 'agent', 'subThreadId', 'instanceId', 'model', 'origin'));
}
