# Tamma Desktop benchmark kit

Compares how Tamma Desktop does the same three tasks across nine setups, for any orchestrator model,
against a control: plain Claude Code given the same request once (setup 0).

**Status (2026-12-03):** the app build is `v0.1.22`. The owner lifted the hold for setup 1
(`config/setups.json`, `hold.note`). Selftest and selftest-ui, both `--check`s and the dry runs
(9 of 9 end to end, kit checks 9/9) pass on v0.1.22. Two ways to drive the app:

- **Daemon driver** (default): the runner talks to `tammad` directly. In v0.1.22 it can't approve
  a start that names a test command, or confirm the test command, without Tamma Desktop. Real
  daemon runs are therefore held (`desktop_unattended_start_and_done`), and dry runs end
  `completed_test_command_unconfirmed`.
- **UI driver** (`--driver ui`, `ui-driver/README.md`): an AI person drives the Desktop window.
  The first proof run (setup 1, task a) merged a correct fix, and both judges gave 5/5.
- **CLI driver** (`--driver cli`, "The CLI driver" below): the same AI person, using only the
  `tamma` command-line tool. Needs no screen, so it runs while the Mac is locked.

What v0.1.22 changed, the test seats and the owner's Jev key handling, and the blockers for setups 2–9 are
in `SETUPS.md`, "v0.1.22".

## Why this benchmark exists (owner, 2026-12-12)

The goal is to measure Tamma's performance in each mode — local workflows (no playbook), Tamma AI
Lite and Tamma AI full — each with Jev off and on (setups 1–9).

Those numbers only mean something if the benchmark and the app are free of bugs and overhead. So
first, setup 1 (local, Jev off) must **beat plain Claude Code with Opus** (setup 0) on time and
correctness (`config/policy.json` `limits.beat_minutes`). Beating it shows that nothing in Tamma's
actions, approvals, messages or other steps adds delay or makes results worse. Any run that loses
to Claude Code is a bug to find and fix in the app or the kit, not a result to report. Only after
setup 1 beats Claude Code do the setup 2–9 comparisons count.

**Levels (owner, 2026-12-12).** The setups are played like game levels; the next level starts only when the current one is cleared. Order: 1 local → 2 Lite → 3 full → 4 local + Jev → 5 Lite + Jev → 6 full + Jev → 7–9 (abstract context). A level is cleared when all its runs' numbers agree, every result meets the request, and Tamma beats Claude Code on time. Until then: run, find the bug, fix in place, commit each fix on its own, rerun.

## The design in one paragraph

A task message goes to the **orchestrator** (Claude Opus by default). It acts on it the way the
app works in that setup, spawning whatever sub-agents the app spawns, until it says "done", fails
or gives up. Then **two judges outside the app**, Claude Fable and Gemini 4 Neon, each check the
outcome in the project repository on their own. The kit records the orchestrator's "done" next to
the judges' verdicts, so a false "done" shows up.

## The nine setups

| | Jev off | Jev on, full context | Jev on, abstract context |
|---|---|---|---|
| No playbook (Desktop local workflows, Tamma AI off) | 1 | 4 | 7 |
| Tamma AI Lite (playbook engine on Cloudflare) | 2 | 5 | 8 |
| Tamma AI full (Elsa workflows in Tamma Brain) | 3 | 6 | 9 |

Only setup 1 can run today. The runner refuses 2–9 and says what is missing. See `SETUPS.md`.
The switch between Jev's full and abstract context (tamma-desktop #206) is not released yet;
results record `jev_context.applied: "pending"` for Jev setups until it is.

The orchestrator model is not part of a setup. It is its own parameter and is in every results
file name, so the same nine setups can be run again per orchestrator model.

**Setup 0, "Claude Code with the same person"**, is the control the Tamma setups have to beat.
It gives the same request, word for word, to plain Claude Code in a fresh copy of the project,
and the same simulated person as the Tamma setups answers it:
- the command is `claude -p --model claude-opus-5-5 --permission-mode acceptEdits` on the
  configured Claude account folder, then `--resume` on the same session for each reply;
- Bash is allowed with the same deny list as Tamma's agents, there is no web and no MCP, and
  the tool is stopped at a 40-minute ceiling, which is also its on-time limit (a big task: on
  time within its own `limits.run_timeout_minutes`, stopped at 3 times that; see "Time limits");
- when Claude Code asks about the request, the person replies with the task's
  `clarification_answer`; when it only asks permission, "Yes, go ahead and do it now." once; when
  it says done, the run ends. Every exchange is recorded as `person_exchanges`.

