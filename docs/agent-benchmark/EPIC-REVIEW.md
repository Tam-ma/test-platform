# Epic review against the agent benchmark

Written 2026-12-03. Source: `docs/epics.md` (dated 2025-11-03), `docs/PRD.md`,
`docs/ARCHITECTURE.md`, `docs/BENCHMARKING-METHODOLOGY.md`, the story folders under
`docs/stories/`, the spikes, and the code under `packages/`.

## The two models side by side

| | The platform as designed | The agent benchmark (the kit) |
|---|---|---|
| What is tested | a **model**, given one prompt | an **agent** (Tamma Desktop, Claude Code, Codex, Antigravity) on a given model and setup |
| Unit of work | one prompt, one answer, seconds | one ticket in a git repository: a whole session of 5–60 minutes, with sub-agents, tools and a simulated person |
| Tasks | 7 languages × 7 scenarios × easy/medium/hard, 3,150 tasks, 3 sampled per model | a few detailed tickets on existing apps, each mixing a feature, real bugs, open product questions and work for several roles; calibrated so plain Claude Code passes at most 1 of 3 |
| Who runs it | the platform (a Worker or a Node script) | the kit, on a Mac: the Desktop window is driven by an AI person through Accessibility and screen-recorded |
| Pass/fail | test pass rate on the answer | hidden acceptance checks, `npm test`, lint and guards on what landed on `main` |
| Quality | static analysis of the code | hidden quality checks (error handling, logging with no secrets, data checks, observability), the run's own tests against known-bad variants, judge scores per heading |
| Judges | 8 fixed models, each a completion call with a role and a 12.5% weight | 2 independent agents (Fable, Neon), each in its own copy of the repository, running the tests themselves |
| Human input | staff reviews (25%) and community votes (20%) | none in the score. A simulated person answers only from the task's `clarification_answer`, the same for every agent |
| Self-assessment | the model reviews its own code (7.5%) | the agent's own "done" is recorded and compared with the judges: a **false done** |
| Final number | one blended score: 40/25/20/7.5/7.5 | no blend. Pass/fail, quality, judges, time, cost, interruptions and roles shown side by side (owner's rule: quality is never folded into pass/fail) |
| Extra measures | latency, tokens, cost | wall time, turns, tokens and cost **per role**, times the person was needed, roles used (`single_role_run`), who asked each question |
| Runs | one per model per task, monthly | 3 per agent × model × task (× setup), batches by hand |
| Evidence | stored answer | results JSON, transcripts, a screen recording per Tamma run, a timeline |

### Where it fits

- **The stack.** Workers + D1 + Drizzle is a good home for results: small rows, many reads.
  Videos fit R2.
- **Organizations and roles.** Results stay private to the Tamma organization until published.
  API keys with a permission are the natural way for the kit to push results.
- **The `/v1` API and the web shell** (Next.js, React Query, Recharts) carry over.
- **Multiple judges per result** (`judgeReviews`) is the right shape, with different columns.
- **Staff review** has a use: the owner settling a run where the judges disagree.
- **Contamination prevention** matters more, not less: the kit's hidden checks are its value.

### Where it conflicts

- **The test bank** (`testBank`: language, scenario, prompt, solution, test suite) cannot hold an
  agent task: a ticket plus a template repository, hidden acceptance and quality checks, known-bad
  variants, a fixed clarification answer, and calibration results.
- **"Language × scenario"** does not describe the tasks. One ticket covers generation, debugging,
  tests and review together. Language and kind become tags.
- **The subject is a model** everywhere (`benchmarkResults.modelId`). The agent benchmark needs
  agent, agent version, setup, orchestrator model, and the model each role ran on.
- **Execution inside the platform.** A Worker cannot drive a desktop app, record a screen or run
  a 60-minute agent session. The existing engine (`src/services/benchmark/`) shells out and is
  Node-only already.
- **Community voting and self-review as scores** break the fairness rule: every run is judged the
  same way, by checks and by the same judges.
- **The blended final score** hides exactly what the benchmark is for (did it ask before
  building, did it say done falsely, what did it cost).
- **A fixed 8-model panel** costs 4× the kit's 2 judges per run and would need each judge to be an
  agent with its own repository copy, not a completion call.

## Story by story

**Keep** = still right as written. **Change** = right idea, rewrite for the agent benchmark.
**Drop** = not needed for this goal; parked, can come back.
"Built" means code for it is on `main`.

### Epic 1: Foundation & Infrastructure

| Story | Verdict | Why |
|---|---|---|
| 1.1 Database schema & migrations | **Change** | Built, but on D1 + Drizzle, not the PostgreSQL + TimescaleDB the story describes. Rewrite to match, and add the agent-run tables (PROPOSED-SHAPE.md, B1) |
| 1.2 Authentication | **Keep** | Built (JWT, verification, reset). Follow-up: passwords are unsalted SHA-256 (`utils/crypto.ts`); move to PBKDF2 from WebCrypto |
| 1.3 Organizations & multi-tenancy | **Keep** | Built (Phase 0, PR #2). Gives private-by-default results |
| 1.4 API infrastructure & docs | **Keep** | Partly built. Add OpenAPI for the ingest and results endpoints |
| 1.5 Configuration | **Change** | Shrink to Wrangler bindings and secrets (D1, KV, R2, JWT). Nothing more is needed |

### Epic 2: AI Provider Integration

| Story | Verdict | Why |
|---|---|---|
| 2.1 Provider abstraction | **Keep** | Built (PR #4). Not used to run agents (the kit does), but useful later for summaries or re-scoring inside the platform |
| 2.2 Anthropic provider | **Keep** | Built in 2.1. Model ids in seeds and scripts are stale (`claude-3-5-sonnet-20241022`) |
| 2.3 OpenAI provider | **Keep** | Built in 2.1 |
| 2.4 Dynamic model discovery | **Change** | The kit decides which models run. Replace with a **catalog** of agents, agent versions, models and list prices, filled from ingested runs and the kit's `pricing.json`, refreshed from each vendor's `/models` list (UP-TO-DATE.md) |
| 2.5 Additional providers | **Drop** | Google is already there. Add others only when a judge or feature needs one |

### Epic 3: Test Bank Management

| Story | Verdict | Why |
|---|---|---|
| 3.1 Task repository schema | **Change** | Built for single prompts (PR #5). Reshape `testBank` to also hold kit task versions (a `format` column, tags, roles expected, calibration; see ADAPTATION.md). Their hidden parts go in the existing `solution`/`testSuite` columns (as private R2 bundles), never in the repo |
| 3.2 Task quality assurance | **Change** | The kit already does this (`verify.mjs`: untouched fails, reference passes, every bad variant fails; `verify-quality.mjs`; the calibration bar). The platform records the outcome per task version |
| 3.3 Contamination prevention | **Change** | Becomes: hidden parts only in the test bank (super admin, and the kit's API key), task versions by content hash, retire a task once it is published or passed 3 of 3 by the baseline |
| 3.4 Initial test bank (3,150 tasks) | **Change** | Drop the 3,150 target. Keep the 108 seeded one-prompt tasks, fix their seed scripts and add open questions to some (TEST-STRUCTURE.md). Agent tasks are authored in the kit |

### Epic 4: Benchmark Execution Engine

| Story | Verdict | Why |
|---|---|---|
| 4.1 Task execution engine | **Change** | For agents, the kit is the engine (it needs a Mac). For one-prompt tests, rebuild `src/services/benchmark/` as a prompt runner on `src/providers`, with the ask-and-answer loop (TEST-STRUCTURE.md) |
| 4.2 Automated scoring | **Change** | Scoring happens in the kit (`kit_checks`, quality checks). The platform stores and shows it, and recomputes only the aggregates |
| 4.3 Result storage & time series | **Change** | The core of the new plan: D1 rows per run, raw JSON in R2. "Time series" becomes "per app version" |
| 4.4 Orchestration & scheduling | **Drop** | Batches are started by hand on the Mac and share plan limits with other work |
| 4.5 Agent customization suite | **Change** | Closest to the real need: baseline vs customized = setup 0 (plain Claude Code) vs setups 1–9 (playbook × Jev). Drop its auto-optimization, apply-to-Tamma and sharing parts |
| 4.6 Cross-platform intelligence | **Drop** | Speculative, and no data model under it |
| 4.7 User benchmarking dashboard | **Drop** | Users running their own benchmarks is out of scope for now |

### Epic 5: Multi-Judge Evaluation

| Story | Verdict | Why |
|---|---|---|
| 5.1 Staff review interface | **Change** | Becomes "owner review of a run": read the diff, the verdicts and the video, settle a judge disagreement or a check dispute |
| 5.2 Community voting | **Drop** | Unfair input to a controlled benchmark |
| 5.3 AI self-review | **Drop** | Already measured differently: the agent's own "done" against the judges (false done) |
| 5.4 Elite panel (8 judges) | **Change** | Store N verdicts per run with the kit's rubric (task done, tests pass, 1–5 per quality heading, reasons). Panel size is data, not 8. The 2025 model list is replaced by the kit's judges (UP-TO-DATE.md) |
| 5.5 Score aggregation (40/25/20/7.5/7.5) | **Drop** | Conflicts with "quality is never folded into pass/fail". Replaced by agreement and false-done figures |
| 5.5 Advanced analytics (second 5.5) | **Drop** | Duplicate number, no current need |
| 5.6 Business intelligence dashboard | **Drop** | No current need |

### Epic 6: User Interface & Dashboard

| Story | Verdict | Why |
|---|---|---|
| 6.1 Public leaderboard | **Change** | Becomes the comparison tables (agent × model × task), private until a batch is published |
| 6.2 Organization dashboard | **Keep** | Small: the batches and runs of the active org |
| 6.3 Trend analysis | **Change** | Trends per agent version (for example Tamma Desktop v0.1.22 → next), later |
| 6.4 Alerts | **Drop** | No current need |

### Epic 7: API & Integration

| Story | Verdict | Why |
|---|---|---|
| 7.1 REST API | **Keep** | Built (`/v1/me`, `/v1/models`, `/v1/usage`, PR #3). Extend with ingest and results reads |
| 7.2 Webhooks | **Drop** | No consumer |
| 7.3 CI/CD integration | **Change** | Becomes the kit's ingest command. A GitHub Action can come later |
| 7.4 Data export | **Keep** | CSV/JSON of the comparison tables, matching the kit's `summary.csv` |

### Epics 8, 9, 10 (no story folders)

| Epic | Verdict | Why |
|---|---|---|
| 8 SaaS B2B (billing, quotas, SSO, white label) | **Drop** | No customers for the agent benchmark. Keep only an upload size limit on ingest |
| 9 Real-time (SSE, WebSocket, cache, live progress) | **Drop** | Results arrive after a run. Live progress of a batch could come back later |
| 10 Monitoring (Prometheus, Grafana, logging, alerts) | **Drop** | Not how Workers are run. Use Workers Logs; keep 10.5 (errors) as a line in B0 |

### Spikes (`docs/spikes/`, all "in progress" since 2025-11)

| Spike | Verdict | Why |
|---|---|---|
| Agent performance metrics definition | **Close** | Answered by the kit's results schema (`tamma-benchmark-run/2`) and QUALITY.md |
| Customization impact measurement | **Close** | Answered by the setup grid (playbook × Jev) |
| Statistical significance testing | **Keep** | Still open and needed: 3 runs per cell is thin. Decide how tables show uncertainty (proposal: counts like "1/3", never a percentage alone, and no ranking claim from one batch) |
| Cross-platform learning | **Drop** | Speculative |

### Other documents

| Document | Verdict |
|---|---|
| `docs/benchmark-research/` | Keep as background. Aider and LiveBench notes are the most relevant |
| `docs/COMPETITIVE-ANALYSIS.md` | Keep as background |
| `docs/ARCHITECTURE.md`, `INFRASTRUCTURE-OPTIONS-ANALYSIS.md`, `database-optimization.md`, `docs/database/` | Stale: PostgreSQL, Redis, Kubernetes, fly.io. Move to `docs/archive/` |
| `docs/BENCHMARKING-METHODOLOGY.md`, `test-bank-difficulty-criteria.md`, `role-based-framework-implementation.md` | Stale for the agent benchmark; keep for the prompt track, mark as such |
| `PROGRESS-SUMMARY.md`, `PROJECT-README.md`, `implementation-readiness-report-*`, `validation-report-*`, `epic-3-story-standardization-report.md`, `bmm-workflow-status.yaml` | Stale status reports. Archive |
| `packages/CLOUDFLARE_REFACTOR_PLAN.md`, `packages/web/*_REPORT.md`, `CHECKLIST.md`, `E2E_*.md` | Stale. Archive |
| `config.yaml` | BMAD config with an old absolute path. Fix the path or remove |
| `docs/sprint-status.yaml` | Update once the owner accepts the new plan |
