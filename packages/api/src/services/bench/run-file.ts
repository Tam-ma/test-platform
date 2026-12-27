/**
 * The kit's per-run results file, schema `tamma-benchmark-run/2`, and how it is made safe to store.
 *
 * Only the fields ingest reads are typed; everything else passes through untouched (and is
 * redacted with the rest before the raw copy is kept). See docs/agent-benchmark/ADAPTATION.md.
 */
import { z } from 'zod'

const num = z.number().nullable().optional()
const bool = z.boolean().nullable().optional()
const str = z.string().nullable().optional()

const checkEntry = z.looseObject({
  id: z.string(),
  ok: z.boolean(),
  detail: str,
  passed: num,
  total: num,
  observed: num,
  incomplete: bool,
})

const judgeVerdict = z.looseObject({
  model: str,
  tool: str,
  status: str,
  task_done: bool,
  reasons: str,
  tests_pass: bool,
  tests_evidence: str,
  quality: num,
  scores: z.unknown().optional(),
  seconds: num,
  changed_its_copy: bool,
  rubric_version: str,
  cost_usd_est: num,
})

export const runFileSchema = z.looseObject({
  schema: z.literal('tamma-benchmark-run/2'),
  run_id: z.string().min(1).max(300),
  run_kind: str,
  test_version: str,
  checks_version: str,
  effort: str,
  is_extra: bool,
  claude_code: z.looseObject({ effort: str, command: str }).nullable().optional(),
  codex: z.looseObject({ effort: str, command: str }).nullable().optional(),
  antigravity: z.looseObject({ effort: str, command: str }).nullable().optional(),
  dry_run: z.boolean().optional().default(false),
  driver: str,
  setup: z.looseObject({ id: z.union([z.number(), z.string()]), label: str }),
  orchestrator: z.looseObject({ account: str, model: z.string().min(1), provider: str }),
  ranking: z.looseObject({ id: str }).nullable().optional(),
  task_version: str,
  starter_sha256: str,
  task: z.looseObject({
    id: z.string().min(1),
    slug: str,
    version: str,
    starter_sha256: str,
    answers_version: str,
    tests_version: str,
    kind: str,
    project: str,
    title: str,
    request: str,
  }),
  run_index: z.number().int().nullable().optional(),
  app: z.looseObject({ version: str }).nullable().optional(),
  claude_code_version: str,
  started_at: str,
  ended_at: str,
  outcome: z.string(),
  end_reason: str,
  orchestrator_done: z.looseObject({ said_done: bool }).nullable().optional(),
  verdicts: z
    .looseObject({
      judges: z.record(z.string(), judgeVerdict).optional(),
      false_done: bool,
      agreed_on_task_done: bool,
      kit_tests_pass: bool,
    })
    .nullable()
    .optional(),
  kit_checks: z
    .looseObject({
      pass: bool,
      acceptance: z.looseObject({ passed: num, total: num, failed: num, observed: num, incomplete: bool }).nullable().optional(),
      ambiguity: z
        .looseObject({
          pass: bool,
          passed: num,
          total: num,
          failed: num,
          incomplete: bool,
          checks: z.array(checkEntry).optional(),
        })
        .nullable()
        .optional(),
      checks: z.array(checkEntry).optional(),
    })
    .nullable()
    .optional(),
  // The kit's leak audit (benchmark/README.md "Sandbox"): what the run left on the machine.
  machine_leaks: z
    .looseObject({
      clean: bool,
      leaks: z.array(z.looseObject({ kind: str, where: str, detail: str, cleaned: bool })).optional(),
    })
    .nullable()
    .optional(),
  // Where the run's sandbox was, and whether its leak audit finished ('pending' until it has).
  sandbox: z.looseObject({ audit: str }).nullable().optional(),
  asked_before_building: bool,
  ambiguity: z
    .looseObject({
      asked_before_building: bool,
      checked_by_pass: bool,
      checked_by_passed: num,
      checked_by_total: num,
      incomplete: bool,
      checks: z.array(checkEntry).optional(),
    })
    .nullable()
    .optional(),
  wall_time_s: num,
  active_task_time_s: num,
  time_limit_s: num,
  total_elapsed_s: num,
  on_time_limit_minutes: num,
  ceiling_minutes: num,
  too_slow: bool,
  timing: z
    .looseObject({
      active_task_time_s: num,
      on_time_limit_s: num,
      ceiling_s: num,
      time_limit_s: num,
      total_elapsed_s: num,
    })
    .nullable()
    .optional(),
  ai: z
    .looseObject({
      totals: z
        .looseObject({
          turns: num,
          input_tokens: num,
          output_tokens: num,
          cache_read_tokens: num,
          cache_write_tokens: num,
          cost_usd_est: num,
          cost_is_partial: bool,
        })
        .optional(),
      by_role: z
        .array(
          z.looseObject({
            role: z.string(),
            account: str,
            model: str,
            turns: num,
            input_tokens: num,
            output_tokens: num,
            cache_read_tokens: num,
            cache_write_tokens: num,
            seconds: num,
            cost_usd_est: num,
          }),
        )
        .optional(),
    })
    .nullable()
    .optional(),
  roles_used: z.looseObject({ distinct: num }).nullable().optional(),
  needed_person: z
    .looseObject({
      total: num,
      list: z
        .array(
          z.looseObject({
            at: z.union([z.string(), z.number()]).nullable().optional(),
            action: str,
            kind: z.string().optional(),
            stage: str,
            question_id: str,
            message_id: str,
            request_id: str,
            task_id: str,
            asked_by: str,
            initiated_by: str,
            prompted: bool,
            before_building: bool,
            about_ambiguity: bool,
          }),
        )
        .optional(),
    })
    .nullable()
    .optional(),
  person_exchanges: z
    .array(
      z.looseObject({
        at: z.union([z.string(), z.number()]).nullable().optional(),
        action: str,
        kind: str,
        question_id: str,
        message_id: str,
        request_id: str,
        task_id: str,
        asked_by: str,
        initiated_by: str,
        prompted: bool,
        before_building: bool,
        about_ambiguity: bool,
      }),
    )
    .optional(),
  diff: z.looseObject({ files_changed: num, lines_added: num, lines_removed: num }).nullable().optional(),
  failures: z.array(z.looseObject({ stage: str, reason: str })).optional(),
})