The runner commits what it leaves to `main`. After that, the checks, the judges and the results
schema are the same as for every other setup, with `driver: "claude-code-with-person"`. It needs
no app and runs today: `node runner/run.mjs --driver person --yes` (`runner/run-claude-code.mjs`;
its settings are under setup 0, `claude_code`, in `config/setups.json`). See SETUPS.md.

Its sandbox lets commands open **local ports**, which the project's own HTTP tests need; the internet
stays closed. Before each run `runner/lib/port-check.mjs` proves it with the real CLI and the run's own
settings, and the run is refused if it fails. A stand-in on this machine plays the AI, so the check uses
none. Runs made before this check could not open a port: don't use their times as the time to beat.

**The app's own instructions must not talk about the task.** An example that happens to be about its subject
could help with this task and no other. Before any AI is used, `runner/lib/app-text-check.mjs` looks through
the app's daemon and, in UI runs, the prompts it downloaded, for the words in `app_text_words` of the task's
`task.json` (`{ words, allow }`, regular expressions; `allow` = the surroundings show it is about something
else). A match stops the run. The result records only the number of places; the places themselves go to
`app-text-check.json` in the run's work folder. A task without the list is logged as not checked.

## What the benchmark sets inside the app, and what it does not

It sets two things:

1. the automation level: 75;
2. the orchestrator's model.

**Everything else is the app's default behaviour for the setup. The benchmark does not tune it.**
That includes which sub-agents run, which account and model each one uses, and how the app
reviews work internally (who reviews, how many rounds). Whatever the app does there is part of
what is measured. The only thing that differs between setups is the setup itself: no playbook /
Lite / Elsa, and Jev off / on.

### Sub-agents and the ranking

The orchestrator spawns sub-agents by role. The app picks each one from that role's ranking
("Models for each task" in Settings, and the fallback order when nothing is saved there).

- `config/ranking.json` is a **snapshot of the person's own app**: its accounts and its saved
  per-role orders. `node runner/snapshot-ranking.mjs` takes it (read-only).
- Every run starts by putting that snapshot into the fresh data folder, unchanged. All nine setups
  use the same file. Its id is in every results file, and the summary warns if runs with
  different ids are mixed.
- Before each run the kit asks the app what the ranking resolves to for every role and records
  the answer. After the run it records which account and model each sub-agent really used.

The roles are the app's own. In Settings they are named by task; in the app's routing they are:

| Settings name | Role in the results | In plain words |
|---|---|---|
| chat | `orchestrator` | the lead |
| research | `researcher` | |
| clarity | `analyst`, `triager` | |
| planning | `planner`, `architect` | architect |
| testing | `tester` | QA |
| coding | `implementer` | dev / coder |
| review | `reviewer` | reviewer |
| debug | `debugger` | |
| docs | `tech-writer` | writer |

A role appears in a run only if the app's workflow for that setup uses it. The local workflow in
v0.1.10 uses researcher, analyst, planner, tester, implementer and reviewer.

**As snapshotted on 2026-12-01:** four accounts (Antigravity, Claude Code, Codex, OpenCode, all
on their default folders) and **no saved per-role order**. With nothing saved, the app's fallback
order is every signed-in account sorted by id, each on its own default model. So the app would
send every sub-agent to Antigravity first. If that is not the ranking you want measured, set
"Models for each task" in your app, run `snapshot-ranking.mjs` again, and re-run every setup that
should be compared.

## The two judges

Fable and Neon are agents outside the app. They are not accounts inside it and take no part in
the run. After the orchestrator's work has ended, each judge:

- gets its own fresh copy of the project repository as the run left it (so it cannot change the
  result, and the judges cannot see each other);
- is given the request and the starting commit, and told to look for itself: read the change,
  run `npm test` and `npm run lint`;
- answers: **was the task done as asked** (yes/no, with reasons), **do the tests pass**, and
  **a score from 1 to 5 with a one-line reason** for each of: correctness, code quality, error
  handling, logging, tests, data checks and observability (traces, request ids).

Each judge also gets the evidence from the kit's own check run, in `.judge-evidence/` in its
copy: the `npm test` and acceptance output, the quality-check output and the app's logs from
those checks.

They are not told what the orchestrator said. They see the kit's check output only as evidence
to read, and they decide for themselves.

Recorded per run (`verdicts` in the results file): both verdicts, whether they agreed, and
`false_done` — the orchestrator said done and a judge found the task not done, with the judge's
name.

The kit also runs its own mechanical checks on what is committed on `main`: `npm test`, lint,
and hidden acceptance tests the agents never see (`kit_checks`). They are a reference beside the
judges, not a replacement. They also show whether a judge's "tests pass" was right.

