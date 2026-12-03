# Proposed shape: the agent benchmark's home

Written 2026-12-03. A proposal for the owner. Nothing here is built.

## The idea

```
 Mac (the kit)                                     This repo (Cloudflare)
 ─────────────                                     ──────────────────────
 runner: Tamma Desktop (UI driver, recorded),      API (Hono Worker)
         Claude Code, Codex, Antigravity             POST /v1/bench/batches/:id/runs   ← results JSON
 hidden checks, quality checks, 2 judges             PUT  /v1/bench/runs/:id/media     ← video, timeline
 results-*/<run>.json, summary.csv, .mov   ──push──▶ D1: runs, roles, checks, verdicts, questions
                                                     R2: raw JSON, videos (private)
                                                   Web (Next.js)
                                                     comparison tables, run page, video, verdicts
```

- **The kit runs; the platform records and shows.** The platform never starts an agent. Runs
  need the Mac: the Desktop window is driven through Accessibility and recorded with
  ScreenCaptureKit, and the agents use the owner's own sign-ins.
- **The kit's results JSON is the contract.** Schema `tamma-benchmark-run/2` today. The platform
  validates it, keeps the raw file, and extracts the columns the tables need.
- **The platform's tables must match the kit's `summary.csv`** for the same runs. That is the
  test that the platform reads results correctly.
- **Private by default.** Everything belongs to the Tamma organization. The owner publishes a
  batch by hand.

## What is reused, and what is stale

| Part | Reuse | Notes |
|---|---|---|
| Hono Worker, D1, Drizzle, migrations, `createTestDb()` harness | yes | New tables go through `db:generate` like the rest |
| Organizations, roles, `loadOrgContext`, `requirePermission` | yes | Add permissions `bench:ingest`, `bench:read`, `bench:publish`, `bench:review` |
| API keys (org-scoped) | yes | The kit pushes with a key that has only `bench:ingest` |
| `/v1` router | yes | New routes under `/v1/bench` |
| Provider layer (`src/providers/`) | later | Not needed to ingest. Useful for summaries or re-scoring later |
| `judgeReviews`, `staffReviews` idea | shape only | New tables keyed to agent runs, with the kit's rubric |
| Web shell, React Query, Recharts, `api-client.ts` | yes, after the web build is fixed (B0) | |
| `testBank`, `benchmarkRuns`, `benchmarkResults`, `judgeReviews`, `staffReviews`, `llmModels`, test-bank routes | yes, **reshaped** | See [ADAPTATION.md](./ADAPTATION.md): tasks, batches, runs, verdicts, owner reviews and models go into these tables |
| `src/services/benchmark/`, `src/scripts/run-benchmark.ts` | rebuilt | Becomes the prompt runner with the ask-and-answer loop (TEST-STRUCTURE.md) |
| Seeds: 108 prompt tasks, the model catalog | yes, fixed | The scripts are broken today; the model list is from 2024 (UP-TO-DATE.md) |
| 8-judge panel, 40/25/20/7.5/7.5 blend, community and self-review scores | stale | See EPIC-REVIEW.md |
| `src/pages/`, `src/App.tsx`, `src/main.tsx`, Vite config in `packages/web` | stale | They break the Next.js build (CODE-STATE.md) |

## The epics

Ordered. Each story is sized for one session and ends with tests. "B" keeps them apart from the
old numbering.

### B0. Make the repo sound (before any feature)

| Story | What | Done when |
|---|---|---|
| B0.1 Remove the committed private key | Delete `packages/api/keys/`, add `*.pem` to the API's `.gitignore` | No key in the tree; the owner has decided whether it needs replacing anywhere |
| B0.2 Fix the web build | Remove the leftover Vite/React Router files (`src/pages/`, `src/App.tsx`, `src/main.tsx`, `vite.config.ts`, `vitest.config.ts`, the duplicate `next.config.js`, `postcss.config.js`, `tailwind.config.js`, `index.html`); move the vitest-style tests to Jest or delete them; fix or replace the ESLint config | `next build`, `tsc --noEmit`, `jest` and lint pass |
| B0.3 Web in CI | Add the web job (type-check, jest, build) to `ci.yml` | CI fails on a broken web build |
| B0.4 Dependencies | Merge or close the open Dependabot PRs; clear the critical and high `npm audit` findings | Audit shows no critical |
| B0.5 Passwords | PBKDF2 (WebCrypto) with a per-user salt; rehash on next login | Old hashes still log in once, then are upgraded |
| B0.6 Retire stale docs | Move stale docs to `docs/archive/`, fix `config.yaml`, update CLAUDE.md (it misses the `/v1` and `/test-bank` mounts) and `sprint-status.yaml` | CLAUDE.md matches the code |

