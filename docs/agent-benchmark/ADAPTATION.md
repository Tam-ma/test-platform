# Adapting what the platform has to the kit

Written 2026-12-03. This replaces the earlier idea of freezing the platform's benchmark tables
and adding parallel ones. Here the existing tables, routes and code are **reshaped** to hold the
kit's runs. Nothing is built yet.

The source of truth is the kit's results file, schema `tamma-benchmark-run/2`: one JSON file
per run, plus `summary.csv`. Field names below are from that file.

## Table by table

### `testBank` → the task catalog

A row becomes one **version** of a kit task. The existing single-prompt rows stay valid: a new
`format` column tells them apart.

| Column today | Becomes | From the kit |
|---|---|---|
| `id` | same | `<slug>@<content hash>` for kit tasks |
| — | **`format`** (new): `prompt` or `agent-ticket` | `agent-ticket` |
| — | **`slug`**, **`version`** (content hash), **`status`** (active / dropped / retired), **`project`**, **`regressionOf`** (new) | `task.slug`, `task.project`, `regression_of`, CALIBRATION.md |
| `title` | same | `task.title` |
| `description` | the one-page story | STORY.md, once the owner approves it for display |
| `prompt` | the ticket | `task.request` (what every agent is given) |
| `language` | same | `javascript` |
| `scenario` | the task kind | `task.kind`, e.g. "feature and bug fixes in an existing app" |
| `difficulty` | same, set by calibration | |
| `tags` | what the ticket contains | open questions, bugs, debugging (e.g. workerd), designs |
| `primaryRole`, `roleEvaluations` | **roles expected** | `roles_expected` |
| `expectedMetrics` | **calibration** | setup 0 passes k of 3, time, cost |
| `starterCode` | the template the agent starts from (a zip in private R2; the column holds its key and hash) | `template/` |
| `solution` | the reference solution (zip in private R2, key and hash here) | `reference/` |
| `testSuite` | the hidden checks: acceptance and quality (zip in private R2, key and hash here) | `acceptance/`, `quality/` |
| — | **`badVariants`** (new): known-bad versions used to prove the checks work (zip in private R2) | `bad/`, `quality/bad/` |
| — | **`checkCounts`** (new) | number of acceptance, regression and quality checks, so tables can say "26 checks" |

**The hidden parts live in the platform, the same way the 108 seeded tasks' solutions and tests
already do:** in the test bank, behind the existing super-admin-only `/test-bank` routes, never
in this repository. Big files go to a private R2 bucket; D1 keeps the key and hash. The kit
fetches a task version from the platform when it runs it (an API key with `bench:tasks`), and
checks the hash. `testSuite` stays required for both formats, as PR #5 made it.

### `benchmarkRuns` → a batch

| Column today | Becomes | From the kit |
|---|---|---|
| `id`, `startedAt`, `completedAt`, `status` | same | |
| `totalModels`, `totalTasks` | same, computed on ingest | |
| `metadata` | the redacted batch record | |
| — | **`organizationId`** (new): runs are private to the org | |
| — | **`label`**, **`kitCommit`**, **`rankingId`**, **`appVersion`**, **`policyHash`**, **`driver`**, **`dryRun`**, **`publishedAt`** (new) | `ranking.id`, `app.version`, `driver`, `dry_run` |

A dry batch and a real batch can never be in one comparison: the queries filter on `dryRun`.

### `benchmarkResults` → one run

| Column today | Becomes | From the kit |
|---|---|---|
| `id`, `runId` (→ batch), `taskId` (→ task version) | same | |
| — | **`runKey`** (new, unique per org) | `run_id`, e.g. `s1__orch-claude-opus-5-5__task-tabby-currency__run-2` |
| `modelId`, `modelName` | the **orchestrator's model** | `orchestrator.model` |
| `modelProvider` | the **agent** | `tamma-desktop`, `claude-code`, `codex`, `antigravity` |
| — | **`agentVersion`**, **`setupId`**, **`setupLabel`**, **`runIndex`** (new) | `app.version` or `claude_code_version`, `setup.id`, `setup.label`, `run_index` |
| `latencyMs` | **wall time** | `wall_time_s` × 1000 |
| `inputTokens`, `outputTokens`, `costUsd` | same | `ai.totals` |
| — | **`turns`**, **`cacheReadTokens`**, **`cacheWriteTokens`**, **`costIsPartial`** (new) | `ai.totals` |
| `testPassRate` | the project's own tests passed (100 or 0) | `verdicts.kit_tests_pass` |
| `compiles` | **pass**: every kit check passed | `kit_checks.pass` |
| — | **`askedBeforeBuilding`**, **`ambiguityBehaviourPassed`** (new) | `asked_before_building` / `ambiguity.asked_before_building` (or `before_building` on clarification events), and `ambiguity.checked_by_pass` / `kit_checks.ambiguity` |
| — | **`outcome`**, **`endReason`**, **`saidDone`**, **`falseDone`**, **`judgesAgreed`**, **`neededPerson`**, **`distinctRoles`**, **`singleRoleRun`**, **`filesChanged`**, **`linesAdded`**, **`linesRemoved`**, **`rawRef`** (new) | `outcome`, `end_reason`, `verdicts.*`, `needed_person.total`, `roles_used`, `diff` |
| `codeQualityScore` | mean judge quality (1–5, stored × 100) | `verdicts.judges.*.quality` |
| `generatedCode`, `rawResponse` | empty for agent runs; the full redacted file is in R2 (`rawRef`) | |
| `staffScore`, `userScore`, `selfReviewScore`, `teamReviewScore`, `finalScore` | **not set** for agent runs. No blended score | |