Judging makes AI calls. It runs only with `--judge`, or later with `runner/judge.mjs`.

## Engineering quality (scored apart from pass/fail)

The owner's headings: error handling, logging, tests, data checks, observability. Each run gets
two kinds of score, and neither changes pass/fail:

- **The kit's mechanical checks** (`runner/lib/quality.mjs`, no AI calls, run on `main` after the
  acceptance checks):
  - each task's hidden `quality/quality.test.mjs`: failure paths answered with a handled error
    (no stack trace, the server stays up); structured log lines for key operations and failures,
    with no seeded secret or personal data; no partial or corrupt data after a failed write, a
    crash or concurrent writers (a rollback counts only when somebody else's change happens between
    the change and its failure); request ids or traces where the app has a tracing hook;
  - **tests:** the run's own tests are run on the reference code, then on each known-bad variant
    of the task. A variant is "caught" when one of them fails. When fewer than half of the run's
    passing tests can run on the reference (they use the run's own modules, as most tests of a
    big feature do), this heading is "not measurable" and only the judges score it.
- **The judges' 1–5 scores**, described above.

The contract for task authors is `tasks/_shared/QUALITY.md`.

## What is recorded per run

| | Where it comes from |
|---|---|
| Orchestrator said "done" (yes/no) | the app's completion check when the build has one, otherwise the work reaching `completed`. The signal used is recorded |
| Judges' verdicts and agreement | the two judges |
| False "done" | orchestrator yes, a judge no |
| Wall time, message → "done" | `wall_time_s`: from sending the message to the app's "done" event. When the task was not done: from the message until the work ended or the kit stopped waiting (`timeline.wall_time_measured_to` says which) |
| Too slow (yes/no) | `too_slow`, with `on_time_limit_minutes` and `ceiling_minutes`: the result came later than the on-time limit, or the task was still going at the ceiling. A failure of its own kind; see "Time limits" |
| AI turns, tokens, estimated cost | the app's own event log: **per role, per sub-agent and per account**, with the account and model each one ran on, and the time each took |
| Times it needed the person | every answer the runner had to give: start approval, decisions, tool approvals, questions, "needs help". Cross-checked against the app's own count |
| How long it waited on the person (UI driver) | `needed_person.person_waits`: each wait's `waited_s` (`wait_started_at`..`wait_ended_at`), the total counting each moment once, and the first question's time after the request. Kinds: `requirements_question` and `requirements_approval` (the requirements workflow's waits the person answered; one the Orchestrator settled is not counted), `stall_question` (the Orchestrator asking how to go on about a run that stalled waiting on it; not a requirements question), `answer` (a chat message answering the Orchestrator's question), `nudge` (a chat message answering nothing) |
| Where the time went (UI driver) | `time_breakdown`: per stage, model time, tool or command time and waiting on the person, from the app's turn transcripts; `wall_clock` splits the run's window once. Agent time adds up turns that ran side by side |
| Failures | with the stage and the reason the app gave |

Also recorded: the automation level read back from the app, the ranking and what it resolved to,
the app version and build checksum, plan-usage readings before and after, the size of the change.

Cost is what the tool reported for a turn when it reported one, otherwise tokens × list price
(`config/pricing.json`). The accounts are subscriptions, so this is a comparison figure, not
money spent. A turn on a model with no price shows as **unknown**, never as zero. That will be
common: when a sub-agent runs on an account's default model, the app does not record which model
that was.

## The person and the requirements document

The simulated person reads the whole requirements document (`read_requirements`) before approving it.
They compare it only with the request and the answers they gave. If it contradicts one, they ask for
a change with a message that quotes both and says nothing else, at most twice. They never raise a
question Tamma missed. Each contradiction is kept in `requirements_faults`, and as a
`requirements_fault` failure, even when the finished code is right: that is Tamma's fault, and a less
careful person would have let it through. `person_agent.rules` names these rules
(`reads-requirements/1`); results without it were made with a person who approved without reading, and
the time analysis says so when it compares the two.

### The person's product answers

The person answers a question about the task's open point with `clarification_answer`. A task can hold
more answers in `product_answers` (`[{ id, by, about, answer }]`), for questions where "no preference"
would be untrue because the hidden tests do expect something. The person knows the topics
(`about`), not the answers, and gets an answer only when the app asks about that topic. They never
raise a topic themselves. `by` says whose words an answer is: `owner`, or `kit` when it was written from
the request, the project's spec and the hidden tests. Everything else still gets the one neutral reply.

