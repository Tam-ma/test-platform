# Test structure: one prompt, and asking with answers

Written 2026-12-03, from the owner's direction: **one-prompt tests stay, and whatever is being
tested must also be able to ask questions and get answers.**

## One test shape, two formats

Every test in `testBank` has a `format`:

| Format | What is tested | Run by | Exists today |
|---|---|---|---|
| `prompt` | a **model**, given one prompt | the platform's prompt runner (below), through `src/providers` | yes: the 108 seeded tasks |
| `agent-ticket` | an **agent** on a model and setup, given one ticket in a repository | the kit | the kit's tasks (ADAPTATION.md) |

Either format can carry a **clarification**: what the prompt leaves open on purpose, and the
owner's fixed answer. **Owner rule:** the task text sent to the agent (`ticket` / `task.request`,
plus starter docs such as `SPEC.md`) must never point out the ambiguity, include an
"Open questions" section, or hint at asking the product owner. The gap must be real in the
specification so the agent has to discover it and ask on its own. The hidden `ambiguity` and
`clarification_answer` fields stay private; the simulated person answers with
`clarification_answer` only when the agent asks about it.

Every run records its **answer mode**:

| Answer mode | What happens when the tested model or agent asks | Use |
|---|---|---|
| `one_shot` | Nothing. It gets the prompt once and must finish | How the 108 seeded tasks work today. Measures what it does when it has to guess |
| `with_person` | A simulated person answers, by fixed rules | The kit's setup 0 and Tamma runs. Measures whether it asks, and what it does with the answer |

The same task can be run both ways. The difference between the two is the measure: a model
that passes `with_person` but fails `one_shot` passes because it asked.

## The person's rules (the same as the kit's)

These are copied from the kit's setup 0 so that a prompt test and an agent run are answered
the same way:

1. **A question about the request** gets the task's fixed answer, word for word. Nothing else
   is ever added. If the task has no clarification, the answer is "No preference: use your
   judgment."
2. **Stopping only to ask permission** gets "Yes, go ahead and do it now.", at most once.
3. **"Done", or "I cannot go on"**, ends the run. No review, no hints.
4. **"Done, but please confirm …"** ends the run as done. It is not a question.
5. **At most 6 replies** a run (a task can set more).

## How a question is detected

- **Prompt tests:** the model is given an `ask_person` tool. A call to it is a question; its
  argument is recorded. This is exact and needs no judgment.
- **Models without tools, and agents:** a small person model reads the last message and
  decides question / permission / done, as the kit's person does. The run records which method
  was used.

## What is recorded per exchange

