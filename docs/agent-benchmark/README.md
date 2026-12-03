# Agent benchmark: review and proposal

Written 2026-12-03. Proposal only: nothing here has been built, and no existing plan has been
changed. The owner decides first.

The goal is to make this repository the home of Tamma's **agent benchmark**: whole coding agents
(Tamma Desktop, Claude Code, Codex, Antigravity) working through a realistic ticket, measured by
hidden checks, quality checks, two judges, time, cost and how often they needed the person.

| Document | What it answers |
|---|---|
| [EPIC-REVIEW.md](./EPIC-REVIEW.md) | For every existing epic and story: keep, change or drop, and why. Where the platform's model fits the agent benchmark and where it conflicts |
| [PROPOSED-SHAPE.md](./PROPOSED-SHAPE.md) | The epics and stories the repo should have to host tasks, runners, results ingestion, comparison tables, videos and judge verdicts. What is reused and what is stale |
| [ADAPTATION.md](./ADAPTATION.md) | How each existing table, route and piece of code is reshaped to hold the kit's runs |
| [TEST-STRUCTURE.md](./TEST-STRUCTURE.md) | One-prompt tests stay; any test can also let the tested model or agent ask and get fixed answers |
| [UP-TO-DATE.md](./UP-TO-DATE.md) | Current judges, model catalog, Node and dependency versions |
| [CODE-STATE.md](./CODE-STATE.md) | Does it install, build and pass its tests today? The real output |

## In short

- **The platform was designed for a different benchmark.** It sends one prompt to one model and
  scores the answer, across 7 languages × 7 scenarios, with a blended score from 5 judge layers.
  The agent benchmark runs a whole agent for 5–60 minutes on a ticket in a git repository, with
  a simulated person answering, and reports pass/fail, quality, judges, time and cost **side by
  side**, never blended.
- **The platform should be the system of record and the viewer, not the runner.** Runs need a
  Mac (the Tamma Desktop window is driven through Accessibility and screen-recorded). The kit
  runs them and pushes its results JSON and videos to the platform.
- **Reuse by adapting:** the benchmark tables (`testBank`, `benchmarkRuns`, `benchmarkResults`,
  `judgeReviews`, `staffReviews`, `llmModels`) are reshaped to hold the kit's tasks, batches, runs
  and verdicts (ADAPTATION.md). Also the Worker + D1 + Drizzle stack, organizations and roles, API keys (for the kit to
  push results), the `/v1` API, the web shell, the test harness, and the judge-review idea.
- **One-prompt tests stay**, and every test gains an answer mode: `one_shot`, or `with_person`
  where the tested model or agent can ask and gets the owner's fixed answer, by the kit's rules.
  The 108 seeded tasks are kept; their seed scripts are broken and need fixing.
- **Up to date:** the 2025 judge panel and the 2024 model catalog are replaced (the kit's two
  judges, current Anthropic, OpenAI and Google ids); Node 20 and the major dependencies move on.
- **Drop or park:** the 3,150-task target, running agents inside the Worker, community voting,
  self-review as a score, the fixed 8-model panel, the 40/25/20/7.5/7.5 blend, billing, SSO,
  real-time and Prometheus/Grafana.
- **Code today:** the API installs, passes 69 of 69 tests and bundles for Workers. The web app
  does not build and 7 of its 8 test suites fail, because of leftover Vite/React Router files.
  A private key is committed under `packages/api/keys/`.

## Decisions the owner needs to make

1. **Where hidden task parts live.** This repo is public. Hidden acceptance checks, reference
   solutions, known-bad variants, quality checks and the `clarification_answer` must not be
   published, or the tasks are spoiled. Proposal: public parts here, hidden parts in a private
   repository (see PROPOSED-SHAPE.md, Epic B6).
2. **Whether the kit moves here** or stays in the Tamma repository and only pushes results.
3. **What is public.** Proposal: everything private to the Tamma organization by default; the
   owner publishes a batch by hand.
4. **The old plan.** Whether to mark epics 4.1, 4.6, 4.7, 5.2, 5.3, 8, 9 and 10 as dropped in
   `docs/sprint-status.yaml`, and move stale design documents to `docs/archive/`.
5. **The committed private key** (`packages/api/keys/private.pem`). Nothing in the code reads
   it. It should be removed and, if it was ever used anywhere, replaced. Removing it from the
   tree does not remove it from history.