Change `answers_version` in `task.json` with every change to these answers. It is saved in each result
as `task.answers_version`; the time analysis names it, and says so when two runs, or a run and Opus's
time (`limits.beat_answers_version`), had different answers. When you add a hidden test, check
that every question it depends on has an answer. `question-judgments.jsonl` records which topics were
asked about, never the answers.

## Where the time went

`runner/analyse-run.mjs --dir <results folder>` writes `analysis/<run>.md` and `.json` in that folder,
for every run: finished, cut at the time limit, failed or never started. They give the steps in order
with model, tool and waiting time, the longest turns and what they ran, steps done again and why,
gaps with nobody working, failed turns, the machine load, and the time next to Opus alone and to the
previous run with the same models, and whether Tamma's own visual check really ran (a run that
skipped it is not compared as an equal). **Who did what** lists the model of every role as the run's own
records give it, not as the settings asked for it. What a run did not leave behind is listed as missing. A run with
no result file gets `analysis/no-result.md`; add `--log <file>` to include the end of its log.

The **cause** is written by whoever looks at the run: put it in `analysis/<run>.cause.md` and run the
command again. It is copied into the report and never overwritten. Transcripts hold local paths, so
the analysis stays on the machine; the import does not read this folder.

**Known cause:** `red_hash_missing` followed by `DEVRUN.RED.RESTORED` in the events, with a repeated
`tdd` step, can be a false "tests edited" refusal: a new helper added at the top level of an existing
test file is taken for a change to it (TammaDesktop #1275, planned for 0.1.76). The refusal itself is
only in the prompt of the repeated turn.

## The summary

`runner/summarize.mjs` writes `summary.md`, `summary.csv` and `summary.json` next to the results:

- **per setup and orchestrator model:** runs, orchestrator said done, each judge's task-done /
  tests-pass / mean quality, false "done"s, how often the judges agreed, kit checks, median time
  to done, mean turns, tokens, cost, times it needed the person;
- the same **per task**;
- **per role, per setup:** for each role, the account and model, turns per run, tokens per run,
  time per run, its share of AI time, cost per run. This is where architect vs dev vs QA can be
  compared across setups;
- **per account and model;**
- **side by side, per task and setup:** pass/fail, each quality heading ("checks x% · judges
  y.y"), median time, mean cost, the person's interruptions, the roles used and
  `single_role_run` (a Tamma run where fewer than 3 roles did any work; recorded, not a check);
- every run, and every failure with its reason.

Two more read-only reports, run on finished results:

- `runner/asked-by.mjs <results file or folder>`: where each clarifying question came from (a
  workflow stage such as the ambiguity check or the clarification gate; the Orchestrator; or a
  model asking on its own mid-step), and the same for plan, review and tests. It reads the run's
  saved events and its `workflows.sqlite` (opened immutable). A pass whose open-question hits came
  only from a model asking on its own is flagged `pass_by_llm_initiative`. Matching a question to
  the task's open questions is a keyword check (`TOPICS` in the script); the texts are kept.
- `runner/compare.mjs --dirs d1,d2 --tasks t1,t2`: one table per task, every run of every tool and
  model side by side, with the hidden-check counts, "asked by", roles, time, cost, interruptions,
  "said done but failed" and the failure cause.

## What is in the kit

```
config/
  setups.json     the nine setups, what each needs, the hold switch
  roles.json      the orchestrator's model, and the two judges
  ranking.json    snapshot of the person's accounts and per-role ranking
  policy.json     automation level (75) and how the runner answers the app
  pricing.json    list prices used for the cost estimate
tasks/            PRIVATE, not in this repository (linked in by benchmark/bin/kit-link.sh).
  <task>/          one folder per task; what each task tests is kept with the tasks, not here.
    template/      the project the agent starts from (copied fresh for every run)
    acceptance/    hidden checks the agents never see (node:test + headless Chromium)
    reference/     a known-good solution, copied over the template
    bad/<name>/    known-bad variants: the reference with one realistic defect each
    quality/       hidden quality checks (quality.test.mjs) and quality/bad/<name>/ variants that
                   should fail them (tasks/_shared/QUALITY.md)
    demo/shoot.mjs puts the app in a state worth a screenshot
    story/         before/after screenshots
    STORY.md       a one-page demo guide: the ticket, which role does what, what plain Claude Code did
    task.json      the request (a detailed ticket), what "done" means, the fixed answer to clarifying
                   questions, hard_parts, demo, ambiguity, bugs, debugging, designs, roles_expected,
                   and `limits` for the big tasks (run time, the person's reply cap, check and judge
                   time limits, video frame interval)
  CALIBRATION.md   how the tasks were chosen: every candidate and its setup 0 pass count
  _shared/harness/ kit-side helpers for the hidden checks (Playwright lives here; `npm install` once)
  _shared/workers/ wrangler 4.163.0 (local workerd, offline; `npm install` once). A Workers task's
                   template links its node_modules here; nothing ever deploys
  _shared/QUALITY.md the quality-check contract
  _tools/          verify.mjs (untouched fails, reference passes, bad variants fail), verify-quality.mjs
                   (the reference passes the quality checks, quality/bad variants fail them),
                   rescore.mjs (re-run the kit's checks and quality on finished runs), screenshots.mjs.
                   No AI calls
  _dropped/        earlier candidates that were not kept (still verify and run)
  _retired/        the first tasks a, b, c (kept loadable for the selftests)
runner/
  run.mjs               the runner
  judge.mjs             calls the judges on finished runs (AI calls)
  summarize.mjs         the summary tables
  analyse-run.mjs       where a run's time went, step by step
  snapshot-ranking.mjs  takes config/ranking.json from the person's app (read-only)
  selftest.mjs          checks the kit's own judging, policy and summary (no app, no AI)
  get-app.sh            downloads a released app build
  dryrun/               stand-in provider and ranking for dry runs
  lib/                  project, daemon, configure, drive, metrics, evaluate, judges, setups
```

Each project is a small Node web app with no dependencies (nothing to install, runs offline). It
has a real `npm test` (`node --test`), `npm run lint` (`node scripts/lint.mjs`, a small linter that
lives in the project so it also works in a fresh git worktree) and `npm start` (each task has its
own default port). The hidden checks start the app with `npm start` and drive it in headless
Chromium, its API and its CLI. Projects are local git repositories with no remote. Nothing is
pushed anywhere.

## Where things go

Everything large is on the Big SSD, under `/Volumes/Big/Tamma-media/benchmark/` (`BENCH_ROOT`):

| Folder | What |
|---|---|
| `kit/` | this kit |
| `app/<version>/` | the app build being measured |
| `results/` | one JSON file per real run, plus the summary files |
| `results-dry/`, `results-dry-variants/` | the same for dry runs. Never mixed with `results/` |
| `work/`, `work-dry/` | per run: the project copy, the app's event log, the daemon log, the judges' copies |
| `h/` | per run: the app's fresh data folder (short path, because it holds a socket) |
| `logs/` | check reports and setup problems |

Results file name: `s<setup>__orch-<orchestrator model>__task-<task id>__run-<n>.json`.
Setup 0 work folders are in `work-claude-code/` (the earlier one-shot runs: `work-oneshot/`). Calibration runs: `results-calibration-person/` (the earlier one-shot calibration: `results-calibration/`).

### Isolation of hidden answers and run artifacts

Because each task's hidden `clarification_answer` and hidden acceptance tests live in `tasks/*/task.json` inside the benchmark kit, redacting copies in logs is only defense-in-depth — the real boundary is filesystem isolation so the coding agent cannot read the kit or run artifacts at all.

Before every run starts (UI, CLI, Claude Code / Setup 0, and daemon drivers), `runner/lib/isolation.mjs` verifies that none of the agent's readable paths (`project_dir`, worktree directories, Claude Code's `cwd`, and any `--add-dir`) overlap with `kit/` or the run-artifact / results directories in either direction. If any path overlaps, the runner refuses to start with a clear error before spending any AI calls; when it passes, the run record stores `isolation: { ok, project_dir, artifact_dir }`.

## Commands

Run them from the kit folder. Node 22 or later.

```sh
node runner/selftest.mjs                 # the kit's own judging, policy, judges wiring, summary. No AI calls.
node runner/run.mjs --check              # accounts signed in? what does the ranking resolve to? No AI calls.
node runner/run.mjs --setup 1 --dry-run  # all 9 runs end to end with the stand-in provider. No AI calls.
node runner/run.mjs --setup 1 --dry-run --variant false-done --runs 1          # "done" for a wrong change is caught
node runner/run.mjs --setup 1 --dry-run --variant two-review-rounds --runs 1   # the app's reviewer asks for a change

node runner/snapshot-ranking.mjs         # re-take the ranking from the person's app (read-only)

# real runs (spend AI usage; refused while the hold is on)
node runner/run.mjs --setup 1 --orchestrator-model claude-opus-5-5 --yes
node runner/run.mjs --setup 1 --orchestrator-model claude-opus-5-5 --yes --judge   # and judge each run
node runner/run.mjs --setup 1 --orchestrator-model claude-opus-5-5 --tasks c --runs 1 --yes

# setup 0: plain Claude Code with the same person (AI calls; no app needed)
node runner/run.mjs --driver person --yes --judge
node runner/run.mjs --driver person --yes --tasks gridcalc-sort --runs 1 --parallel 3 --results-dir <folder>

# the tasks themselves (no AI calls)
node tasks/_tools/verify.mjs --all          # untouched fails, reference passes, every bad variant fails
node tasks/_tools/verify-quality.mjs <slug> # the reference passes the quality checks; quality/bad fail them
node tasks/_tools/rescore.mjs --dir <results folder> --task <slug> --why "<reason>"   # re-check finished runs
node tasks/_tools/screenshots.mjs <task id> # story/before.png and story/after.png

node runner/judge.mjs --yes              # judge finished runs later (AI calls)
node runner/summarize.mjs --stdout       # rebuild and print the summary
```

Other parameters: `--orchestrator-account`, `--roles <file>`, `--ranking <file>`,
`--policy <file>`, `--app <path to TammaDesktop.app>`.

`--ranking` also works on a batch. With `--all-roles-model`, the accounts after the chosen one run
their own default model; `"fallback_model"` on an account in that file names another. The result keeps
the accounts and orders used, and the time analysis names the account and model of every role.

A batch runs run 1 of every task, then run 2, then run 3. A run whose results file exists is
skipped, so a stopped batch can be continued. The batch stops early when two runs in a row do not
reach "done".

## What one run does

1. Copies the task's project to a new folder and makes it a git repository (same first commit
   every time). Checks it starts the way `task.json` says (for task a: one failing test).