### B1. The agent-benchmark data model

B1 reshapes the existing tables rather than adding parallel ones. The column-by-column mapping
is in [ADAPTATION.md](./ADAPTATION.md); the stories below say what each part must hold.

| Story | What | Done when |
|---|---|---|
| B1.1 Catalog | `llmModels` reshaped (nullable endpoint and limits, current models); agent and setup recorded on each run (`modelProvider` = agent, `agentVersion`, `setupId`, `setupLabel`) | Seeded from the kit's `setups.json` and `pricing.json` |
| B1.2 Tasks | `testBank` reshaped: `format`, `slug`, `version` (content hash), `status`, tags, roles expected, calibration, `clarification`, `badVariants`. A kit task's hidden parts go in `starterCode`/`solution`/`testSuite`/`badVariants` as private R2 bundles, like the seeded tasks' solutions and tests | A kit task version can be looked up by hash; the 108 prompt tasks still pass their tests |
| B1.3 Batches and runs | `benchmarkRuns` reshaped into batches (org, kit commit, ranking id, app version, dry or real, published); `benchmarkResults` reshaped into runs (run key, outcome, said done, kit checks, wall time, turns, tokens, cost and whether partial, times the person was needed, roles, `single_role_run`, answer mode) | Org-scoped like `apiKeys`; dry and real batches can never be mixed in one query |
| B1.4 Run detail | New: `runRoleUsage`, `runChecks`, `runEvents` (every question and interruption, with **who asked**), `runMedia` | Every number in `summary.csv` can be computed from these rows |

### B2. Results ingestion from the kit's JSON

| Story | What | Done when |
|---|---|---|
| B2.1 Validate and redact | A Zod schema for `tamma-benchmark-run/2`. Before anything is stored, drop or replace local paths (`artifacts.*`, work folders), account folder names and person-agent account names with stable labels | A test feeds a real-shaped file and finds no absolute path or account folder in any stored row |
| B2.2 Ingest endpoint | `POST /v1/bench/batches` and `POST /v1/bench/batches/:id/runs`, API key with `bench:ingest`. Idempotent on run id + content hash; a re-scored run (`kit_checks_history`) replaces the old one and keeps the history | Posting the same file twice stores it once |
| B2.3 Raw file in R2 | The full redacted JSON stored in a private R2 bucket; D1 keeps a pointer | The run page can show the raw JSON |
| B2.4 Kit push command | `ingest.mjs --dir <results folder> --batch <label>` in the kit (or in this repo, see B6): reads every run file, pushes, reports what was new, replaced or refused | One calibration folder ingests end to end against `wrangler dev` |
| B2.5 Golden test | For a fixed set of run files, the platform's aggregates equal the kit's `summary.csv` | Test in CI with checked-in, made-up run files (no real data) |

### B3. Comparison tables (agent × model × task)

| Story | What | Done when |
|---|---|---|
| B3.1 Side-by-side table | Per task: rows = agent + setup + model, columns = pass (k of n), each quality heading, judges (task done, mean quality), false done, time (median), cost, times the person was needed, roles used, `single_role_run`, asked before building | Matches the kit's "Side by side" table for the same batch |
| B3.2 Filters and guards | Batch, agent version, setup, model, task. Warn when runs with different ranking ids, app versions or task versions are mixed | The warning shows on a mixed selection |
| B3.3 Run page | One run: outcome, checks, quality, verdicts, per-role usage, questions with who asked them, interruptions, diff size, links to raw JSON and video | Every field in B1.4 is visible |
| B3.4 Per-role view | For each setup: role, model, turns, tokens, time, share of AI time, cost | Matches the kit's per-role table |
| B3.5 Export | CSV and JSON of any table view | Same columns as `summary.csv` |
| B3.6 Uncertainty rule | Show counts ("1/3"), n per cell, and no ranking from one batch (from the open statistics spike) | Agreed with the owner, then applied |

### B4. Videos

| Story | What | Done when |
|---|---|---|
| B4.1 Upload | The kit uploads each run's `.mov` and `.timeline.json` to private R2 with a multipart upload, checks size and SHA-256 | A 1 GB recording uploads and resumes after a break |
| B4.2 Playback | Signed, short-lived URLs; transcode to MP4 if browsers need it (decide: in the kit with ffmpeg before upload, or Cloudflare Stream) | Plays in Safari and Chrome |
| B4.3 Chapters | The timeline's events (message sent, question asked, approval, review, merge, done) become jump points beside the video | Clicking "question asked" jumps there |
| B4.4 Review before publishing | A recording can show account names or other windows. A video is never public until the owner marks it reviewed | Publishing a batch refuses unreviewed videos |

### B5. Judge verdicts

