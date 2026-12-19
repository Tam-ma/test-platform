# Setup notes and checklist

Written 2026-12-01 against Tamma Desktop `v0.1.10`. Updated 2026-12-03 for `v0.1.21` (unattended
data-folder setup, tamma-desktop #196) and again for **`v0.1.22`** (the section below).

## Before any real run

- [x] The product owner lifts the hold: done 2026-12-03, for setup 1 only (`hold.note`).
      Setups 2–9 are still refused by their needs.
- [ ] `sh runner/get-app.sh v0.1.22`. It downloads the release, checks `tamma --version` says
      0.1.22 (#218), and makes the UI driver's bench copy (`make-bench-app.sh`).
- [ ] **Confirm the ranking.** `config/ranking.json` is a snapshot of your own app
      (`node runner/snapshot-ranking.mjs`). In v0.1.22 an account added after the snapshot is
      left out of it, so pass `--accept-partial-ranking` (see "Blockers" below).
- [ ] `node runner/selftest.mjs` and `node runner/selftest-ui.mjs` pass.
- [ ] `node runner/run.mjs --check …` (daemon) and `node runner/run.mjs --driver ui --check …`
      pass.
- [ ] `node runner/run.mjs --setup 1 --dry-run --yes` passes (9 of 9).
- [ ] The Big SSD is mounted at `/Volumes/Big`.
- [ ] Decide whether other agent sessions may run at the same time. They use the same Claude
      sign-ins as the app's accounts, so they share plan limits and can slow or stop a batch.
- [ ] Do one real run first (`--tasks a --runs 1 --yes --judge`) and read its results file
      before starting a batch.

## v0.1.22 (2026-12-03)

### What changed in the app, and what the kit does

| Change in the app | What the kit does | Recorded as |
|---|---|---|
| Unattended setup commands (#220): `tamma unattended init`, `automation-level`, `tutorial`, `ranking --accept-suggested`, `brain-configure`, `workflow-consent`, `decisions-key`, `decisions-consent`, `approvals` | Every data folder is set up with them, before any agent runs (the first agent process seals the folder). The kit no longer gives its daemon a Desktop session | `setup_record.unattended.steps` |
| `tamma --version` prints the real version (#218) | Both drivers refuse an app whose `tamma --version` is not the kit's version | `app.cli_version` |
| A clean root is fast-forwarded when automation allows the local merge (#221) | No merge by hand when the app lands the work itself. The kit checks that `main` moved | check "the work completed and landed on main" |
| Jev run settings (#212) and the eval harness thresholds (#213) | Jev setups pass `orc.chat` `jev {context_mode, thresholds}`: every Jev point acts, full context for 4–6, abstract for 7–9. Every Jev call is recorded | `jev_context`, `jev_calls` |

### #232 is not in v0.1.22: expect more tool approvals

tamma-desktop #232 ("confirmed test and lint commands run inside lists at 75") was merged three
minutes **after** v0.1.22 was published. In v0.1.22 a confirmed test command counts only when it is
the whole command line. Any list, pipe or `2>&1` (for example `cat -n README.md; npm test 2>&1 |
tail -30`) is out of scope at level 75, so the app asks the person. The UI proof run asked 6 times
for Bash calls like this. Runs on v0.1.22 therefore show more "needed the person" entries (tool
approvals) than the same runs will on the next release. Don't compare these counts across versions.
Other changes after v0.1.22 that matter here: #223 (a newly signed-in account joins every saved
ranking), #225 and #239 (more Jev points in full mode), #236 (quota reason in chat, agent fallback).

### A v0.1.22 app defect the kit works around

After a successful local merge, the completion check says `not_finished` (tasks, review,
`tests_on_base`, `ask_completed`) and never runs again. The kit's own checks then pass while the
app never says "done". Such a run is labelled **`completed_not_confirmed`**, not `failed`. Proposed
issue: "v0.1.22: after a successful local merge, the completion check says not_finished (tasks,
review, tests_on_base, ask_completed) and never runs again".

### The test seats and the owner's Jev key

- **Seat (Tamma AI setups 2, 3, 5, 6, 8, 9).** Since 2026-12-04 the benchmark signs in with its
  own test seats, never with the owner's. The kit doesn't read `~/.tamma/brain`.
  - Two seats, each enrolled once in its own folder (TammaDesktop
    `docs/guides/BENCH-TEST-SEAT.md`): `state/seats/home-paid` for the full-Brain setups (3, 6,
    9) and `state/seats/home-free` for the Lite setups (2, 5, 8).
  - Before each run, the runner locks the seat (`state/seats/<paid|free>.lock`) and stops a
    `tamma` daemon left running on the seat's own folder. It then copies `device.json`,
    `device.key` and `session.dat` into the run's `TAMMA_HOME/brain` (0600), with the refresh
    value, so the run's app renews the seat by itself. `brain.sqlite` is copied too: the app
    keeps the seat's tier and device registration there.
  - When the run ends, also when it fails, the run's `session.dat` is saved back to the seat
    folder, the run's copies are deleted and the lock is released.
  - A test seat keeps one device and each refresh value works once, so two runs can never use
    one seat at the same time. The second one is refused with a message that names the first.
  - If a run dies without cleaning up, the next run on that seat reads the lock, saves the dead
    run's `session.dat` back from its run folder, and continues. So keep that run folder until
    the next run on the seat has started.
  - The pre-run check stops the run when the seat folder is missing, isn't signed in, or has the
    wrong tier.
  - Don't run `tamma --home state/seats/home-…` commands while a run uses that seat.
  - Recorded as `seat: "test seat (paid)"` or `"test seat (free)"`, `test_seat: true`,
    `seat_tier`, and `seat_returned` (saved back, renewed during the run or not). Seat, refresh
    and key values are never written to results or logs.
  - `TAMMA_BORROWED_SEAT` is no longer set: with it the app refuses seat actions. The simulated
    person still never presses device or account buttons.
- **Jev key (setups 4–9).**
  - The owner's key is read from the Keychain **once per batch**. The runner prints "Keychain
    prompt coming: click "Allow" for "security"", and the person clicks **Allow**. Don't click
    "Always Allow": it would let anything that calls `/usr/bin/security` read the key.
  - `security … -w` writes the key straight into one 0600 file under `BENCH_ROOT`. Each run's
    `tamma unattended decisions-key --key-file` reads that file.
  - The file is overwritten and deleted when the batch ends, also on a crash or Ctrl-C.
  - At each run's end, the run folder's own Keychain entry (written by tammad) is deleted too.
  - The key never appears in argv, logs, results or timelines. Recorded as
    `jev_key: "owner (copied from keychain)"`, and `jev_key_removed`.
  - Not yet tested with the real key (the selftest uses a stand-in Keychain).

### The UI driver (`--driver ui`)

It runs the benchmark through the Tamma Desktop window, with an AI "person" clicking. See
`ui-driver/README.md`. In short:

- **Tool server.** An Accessibility tool server acts on the Tamma process only. There is no
  XCUITest and no Automation Mode banner, so the owner keeps using the Mac. Focus is handed back
  each time Tamma takes it.
- **The app it opens.** A bench copy of the release with its own bundle id
  (`dev.tamma.desktop.bench`, made by `make-bench-app.sh`). It has its own preferences,
  saved state and permission records, and no `tamma://` claim.
- **Where runs live.** Run data folders are under `~/.tamma-bench`, on the internal disk: macOS
  refuses this copy access to the external volume, and tammad exits. Projects are under
  `~/TammaBench`, because the person picks them in the macOS folder dialog.
- **Recording.** The Tamma window only, with ScreenCaptureKit.
- **The person agent** runs on its own Claude sign-in (`~/.claude-<person-login>`). It stops at once if
  that account is out of usage (`blocked_by_person_quota`).
- **What the UI driver doesn't need.** The daemon driver needs `desktop_unattended_start_and_done`;
  the UI driver doesn't, because the person approves the start and confirms the test command in
  the window.

### Blockers for setups 2–9 (v0.1.22)

| Blocks | What | Needed |
|---|---|---|
| all setups, both drivers | `provider.roles.get` starts the accounts' programs and seals the folder, so `tamma unattended ranking --accept-suggested` always fails. Accounts added after the snapshot are left out | `--accept-partial-ranking` (recorded as a confound), or a Desktop fix |
| all setups, daemon driver | No unattended way to approve a start that names a test command, or to confirm the project test command, so the completion check never says `all_done` | Desktop: let a plain client in an unattended folder answer both (`desktop_unattended_start_and_done`) |
| 4–9 (Jev) | `jev.decide` is offered only when `project.jev_reasoning` is true, and only Tamma Desktop can set it. P3–P7 act without it | Desktop: an unattended command or a run parameter |
| 4–9 (Jev) | No fitted thresholds: `config/jev-thresholds.json` is missing | `tamma-jev-eval run --live --thresholds-out config/jev-thresholds.json` |
| 4–9 (Jev), UI driver | The person sends the request in the window, so the `orc.chat` `jev` run parameter can't be set | Desktop: a per-folder Jev run setting |
| 2, 5, 8 (Lite) | Lite is not deployed (`TAMMA_LITE_URL`), and Desktop routes by seat tier | the free test seat (`state/seats/home-free`) |
| 3, 6, 9 (full) | The Brain cell's Desktop client (pause/resume) is not released, and no cell URL is confirmed | `elsa_pause_resume_client`, `brain_cell_reachable` |

## Setup 0: Claude Code with the same person (2026-12-03)

The control: plain Claude Code in one session, with the same simulated person the Tamma setups
get. Owner's rule: "if it has to guess then tamma has to guess to be fair, or you respond to
claude." It is runnable today and needs no app, no seat and no Jev key.

- **Run it:** `node runner/run.mjs --driver person --yes [--judge]`. `--setup 0` selects the same
  driver. Code: `runner/run-claude-code.mjs`.
- **Claude Code:** under setup 0, `claude_code`, in `config/setups.json`:
  - model `claude-opus-5-5`, account folder `~/.claude-<judge-login>`;
  - `acceptEdits`, with Bash allowed and the same deny list as `policy.json`;
  - no web, no MCP, no user-level settings;
  - a 40-minute cap for the whole run, replies included.
- **The person:** the UI benchmark's person (`config/ui-driver.json`: `claude-sonnet-5-5` on the
  claude-2 sign-in). When Claude Code stops, the person reads its last message and does one
  thing:
  - **answer:** it asked about the request. The reply is the task's `clarification_answer`, word
    for word, the same text Tamma's person gives to a clarification;
  - **continue:** it stopped only to ask permission. The reply is `policy.json`
    `start.nudge_text` ("Yes, go ahead and do it now."), at most `start.max_nudges` (1) times;
  - **end:** it says it is done, or that it cannot go on. No review, no hints, no "are you sure?".
  Each reply goes back on the same session (`claude -p --resume <id>`). At most 6 replies a run
  (a big task sets more in `task.json` `limits.person_max_replies`).
- **The "please confirm" rule (owner, 2026-12-03).** The person answers questions. It does not
  respond to "please confirm" or "decisions to review" in a summary that says the work is done:
  that ends the run. Only a question asked before the work is finished, or a question about the
  request in the final message, gets the answer. Once the answer has been given, "done, but
  please confirm…" ends the run as done. The same rule holds for the Tamma setups' person.
  Every exchange is in the results under `person_exchanges`; the person's own usage is under
  `person_agent` and is not counted in the run's cost.
- **Results:** `driver: "claude-code-with-person"`, `roles_used` (always one agent), and the same
  schema, checks and judges as every other setup.
- **Landing on main:** the runner commits what Claude Code left in the folder to `main`, merging
  a branch if it made one. This is recorded under `landing`.
- **Parallel runs:** `--parallel N` runs several at once but never two runs of the same task,
  since they would share the app's default port.

The earlier strict one-shot (no answers at all) is dropped. Its calibration is kept for the
record in `tasks/CALIBRATION.md`.

**Engineering quality in the report (owner, 2026-12-03).** Every setup is scored the same way,
and quality is kept separate from pass/fail:
- **hidden quality checks** per task (`tasks/<slug>/quality/`): error handling, logging (with
  seeded secrets that must never be logged), data checks and observability;
- **the run's own tests**, run against the task's known-bad variants. When most of them use the
  run's own modules and cannot run on the reference code, this heading is "not measurable" and
  the judges alone score it;
- **the two judges' 1–5 scores**: correctness, code quality, error handling, logging, tests,
  data checks and observability. The judges see the diff, the test and check output, and the
  app's logs from the check run.

See `tasks/_shared/QUALITY.md`. The report's "Side by side" table shows, per task and setup:
pass/fail, each quality heading, time, cost, person interruptions, roles used and
`single_role_run`.

**Roles in the report.** `runner/summarize.mjs` lists, per run, which agent roles took turns
(role, models, turns; from `ai.by_role`). A Tamma run with fewer than 3 distinct roles is flagged
`single_role_run`, so the report shows whether Tamma really used its team. It is a flag, not a
check on the task.

## The daemon test (2026-12-03) — not the 9-way benchmark

The setup 1 batch of 2026-12-03 is the **daemon test**. The runner drives `tammad` over its
socket, the same calls the Desktop window makes, but not through the Tamma Desktop UI (threads,
cards, clicks). The owner decided the real benchmark must drive the Desktop app like a person;
a separate agent is building that (XCUITest + Claude as the person). The daemon test does not
count as the 9-way benchmark.

Its results are in `<BENCH_ROOT>/results/daemon-test-2026-12-03/`, named `daemon-s1__…json`, each
with `"test": "daemon"` and `"driver": "daemon"`, plus `summary.md/.csv/.json`
(`node runner/summarize.mjs --dir <that folder>`). In runs that started, a `workflow.start` call
the app refused and the orchestrator then corrected was moved from `failures` to
`refused_start_calls` (the kit now records it that way itself).

## Setup 1 batch: orchestrator account (2026-12-03)

The setup 1 batch ran the orchestrator on **`claude-3`** / `claude-opus-5-5`
(`--orchestrator-account claude-3`), because the `claude` account hit its weekly limit for
`claude-opus-5-5` (resets 2026-12-05 04:59 UTC). Same model, so the measurement is unchanged
(owner's decision). Each results file records the account (`orchestrator.account`). The sub-agents
keep the app's own suggested order. Ranking snapshot `0636d40062bb` (2026-12-03), taken after the
owner added a third Claude account: claude > claude-2 > claude-3 > codex > antigravity >
opencode. With `claude` out of usage the app skips it, so in practice the sub-agents run on
`claude-2` and the reviewer on `codex` (the app avoids the coder's provider).

The `fable` judge runs on the claude-3 sign-in (`CLAUDE_CONFIG_DIR=~/.claude-<judge-login>`, in
`config/roles.json`); each verdict records the judge's `account_folder`. Judges now get exactly the
environment the kit builds: before 2026-12-03 they also inherited the runner's own shell
variables (including `CLAUDE_CONFIG_DIR`), so a judge's account folder was not what was recorded.

Running the daemon with a per-run user-session secret (`--user-session-stdin`) is accepted by the
owner for benchmark data folders only.

## What changed for v0.1.21 (2026-12-03)

The app tightened what a client other than the Desktop window may do, and how finished local
work lands. The kit follows the person's own path in each case and records it per run:

| Change in the app | What the kit does | Recorded as |
|---|---|---|
| The automation level, rankings, start approvals, decisions and tool approvals need the Desktop user session (#116, v0.1.17) | Starts its own `tammad run --user-session-stdin` with a random per-run secret on stdin and presents it in `daemon.hello`, as Tamma Desktop does. Agent processes are still refused by the daemon. The secret is never written anywhere | `app.daemon.user_session_verified` |
| Nothing runs by itself until the automation tutorial is finished (v0.1.17) | Finishes tutorial version 1 at level 75 (its three statements), as the person has in their own app | `configuration.tutorial`, a confound note |
| No work is routed to a role nobody ranked: `ROLES.NEEDS_RANKING` (#131, v0.1.13). There is no automatic order any more | For each kind of work the snapshot leaves unranked, saves the order the Roles page suggests (the signed-in accounts), as a person pressing Save without changes | `configuration.roles_ranking`, a confound note |
| The app never moves a branch the person has checked out (#199). Finished work ends "ready to merge" with a `git merge tamma/<id>` command | Runs exactly that command in the project, then "Check again" (`workflow.resume`) | a `merge_by_hand` entry under "needed the person"; every completion check under `orchestrator_done.checks` |
| "Done" is now the completion check, which the orchestrator itself answers | Takes the **last** check's verdict (`all_done` = done) | `orchestrator_done` |
| Seat, Jev key and consent through `tamma unattended` (#196) | Only for setups that need them, on a first daemon start with no session, then a restart with the session (which ends unattended mode, by design) | `setup_record.unattended` |

## What the benchmark sets, and what it leaves alone

Set inside the app, the same in every setup:

| | Value | How |
|---|---|---|
| Automation level | 75 | `governance.dial.set`, then read back |
| Orchestrator's model | `claude-opus-5-5` on the `claude` account | saved as the per-role order for the role `orchestrator` only (`desktop-orchestrator`, the id the app's Settings use), never switched |

Left to the app: every sub-agent, the account and model each one uses, and how the app reviews
work internally. There is no in-app reviewer set by the benchmark, and no extra Claude account.

Outside the app: the two judges, `fable` (`claude-fable-5-2`, through the `claude` command) and
`neon` (`gemini-4-neon-high`, through the `agy` command). Both in `config/roles.json`.

## The ranking

`config/ranking.json`, id `bcc77d821ef7`, taken from `~/.tamma` on 2026-12-01:

| Account | Tool | Account folder | Models listed | Signed in |
|---|---|---|---|---|
| `antigravity` | Antigravity | default | none | yes |
| `claude` | Claude Code | default (`~/.claude`) | none | yes, Max 20x |
| `codex` | Codex | default | none | yes (reported out of usage until 2026-12-02) |
| `opencode` | OpenCode | default | none | yes |

Saved per-role orders: **none**.

What the app does with that (its own answer, from `--check`):

| Role | The app's first choice | Its order |
|---|---|---|
| orchestrator | `claude` / `claude-opus-5-5` (set by the benchmark) | |
| researcher, analyst, planner, architect, tester, implementer, debugger, tech-writer, triager | `antigravity` / its default model | antigravity > claude > codex > opencode |
| reviewer | not the coder's account. With the coder on Antigravity, the app's rule picks `claude` / its default model | other vendors first |

Things to know about this:

- With no saved order, the app's fallback is every signed-in subscription account sorted by
  account id, each on the first model in its list, or its default model when the list is empty.
  That is why Antigravity comes first.
- "Its default model" means the app starts the tool without naming a model. The app's events
  then carry no model name, so the results show `(account default)` and the cost of those turns
  is unknown unless the tool reports a cost itself.
- For reviews the app refuses the coder's own account and puts accounts from another vendor
  first. Nothing in the benchmark touches this.
- With only one usable account the app has nobody to review and fails the work at its first
  review (`workflow.review.no_second_account`), after about 5 AI turns, without asking the
  person. The kit records this as a confound when it sees a single ready account.

The snapshot is the input the app routes by: its accounts, and its saved orders. It does not copy
sign-ins, API keys or custom environment variables. An account whose sign-in lives inside the
app's own data folder ("Separate account") cannot be reused by a fresh data folder; the snapshot
lists such accounts under `not_copied`. There are none today.

To change the ranking for the benchmark without changing your app, edit `config/ranking.json`
(`chains` takes the same shape the app saves) and note that you did. Its id changes, and the
summary shows the id, so runs on different rankings cannot be confused.

## The judges

Each judge is one non-interactive call of its own command-line tool, started in its own copy of
the finished project:

| Judge | Command | What it may do |
|---|---|---|
| `fable` | `claude -p --model claude-fable-5-2 --output-format json --json-schema … --permission-mode dontAsk --allowedTools …` | read files; run `npm test`, `npm run lint`, `node --test`, and read-only git commands. Everything else is refused without asking |
| `neon` | `agy --print … --model gemini-4-neon-high --output-format json --json-schema … --mode auto` | whatever Antigravity's auto mode allows |

Both start in a clean environment and use their tool's default account folder. To put a judge on
another account, add `"env": {"CLAUDE_CONFIG_DIR": "…"}` to it in `config/roles.json`. Extra
arguments go in `"extra_args"`.

A judge's copy has no git remote. If a judge changes a file, it changes only its copy; the
results record that it did (`changed_its_copy`).

## Checklist for setups 2–9

A setup runs only when each of its needs is listed under `needs_done` in `config/setups.json`
**and** the automatic check for that need passes. The switches in `runner/lib/setups.mjs` for
Tamma AI and Jev were written from the app's code and have never been run.

### Needed by setups 4–9 (Jev on)

- [ ] `jev_wired_as_orchestrator_reasoning` — Jev wired in as the orchestrator's reasoning step:
      the orchestrator's model prepares the Jev request (abstract only), then acts on Jev's
      answer. Today the app only has an experimental decision engine switch
      (`tammad --experimental=jev`) for a few fixed decision points.
- [x] `jev_api_key` — the owner's key from the Keychain, read once per batch (see "The test
      seats and the owner's Jev key" above).
- [x] Jev context mode, full vs abstract: the `orc.chat` `jev` run parameter (#212). Per-run
      act thresholds and outcome-change counts (#206) are still open.
- [ ] `jev_thresholds` — fitted thresholds in `config/jev-thresholds.json`.
- [ ] Jev runs on **v0.1.23 or later**. The harness writes P1 and P2 under `runs.full` (#239), and
      v0.1.22 refuses them. Before a run starts, the kit compares the file's points with what the
      app version accepts (`JEV_POINTS_BY_VERSION` in `runner/lib/setups.mjs`). If they don't
      match, the run doesn't start, and the message names the points and the minimum version.
      Add a row to that table when a release adds points.
- [ ] Jev's own usage (calls, tokens, cost) readable per run, and a decision on how it is shown:
      as its own role row ("jev") is the natural fit for the per-role table.
- [ ] Re-run the dry check with Jev on, to confirm the counts still add up.

### Needed by setups 2 and 5 (Tamma AI Lite)

- [ ] `lite_on_cloudflare` — the Lite playbook engine (TammaBrain reference pack: issue-to-pr and
      bugfix-fast) deployed on Cloudflare. `TAMMA_LITE_URL` set to it.
- [ ] `lite_endpoint_configured` — Desktop sends a free seat to Lite and a paid seat to the Elsa
      cell, with both speaking one protocol.
- [x] `desktop_signed_in_free_seat` — the benchmark's free test seat in `state/seats/home-free`
      (see "The test seats and the owner's Jev key" above). Round trip checked on 2026-12-04.
- [ ] The pack's own "done" stage and delivery mode removed, as decided: the Desktop
      orchestrator decides "done".
- [ ] Record which playbook each task started (the runner already records the workflow
      definition).
- [ ] If the Lite backend makes AI calls itself, their usage reported back per run.

### Needed by setups 3 and 6 (Tamma AI full)

- [ ] `elsa_pause_resume_client` — the Desktop client side of Elsa pause/resume, so a Brain
      workflow can hand a step to the Desktop and continue when it is done.
- [x] `desktop_signed_in_paid_seat` — the benchmark's paid test seat in `state/seats/home-paid`
      (see "The test seats and the owner's Jev key" above). Round trip checked on 2026-12-04.
- [ ] `brain_cell_reachable` — a Tamma Brain Elsa cell with the orchestrator workflows seeded,
      reachable from this computer. `TAMMA_BRAIN_URL` if it is not the default.
- [ ] The workflows in the cell frozen for the length of the benchmark, and their version
      recorded in the results.
- [ ] Server-side AI usage, if the cell makes AI calls itself, reported per run.

### Needed by every setup beyond 1

- [ ] **The same `config/ranking.json`** (same id), the same three tasks, automation level 75,
      and the same roles and policy files as the setup 1 batch. The results record all of them;
      the summary lists what was held fixed and flags a second ranking id.
- [ ] The same app version as the setup 1 batch, or setup 1 run again on the new version.
- [ ] **How "done" is signalled.** The runner takes the app's completion check
      (`WORKFLOW.COMPLETION.CHECKED`, verdict `all_done`) when the build emits one, and otherwise
      the work reaching `completed`. v0.1.10 with local workflows only gives the second. Check
      what each setup emits, and that the signal used is the same kind across the setups being
      compared (it is recorded per run as `orchestrator_done.signal`).
- [ ] **Role names.** Sub-agents are labelled by the app. Check that Lite playbooks and Elsa
      workflows label theirs with the same role names (`implementer`, `tester`, `planner` or
      `architect`, `reviewer`, …), or the per-role table will not line up across setups.
      `runner/lib/metrics.mjs` (`roleOf`) is the one place to extend.
- [ ] **New kinds of questions to the person.** The runner answers by decision kind, not by
      title, so new decisions are handled; but read the first results of each setup to see that
      every "needed the person" entry got a sensible answer.
- [ ] Work that leaves the computer. The demo projects have no git remote, so push and pull
      request steps are skipped locally. If a setup needs a remote to work at all, that changes
      the tasks and must be decided first.
- [ ] A dry check for the setup, if the remote side can be stubbed. The stand-in only replaces
      the AI accounts, not the Brain.

### Running per orchestrator model

Nothing to change. Pass `--orchestrator-model <id>`, and `--orchestrator-account <account>` if
the model is on another account of the ranking (for a Codex orchestrator:
`--orchestrator-account codex --orchestrator-model <model id>`). Add the model's list price to
`config/pricing.json`, or its cost shows as unknown.

## Not yet proven (needs a real AI call)

- The Claude account can run `claude-opus-5-5` passed as a full model id.
- Each judge can run `npm test` under its settings without stopping to ask, and prints its
  verdict in a shape the kit reads.
- The tools report a cost per turn, so turns on an account's default model get a cost.
- How long a real task takes. A result later than the on-time limit (60 minutes,
  `config/policy.json` `limits.on_time_minutes`) fails as too slow, even when it is correct. The
  kit keeps waiting up to the ceiling (180 minutes, `limits.run_timeout_minutes`) to see whether
  and when it finishes. See "Time limits" in README.md.

## What was observed about the product while building this

Not bugs unless marked. All from `v0.1.10`, by running the daemon or reading its code.

1. **The fallback order puts accounts in id order.** With Antigravity signed in and no order
   saved, every sub-agent role goes to Antigravity first, and so would the orchestrator.
   (Verified with the app's own routing simulation on the snapshot of this computer.)
2. **The app does not record which model ran when an account's default model is used.** Its
   events carry an empty model name. Cost and per-model comparison are then impossible from the
   app's own data. (Verified in dry runs; read in the code.)
3. **With one usable account the work fails at the first review, after spending about 5 AI
   turns**, without asking the person to add an account. A check before starting would save the
   turns. (Verified in a dry run.)
4. **"A different reviewer account" means a different account folder, not a different
   sign-in.** Two folders of one sign-in pass the app's rule. (From the code.)
5. **The start approval is asked even when the project's test and lint commands are known**, at
   automation level 75. A simple local change needs four answers: start, plan, review, merge.
   This matches the app's own test (`four_decisions_for_a_local_change`), so it is by design.
6. **After a run is cancelled, its worktree and branch stay behind** in the data folder and the
   project. (Seen once in a dry run that the runner stopped.)
7. **Local runs give no explicit "done" verdict.** "Done" is the work reaching `completed`. The
   completion check behind the Tam stamp is not emitted by local workflows. (From the code.)
8. **A released build cannot be driven through its interface by a test tool.** No automation
   switch, and one running copy per computer. The daemon socket is the only practical way.

## Tamma AI engine (Desktop #274, v0.1.26+)

- **Choice per setup:** setups 2, 5 and 8 run `tamma unattended engine lite`; setups 3, 6 and 9 run `tamma unattended engine full`. The step runs after `brain-configure --tamma-ai on`. The setup is refused if the app says new runs use another engine. For example, a free seat always uses Lite, so a full setup on a free seat is refused.
- **Read back:** `setup_record.app_reports` records `engine`, `engine_choice`, `engine_choosable` and `full_registered` from `brain.status`.
- **Each result:** `engine_by_run` is built from the daemon-only `TAMMA_AI.RUN.ENGINE` events: `{expected, by_run: {runId: {workflow_id, engine, requested}}, engines, engine_mismatch, mismatch_runs, note}`.
  - `engine_mismatch` is true when any root run's engine differs from the setup's engine, or when any Tamma AI run happens in a setup with Tamma AI off.
  - It is a confound, not a pass or a fail. The compare tables show it in the "Engine" column.
- **Probe:** `--check --check-engine` starts one Tamma AI run (`desktop-issue-cycle`), cancels it at once and checks which engine sealed it. It is opt-in, because the daemon begins the first step straight away, so a little agent work can happen before the cancel.

## Pending for Desktop v0.1.27 (the test-command stage)

`tamma unattended test-command` and the unattended `config.set_local project.test_command` path go away. When there's no confirmed command, `brain.run.start` returns `status: "awaiting_test_command"` with a card `task_id`. Local `adl.*` runs also wait at a `test_command` stage before Implement.

When v0.1.27 lands:
- **Daemon-driver dry run** (`run.mjs`, `dryrun/fixture.mjs`): answer the card with `tamma unattended approvals answer <id> allow`, and stop writing `.tamma/local.toml`.
- **UI driver:** the person answers the card like any other card. The general "confirm a project setting" rule in `lib/ui/person.mjs` already covers it.
- **Outcome:** a run left at `awaiting_test_command` (the card is never answered) is "not done", not a hang. Use the real event names from the v0.1.27 build.