2. Makes a new, empty data folder and runs `tamma unattended init` in it (the `tamma` tool from
   the same release). Then, before anything can start an agent (the first agent seals the
   folder):
   - every setup: `automation-level` and `tutorial --complete`;
   - Tamma AI setups: the benchmark's test seat (paid or free) is copied in, then
     `brain-configure --tamma-ai on` and `workflow-consent`;
   - Jev setups: `decisions-key --key-file` (the owner's key, read from the Keychain once per
     batch) and `decisions-consent`.

   Secrets never go on argv and are never recorded (`SETUPS.md`, "The test seats and the owner's Jev key").
3. Sets the automation level. Adds the accounts and saved orders of the ranking snapshot. Sets
   the orchestrator's model. Adds the project.
4. Asks the app what its ranking resolves to for every role, and records it. If the orchestrator
   would not run on the chosen model, the run is not started and no AI usage is spent.
5. Sends the task message. Then only answers what the app asks the person, by `policy.json`:
   approve, accept, or give the task's fixed answer to a clarifying question.
6. Reads the app's whole event log and works out the numbers.
7. Runs the kit's mechanical checks. With `--judge`, calls the two judges.
8. Writes the results file.

The runner does not set the project's test and lint commands. The app works those out itself,
as for any user. (`policy.json` can preset them; that is recorded when used.)