| Story | What | Done when |
|---|---|---|
| B5.1 Verdict table | `judge_verdicts`: run, judge id, judge model, rubric version, task done, tests pass, 1–5 per heading (correctness, code quality, error handling, logging, tests, data checks, observability) with one-line reasons, whether it changed its copy | All of a run's verdicts are stored, any number of judges |
| B5.2 Agreement and false done | Per run and per table cell: judges agreed on done and on tests, quality gap, false done (said done, a judge says not), judge's "tests pass" vs the kit's | Matches the kit's `verdicts` block |
| B5.3 Disagreement queue | Runs where the judges disagree, or a judge disagrees with the kit's checks, listed for the owner | |
| B5.4 Owner review | The old 5.1, cut down: the owner records a verdict and a note on a run. Shown next to the judges, never mixed into them | |
| B5.5 Late judging | Runs judged later (`judge.mjs`) can be pushed again; verdicts are added, not duplicated | |

### B6. Tasks and runners

| Story | What | Done when |
|---|---|---|
| B6.1 Kit reads tasks from the platform | `GET /v1/bench/tasks/:version` (API key with `bench:tasks`) returns the ticket and the bundles; the runner checks each hash. Whether the runner's code also moves here is the owner's call, after the current batches finish | A run uses a task fetched from the platform, not from local task folders |
| B6.2 Task upload | A kit command uploads a task version to the test bank: ticket, STORY.md, template, reference, hidden checks, bad variants, fixed answer, tags, roles expected, and the `verify.mjs` result. Calibration (setup 0 passes k of 3) is computed from ingested runs | The current tasks are in the test bank and the kit runs them from there |
| B6.3 Runner registry | Record runner version, driver (daemon, UI, plain agent with person) and kit commit per batch | Every run shows how it was driven |
| B6.4 Plain-agent drivers | The kit has a driver for plain Claude Code with the person. Codex and Antigravity need the same driver, with the same person and rules | One run of each, ingested |
| B6.5 Question attribution in the kit | The results need a per-question record of who asked (workflow stage, Orchestrator, model on its own). The kit's results files had no such field on 2026-12-03 | The field is in the run JSON and ingested by B1.4 |

### B7. Publishing and access

| Story | What | Done when |
|---|---|---|
| B7.1 Publish a batch | The owner marks a batch public; only its table, run pages and reviewed videos become visible without login. Raw JSON stays private | An unpublished batch returns 404 to the public |
| B7.2 Public page | A read-only page per published batch: the side-by-side tables and a short method note | |

### B8. One-prompt tests with ask-and-answer (TEST-STRUCTURE.md)

| Story | What | Done when |
|---|---|---|
| B8.1 Seeds work | Rewrite `seed-test-bank.ts` and `seed-llm-models.ts` for D1; current models | All 108 tasks and the new catalog seed into a local D1 |
| B8.2 Clarification and answer mode | `testBank.clarification`, run `answerMode` / `personReplies` / `askedBeforeBuilding` | Migration and service tests green |
| B8.3 Prompt runner | Rebuild `services/benchmark/` on `src/providers` as a Node command: `ask_person` tool, the person's rules, hidden tests in a sandbox, kit-shaped output | One seeded task runs both `one_shot` and `with_person` |
| B8.4 Open questions in the hard tasks | Give the 10 hard TypeScript tasks one honest open question, the owner's answer and a dependent hidden test | Solution passes with the answer, fails with the other choice |
| B8.5 Judges as data | Judges table, rubric version, same-vendor flag; the kit's two judges by default (UP-TO-DATE.md) | The 2025 panel is gone from code and docs |

### B9. Up to date (UP-TO-DATE.md)

| Story | What | Done when |
|---|---|---|
| B9.1 Node and Workers | CI on Node 24/26, current `compatibility_date` | CI green |
| B9.2 Minor updates | API and web minors, Dependabot PRs closed or merged | Audit shows no critical |
| B9.3 Majors, one at a time | Next 16, ESLint 10, Tailwind 4, TypeScript 7, Jest 30, Recharts 3 | Build, tests and lint green after each |
| B9.4 Catalog refresh | A script that reads each vendor's `/models` and flags gone ids | Run once, catalog current |

## Order and size

B0 first (about 6 small stories), then B9.1–B9.2. Then B1 → B2 → B3 gives a working, private results site from
the kit's existing JSON. B5 and B4 follow. B6.1–6.2 come after B1. B8 can run beside B2–B3: it shares the tables. B9.3 when
the rest is stable. B7 last.

## What this does not cover

- Running agents from the platform, scheduling, or letting other users run benchmarks. (The
  platform's own prompt runner runs one-prompt tests only; TEST-STRUCTURE.md.)
- Changes to the kit itself, except the two kit-side gaps named in B6.4 and B6.5.