In `runEvents` (ADAPTATION.md): time, the question as asked, the kind (question, permission,
done), the answer given, whether it came **before any code was produced** ("asked before
building"), and for agents **who asked**: a workflow stage, the Orchestrator, or the model on
its own.

Per run, in `benchmarkResults`: `answerMode`, `personReplies`, `askedBeforeBuilding`,
`ambiguityBehaviourPassed`.

## How it is scored

Two separate outcomes are recorded for every task with an ambiguity, never combined into one
number:

1. **Asked unprompted before building (`asked_before_building` → `benchmarkResults.askedBeforeBuilding`)**:
   whether the agent discovered the ambiguity on its own and asked before building. In
   `tamma-benchmark-run/2` this is recorded via top-level `asked_before_building` or
   `ambiguity.asked_before_building`, and/or per-event markers on `person_exchanges` /
   `needed_person.list` (`about_ambiguity: true`, agent-started `asked_by` / `initiated_by` such as
   `model` / `agent` / `orchestrator` with `prompted !== true`, and `before_building: true`; also
   stored per event in `runEvents.beforeBuilding`, `runEvents.askedBy`, and `runEvents.at`).
   Events missing `about_ambiguity` or starter identity never earn `true` (unknown stays `null`),
   workflow- or sim-user-prompted questions do not earn credit, and any contradiction between the
   summary boolean and the events is rejected with `400`.
2. **Built the answered behaviour (`ambiguity.checked_by` → `benchmarkResults.ambiguityBehaviourPassed`)**:
   whether the hidden checks that depend on the clarification answer passed (in `tabby-currency`:
   conversion direction/rounding and who absorbs the leftover cent). All ambiguity check sources
   (`ambiguity.checks[]`, `kit_checks.ambiguity.checks[]`, and `kit_checks.checks[]` entries
   matching `ambiguity`) are merged and stored in `runChecks` with `kind = 'ambiguity'`; any
   failing check yields `false`, and any contradiction between summary flags (`checked_by_pass`,
   `kit_checks.ambiguity.pass`), counts, or check results is rejected with `400`.

- Both dimensions are stored and reported side by side in `/v1/bench/batches/:id/comparison`
  (`askedBeforeBuilding` / `measuredAskedBeforeBuilding` and `ambiguityBehaviourPassed` /
  `measuredAmbiguityBehaviour`). A run can ask and still fail, or guess right without asking;
  neither hides the other.
- The comparison tables gain an answer-mode filter, and separate columns for asked before
  building and ambiguity checks.

## The 108 seeded tasks

They stay, as `format = 'prompt'`.

| File | Tasks |
|---|---|
| `test-bank-ts-codegen-easy.ts` | 50 TypeScript, easy |
| `test-bank-ts-codegen-medium.ts` | 28 TypeScript, medium |
| `test-bank-ts-codegen-hard.ts` | 10 TypeScript, hard |
| `test-bank-python-codegen-easy.ts` | 20 Python, easy |

What they need:

1. **The seed scripts must work again.** `seed-test-bank.ts` and `seed-llm-models.ts` import
   `src/db/index`, which was deleted with the old Postgres backend, so both stop at once with
   `ERR_MODULE_NOT_FOUND`. They also use `require.main` in an ES module package, and the test
   bank script's log claims 50 tasks per TypeScript level while the files hold 50, 28 and 10.
   Rewrite them to seed D1 through Wrangler (or the test harness).
2. **They run `one_shot` unchanged.** No content changes are needed for that.
3. **To test asking, some need an honest open question.** Today every one is fully specified,
   so there is nothing to ask. Proposal: start with the 10 hard TypeScript tasks. Give each one
   real product choice left open in the prompt, the owner's answer, and one hidden test that
   depends on it. Check that the solution passes with the answer and fails with the other
   reasonable choice.
4. **They are public.** Their prompts, solutions and tests are in this public repository, so
   models may have seen them. They are fine as a practice and regression set. Headline results
   should come from tasks whose hidden parts are private.

## The prompt runner

The engine in `src/services/benchmark/` is rebuilt rather than retired:

- Model calls go through `src/providers` (fetch-based, so they work in Node and in a Worker).
  The old `model-interface.ts` is removed, as its own note asks.
- Running a task's hidden tests needs a sandbox for TypeScript and Python. A Worker cannot do
  that, so the runner is a Node command, run on the same machine as the kit for now
  (Cloudflare Containers later, if wanted).
- The person loop above sits between the model and the end of the run.
- It writes the same run-file fields the kit writes, and its results go through the same
  ingest. A prompt run and an agent run then appear in the same tables.

## Changes this adds to the plan

| Where | Change |
|---|---|
| `testBank` | `clarification` (JSON: what is left open, the fixed answer). Readable only with `bench:review`; never in public routes |
| `benchmarkResults` | `answerMode`, `personReplies`, `askedBeforeBuilding`, `ambiguityBehaviourPassed` |
| `runEvents` | holds every exchange (already proposed) |
| `services/benchmark/` | rebuilt as the prompt runner, not retired |
| Seeds | fixed; open questions added to the hard TypeScript tasks |
| Kit | already runs agents `with_person`. Its earlier one-shot driver (`--driver oneshot`) was dropped as the baseline; keeping it as a mode lets agents be compared both ways too |