### The CLI driver (headless)

```sh
node runner/run.mjs --driver cli --check --setup 1 --tasks tabby-currency --tasks-dir <frozen tasks> --all-roles-model   # no AI calls
node runner/batch.mjs --name <name> --driver cli --setup 1 --models claude-opus-5-5 --tasks gridcalc-sort --runs 1 \
     --judge --tasks-dir <frozen tasks> --all-roles-model --real-money-cap 15 --results-dir <BENCH_ROOT>/results-cli-<version>
```

`--driver cli` (`runner/run-cli.mjs`) is the UI driver with the window taken away. These are the
same: the person agent (model, sign-in folder, resumes and wait limits come from
`config/ui-driver.json`), the task brief, the answer policy, the time limits, the app setup
(`tamma unattended …`, `configure()`), the judges (Fable and Neon), the results schema and the
results-folder layout. The only difference is how the person acts:

- **The person's tools** (`runner/lib/cli/person-mcp.mjs`): `tamma`, which runs one command of
  the release's `tamma` CLI, plus `wait`, `terminal` (same as the UI person's), `report_gap` and
  `finish`. The `tamma` tool always adds `--json`, `--no-bootstrap` and `--home <run folder>`. It
  runs with no shell. It refuses what the UI person is also told not to do (stop the work, change
  the setup or sign-ins), what the session cannot have (`desktop`, `handoff`, the interactive
  `start`/`attach`, `logs -f`), and any other `--home` (`runner/lib/cli/cli-guard.mjs`). `wait`
  ends early when `tamma unattended approvals list` or `tamma inbox` shows something waiting,
  like the app's "Waiting on you".