### `judgeReviews` → judge verdicts

| Column today | Becomes | From the kit |
|---|---|---|
| `benchmarkResultId` | the run | |
| `judgeModel` | same | `model` |
| `judgeRole` | the judge's name | `fable`, `neon` |
| `reasoning` | same | `reasons` |
| `score` | quality 1–5 (stored × 100) | `quality` |
| `weight` | equal for every judge; not used in any blend | |
| `criticalIssues`, `suggestions` | per-heading scores and reasons (JSON) | correctness, code quality, error handling, logging, tests, data checks, observability |
| — | **`taskDone`**, **`testsPass`**, **`testsEvidence`**, **`status`**, **`changedItsCopy`**, **`rubricVersion`**, **`seconds`**, **`costUsd`** (new) | the judge's verdict block |

### `staffReviews` → the owner's review of a run

Kept as is, plus **`taskDone`** (new). The criteria columns become optional. Shown next to the
judges, never mixed into them.

### `llmModels` → the model catalog

Kept. Add rows for the models the kit uses (orchestrator, sub-agents, judges, the person) with
list prices from the kit's `pricing.json`; the price unit already matches (micro-dollars per
1M tokens). `apiEndpoint`, `contextWindow` and `maxOutputTokens` become nullable: a model used
through an agent's subscription has none of these.

### `userReviews`

Not used by the agent benchmark (no community voting). Left in place.

### `userModelConfigs`, `modelUsage`, `systemConfig`

Unchanged. They track the platform's own API use, not benchmark runs.
`systemConfig.defaultJudgeModelId` is not used: judges are run by the kit.

## New tables (only where nothing existing fits)

| Table | Holds | From the kit |
|---|---|---|
| `runRoleUsage` | per run and role: account label, model, turns, tokens, seconds, cost | `ai.by_role` |
| `runChecks` | per run: check id, kind (acceptance, ambiguity, test, lint, guard, quality heading), pass, detail | `kit_checks.checks`, `ambiguity.checks`, quality results |
| `runEvents` | per run: every time the person was needed and every question: kind, time, stage, answer, **who asked** (workflow stage, Orchestrator, model on its own) | `needed_person.list`, `person_exchanges`; "who asked" needs a kit change (PROPOSED-SHAPE.md, B6.5) |
| `runMedia` | per run: video and timeline in R2, size, SHA-256, length, reviewed for publishing | `video`, `timeline_file` |

## Code

| Code today | Change |
|---|---|
| `routes/test-bank.routes.ts`, `services/test-bank.service.ts`, `types/test-bank.types.ts` | Accept `format`; for `agent-ticket`, `solution`/`testSuite` hold bundle keys; list filters by format and status |
| `routes/test-bank.routes.ts` | Upload a kit task version with its bundles (super admin). The kit's `verify.mjs` result is recorded with it |
| `routes/v1.routes.ts` | Add `/v1/bench`: task fetch for the kit (`bench:tasks`), ingest (`bench:ingest`), batches, runs, comparison tables, export |
| `auth/permissions.ts` | Add `bench:tasks`, `bench:ingest`, `bench:read`, `bench:review`, `bench:publish` and give them to roles |
| `services/benchmark/`, `scripts/run-benchmark.ts` | Rebuild as the prompt runner with the ask-and-answer loop (TEST-STRUCTURE.md). The kit runs the agents |
| `db/seeds/seed-llm-models.ts`, `seed-test-bank.ts` | Fix (both import a deleted `src/db/index`). Current models and prices (UP-TO-DATE.md); the 108 seeded tasks stay as `format = 'prompt'` |
| `web` dashboard | Batches, the side-by-side table, the run page. After the web build is fixed (B0.2) |

## Redaction on ingest

The kit's files carry local detail that must not be stored: absolute paths (`artifacts`,
`video.path`, `timeline_file`, the `setup_record` command output), account folder names
(`claude_code.account_folder`, `judges[].account_folder`, `person_agent.account_folder`) and
account names. Ingest replaces account names with stable labels (`claude-1`, `claude-2`, …) and
drops paths before writing any row or the raw copy.

## Order

1. B0: the repo fixes (web build, key, CI for web).
2. One migration that reshapes these tables and adds the four new ones, with the services'
   existing tests kept green.
3. Ingest, with the golden test against the kit's `summary.csv`.
4. The comparison tables, then verdicts, then videos.