export type RunFile = z.infer<typeof runFileSchema>

/** Shared result-file classification (matches kit summarize.mjs + baseline result.json). */
export const EXPECTED_RUN_FILE_RE = /^(?:(?:daemon-)?s\d+__.*\.json|result\.json)$/
export const isIgnoredResultJson = (name: string) =>
  name.startsWith('.') || name === 'summary.json' || name.endsWith('.timeline.json')
export const isExpectedRunFile = (name: string) =>
  !isIgnoredResultJson(name) && EXPECTED_RUN_FILE_RE.test(name)

// ---- redaction ----------------------------------------------------------------------------------

/** Keys whose values are local paths or machine detail. Dropped wherever they appear. */
const DROP_KEYS = new Set([
  'artifacts',
  'account_folder',
  'work_dir',
  'data_folder',
  'project_dir',
  'daemon_log',
  'events',
  'transcripts',
  'person_log',
  'timeline_file',
  'setup_record',
  'command',
  'session_id',
  'seat_copy',
])

/** Keys whose value is an account name (or a list of them). Replaced with a stable label. */
const ACCOUNT_KEYS = new Set(['account', 'accounts', 'instance_id'])

/** Absolute or home-relative paths inside any text. */
const PATH_RE = /(?:~|\/(?:Users|home|private|var|tmp|Volumes|opt|root|Applications|Library|mnt|srv|workspace|github))\/[^\s'"`,;)\]}]*|[A-Za-z]:\\[^\s'"`,;)\]}]*/g

/** E-mail addresses inside any text. */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

const KNOWN_PREFIXES = ['claude', 'codex', 'gemini', 'agy', 'antigravity', 'opencode', 'zai', 'glm', 'openai', 'tamma']

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * A stable, non-reversible label for an account name: the tool it belongs to (when the name says
 * so) and a short hash salted with the organization, e.g. `claude-3f9a1c`.
 */
export async function accountLabel(orgId: string, name: string): Promise<string> {
  const lower = name.toLowerCase()
  const prefix = KNOWN_PREFIXES.find((p) => lower.startsWith(p)) ?? 'account'
  return `${prefix}-${(await sha256Hex(`${orgId}\u0000${name}`)).slice(0, 6)}`
}

/** Returns a deep copy with paths dropped and account names replaced. The input is not changed. */
export async function redactRun(orgId: string, run: unknown): Promise<unknown> {
  const names = new Set<string>()
  const collect = (v: unknown, key?: string): void => {
    if (Array.isArray(v)) return v.forEach((x) => collect(x, key))
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) collect(x, k)
      return
    }
    if (key && ACCOUNT_KEYS.has(key) && typeof v === 'string' && v) names.add(v)
  }
  collect(run)
  const labels = new Map<string, string>()
  for (const n of names) labels.set(n, await accountLabel(orgId, n))

  const clean = (v: unknown, key?: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => clean(x, key))
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) {
        if (DROP_KEYS.has(k)) continue
        out[k] = clean(x, k)
      }
      return out
    }
    if (typeof v !== 'string') return v
    if (key && ACCOUNT_KEYS.has(key)) return labels.get(v) ?? v
    let s = v.replace(PATH_RE, '[path]').replace(EMAIL_RE, '[email]')
    // Account names inside free text (failure details, logs). A bare tool name such as 'claude'
    // is not personal and is too common a word to replace.
    for (const [n, l] of labels) if (n.length >= 3 && !KNOWN_PREFIXES.includes(n.toLowerCase())) s = s.split(n).join(l)
    return s
  }
  return clean(run)
}

export { sha256Hex }