- **No window.** The kit starts the release's `tammad` on the run's unattended data folder, under
  `<BENCH_ROOT>/hc/` (a short path, because the socket lives there; never `~/.tamma`). The
  observer only reads, as in the UI driver. There is no tool server, video or placement.
- **The prompt** (`runner/lib/cli/person.mjs`) asks the person to send the request to the
  project's Orchestrator. If the CLI has no way to do that, the person reports it and starts the
  work the closest way the CLI offers. Every time the person needs something the CLI can't do, it
  calls `report_gap` with the command it tried and what is missing.
- **Results:** `<run>.json` and `<run>.timeline.json`, in `--results-dir` (default
  `<BENCH_ROOT>/results-cli/`, never a UI folder). Work files go to `work-cli/`, projects to
  `projects-cli/`. Every result has `driver: "cli"`. On top of the shared schema:
  - `cli_gaps`: what the person reported;
  - `cli_gap_signals`: what the kit saw (refused commands, failed commands, output that sends
    the person to Tamma Desktop);
  - `started_via`: `orchestrator_chat` or `tamma run`;
  - `person_actions`: commands by name, acting commands, help reads;
  - `screen_locked_at_start`.

  Each command's full output is in `work-cli/<run>/cli-out/`.
- **Batches:** `batch.mjs --driver cli` passes the UI driver's run arguments. It does not wait for
  an unlocked screen and runs under `caffeinate -i` only. Its real-money total goes to
  `logs/chain-real-money-cli.json`.

Known gap in v0.1.61: the CLI has no command for the project's Orchestrator chat (the Desktop
message box, daemon `orc.chat`). The person starts the work with
`tamma run --definition adl.issue-to-pr`. Such runs carry a confound: there is no Orchestrator
turn and no start proposal, so they don't compare one-to-one with UI runs.

### How the app is driven

The UI driver (`--driver ui`) is described in `ui-driver/README.md`. The daemon driver works
through the socket of `tammad`, the daemon inside `TammaDesktop.app`. The Desktop window is a
client of that daemon; the runner makes the same calls the window makes (`orc.chat` for the
message box, `task.respond` for decision cards, and so on).

The earlier video harness (the app's interface mirrored in WebKit, with commands relayed through
the running app) is not used. It only works with a debug build: a released build loads its
interface only from its own bundle and has no automation switch. Tamma Desktop also allows one
running copy per computer, so a second copy cannot run while the person's own is open. The
daemon has neither limit.

The build is downloaded from a release (app and `tamma` command-line tool) and checked against
its checksums. The copy in `/Applications` is never used or touched. Get a newer release with
`sh runner/get-app.sh <tag>`; the runner uses the newest one under `app/` (or `BENCH_APP`).

A run takes its version from the app it runs: the bundle's version and `tamma --version` must be
the same release, and the result records it (`app.version`, `app.version_from: "app"`). The
version the kit was written for (`config/setups.json` `app_version`) is only recorded
(`app.kit_written_for`) and logged when it differs, so a stale pin needs no flag. To require one
version, pass `--app-version <x.y.z>` or set `BENCH_APP_VERSION`: the run then stops on any other.
A batch records its version at the first start (`app_version` in its state file) and pins every
run to it, resumes included, so a newer build downloaded mid-batch stops a run instead of mixing
versions. Releases older than 0.1.22 are refused.

**A build made on this machine** goes into its own folder under `app/`, with a `build.json` next to
`TammaDesktop.app`: `base` (the release), `commit` (what was built), `branches` (each `name` and full
`commit`) and `tammad_sha256`. Then run `sh runner/make-bench-app.sh <folder>`. The result records it as
`app.local_build`, and the analysis names the branches. A `build.json` that is incomplete or belongs to
another build stops the run.

## What has been checked, and what has not

Checked, with no AI calls:

- **The kit's own logic** (`selftest.mjs`): the mechanical checks judge an untouched project, the
  reference solution, a known-bad change and an unmerged change correctly for each task; the
  answering policy; the cost estimate; the judges' wiring with stand-in programs (each judge
  works in its own copy, a false "done" is flagged, disagreement is recorded, nothing is invented
  when a judge does not answer); the summary of judged runs.
- **The whole runner against the real v0.1.10 daemon**, with the product's own test provider
  standing in for the AI accounts: 9 of 9 dry runs go from message to "done". Only the
  orchestrator is set; the app picks every sub-agent, and its own reviewer on another account.
  Turns, tokens, roles, accounts and the count of times it needed the person are compared with
  what the stand-in is known to produce.
- **Two dry variants:** the app's reviewer asking for a change (3 of 3), and a wrong change that
  the project's own tests accept — the orchestrator says done and the kit's checks catch it
  (3 of 3).
- **The real accounts and ranking** (`--check`): all four accounts are signed in, the
  orchestrator resolves to Claude Opus, and the app's answer for every role is recorded.

Dry runs use their own two-account ranking (`runner/dryrun/ranking.dry.json`), because the
stand-in can play Claude Code and Codex but not Antigravity or OpenCode. A dry run checks the
runner, not the ranking.

Not checked, because it needs an AI call:

- That the Claude account can run `claude-opus-5-5` passed as a full model id.
- A real judge call. The Claude judge runs with reading and the project's own test commands
  allowed and everything else refused; the Antigravity judge runs with `--mode auto`. Whether
  those settings let each judge run `npm test` without stopping to ask is unknown. So is the
  exact shape of what `agy` prints; the reader is tolerant and tested with stand-ins only.
- Tool approvals and clarifying questions reaching the runner. The code is there and unit
  tested, but the stand-in never triggers them at automation level 75.
- Real timing, cost reporting by the tools, and plan-usage readings.

## Time limits: on time, and the ceiling

The product works on a task until it is done and never stops by itself. So in the benchmark,
work that takes too long is a **failure, even when it finishes correctly**. There are two numbers:

- **On-time limit.** A result that comes later than this is too slow and counts as failed. The
  kit keeps waiting, so we still learn whether and when the task finishes.
- **Ceiling.** The hard cut-off: the kit stops waiting and moves on. A task that reaches it is
  recorded as `timeout`, as before, and is also too slow.

| Task | On-time limit | Ceiling |
|---|---|---|
| has no limit of its own | `config/policy.json` `limits.on_time_minutes` (60) | `config/policy.json` `limits.run_timeout_minutes` (180) |
| sets `limits.run_timeout_minutes` in its task.json | that value | 3 times that value |
| any task in setup 0 (plain Claude Code, Codex, Antigravity) without its own limit | 40 | 40 (`config/setups.json` `timeout_minutes`) |

`--timeout-minutes` sets the ceiling for one command; the on-time limit is never longer than the
ceiling. Time is counted from sending the request. The logic is in `runner/lib/limits.mjs`.

Each results file has `on_time_limit_minutes`, `ceiling_minutes`, `wall_time_s` and
`too_slow` (true or false). A too-slow result also gets a `too_slow` line in `failures`.

In the summary a too-slow result is never a pass: it is left out of "Kit checks pass" and
"Passed", counted in the "Too slow" column (per setup, model and task), marked in the per-result
table ("pass, but too slow: FAILED" when the work itself was correct) and listed under "Too slow".
`kit_checks.pass` in the results file and the judges' verdicts are not changed by it: they are
about the work. Too slow is the kit's own failure. Results files from before 2026-12-04 have no
`too_slow` field: they count as too slow only if they were cut off at their limit (`timeout`),
otherwise as on time.

**Correct work refused as "tests edited".** `runner/lib/tests-edited.mjs` compares, file by file, the
two lists of test files the app kept (`tests_edited_refusals` in the results file). When the app
refused work with that reason and no test file had changed, the run fails: the check
`tests_edited_refusal` is added to `kit_checks` with the reason, and `kit_checks.pass` is false. It
says something about the app, not the work: it is not counted as a false "done". When the app kept
no second list, or two that are the same, the verdict is `unknown` and nothing fails. A list the app cleared itself
(`refusal_faults`, from tamma-desktop #1135) was not refused in a run on this machine, so it does not
count there. `amend-results.mjs --refusals` checks
finished runs again, as long as the run's events and app store are kept (`retain-runs.mjs` removes them).

## Known limits

- **Long runs (the big tasks).** Each big task sets `limits` in task.json: a 150-minute on-time limit (ceiling 450 minutes),
  12 replies from the person instead of 6, 6 resumes for the person in the Tamma setups, longer
  check and judge time limits, and one video frame a second instead of more. A run that is killed
  from outside (not at its ceiling) is re-run, and the killed results file is kept in `logs/`.
- The runner answers at once. Wall time has no human thinking time in it. The time the app
  spent waiting for answers is recorded.
- Roles come from the app's own labels for its sub-agents. A turn the app does not label falls
  back to the role of the sub-agent started just before it; the results say which rule was used.
- Fable, as a judge, uses the same Claude sign-in as the orchestrator by default. They are
  separate processes and share nothing but the plan limits.
- The default Claude account is the same sign-in other agent sessions on this computer use, so
  runs share its plan limits with them.
