# Benchmark

Runs the Tamma Desktop agent benchmark and imports the results into the test platform
(`packages/api`, `/v1/bench`).

| Path | What |
|---|---|
| `kit/` | The benchmark kit: runner, public config, the AX UI driver. See `kit/README.md` and `kit/SETUPS.md`. |
| `bin/go-ui-setup.sh`, `bin/go-ui-local.sh` | Entry points: one recorded UI run, judged, then imported. |
| `bin/platform-api.sh` | Start the platform API on the live benchmark data. |
| `bin/import-pending.sh` | Retry imports that did not reach the platform. |
| `bin/kit-link.sh` | Links the kit's private files into `kit/`. |
| `bin/bench.mjs`, `bin/baseline.mjs`, `bin/import-results.mjs` | Task pull CLI, baseline harness, result importer. |

## Private files

This repository is public. The kit's config (`kit/config/*.json`: roles, ranking, UI driver, setups)
is in it, so a config change is reviewed like code. It names no sign-in folder or person: accounts
have neutral labels (`claude-2`, `claude-3`), and each sign-in folder is a `${BENCH_...}` variable
that `kit/local.env` sets (`BENCH_KIT_CLAUDE_HOME` for the person agent and the claude judges,
`BENCH_CLAUDE_HOME_2` and `_3` for the app's extra Claude accounts). An unset variable stops the
run (a dry run needs none). `local.env` must export them; the go-ui scripts do. Taking a new
snapshot (`runner/snapshot-ranking.mjs`) writes each account's folder back as the one exported
`BENCH_<TOOL>_HOME_<n>` variable that names it, and stops before writing if a folder has no such
variable or an account id is not a neutral label (`--rename "<app name>=claude-4"`).

**Push with `node benchmark/kit/runner/check-push.mjs --push`.** It refuses results and self-test folders, run
files, nested git repositories and paths in a person's home folder, in any commit that is not on origin
yet. CI checks pull requests the same way, but by then the commits are already public.

These parts of the kit never go in the repository, and `kit/.gitignore` keeps them out:

- `kit/tasks/`: the tasks, including hidden acceptance tests, reference solutions and clarification answers.
- `kit/state/`: test seats and other machine state. A seat's sign-in is in the keychain, scoped to the
  seat folder's path, so the seats stay where they are and are linked, never moved or copied.
- `kit/data/`, and two tests that name task-specific ambiguities
  (`runner/ambiguity-scoring.test.mjs`, `runner/check-live-judgment.mjs`).
- API keys: `BENCH_KEYS_FILE` points at a JSON file outside the repo.

Set up once per machine:

```bash
cp benchmark/kit/local.env.example benchmark/kit/local.env   # then fill in the paths
benchmark/bin/kit-link.sh                                     # links tasks/, state/, data/ into kit/
```

## Run one benchmark

```bash
BENCH_SETUP=1 BENCH_ACCOUNT=opencode BENCH_MODEL=opencode-go/glm-5.4 \
  benchmark/bin/go-ui-setup.sh roombook-move my-label
```

Same flags, result schema (`tamma-benchmark-run/2`), judges and auto-import as the kit had before it
moved here. The API must be running on `BENCH_API_URL` (default `http://localhost:3187`) for the import.

## Start the platform API

```bash
benchmark/bin/platform-api.sh           # port 3187; --port <n> for another
benchmark/bin/platform-api.sh --check   # check the data folder and migrations, start nothing
```

It serves the data in `BENCH_STATE_DIR`, set in `kit/local.env`. **Do not use `npm run dev` for the
real results:** that opens the checkout's own `packages/api/.wrangler/state`, a separate database, so
results look lost and imports go to the wrong place. The script stops with a reason if the folder
holds no benchmark database or can't be written, if the database and the checkout's migrations
differ, if another server already uses the folder, or if the port is taken. It never creates,
migrates or resets data. Back up the folder before you apply a migration.

## Before the app starts: login probes

Each real run checks, with one cheap call each, that every login it depends on can answer:

- the person agent's and each judge's CLI login (`login probe:`);
- the account the app's orchestrator runs on (`config/ranking.json` account and the chosen model),
  through the CLI the app drives for it: `claude`, `codex`, `agy`, `opencode` or `kimi`
  (`account probe:`).

A login that cannot answer (signed out, payment due, out of usage) stops the run before the app
starts: the run is a `setup_problem` with the CLI's own error and, when the CLI says, the reset time
(`login_probe` and a `provider_quota` or `login` failure in the setup-problem file). The batch then
stops with a `STOPPED` notice instead of spending runs on it. A CLI that is not installed is reported
as not probed, never as a refusal. Each run probes again (one cheap call per login; runs are separate
processes).

## A run that did not start always says why

When the app never starts the work (`outcome: not_started`), the result always has a typed failure.
If the app's accounts are out of usage (an account `exhausted` or at 100 % after the run, a failover
chain exhausted, or the app or the person saying so, e.g. "Check your provider connection"), it is
`provider_quota`, with each account's state (`accounts`: status, used %, reset time). Otherwise it is
`not_started` with the last thing the app and the person said.

## Sandbox, cleanup and the leak audit

`kit/runner/lib/sandbox/` keeps each run inside its own folders and checks afterwards that it did.
The UI driver (`run-ui.mjs`) uses it for every run. Settings are in `config/ui-driver.json` under
`sandbox` (all optional; see `kit/runner/lib/run-sandbox.mjs`): `enabled` (default on;
`BENCH_SANDBOX=0` turns it off for one run), `wrap_checks` (the kit's own checks run under the write
sandbox; default on), `wrap_agents`, `wrap_kit_agents` and `app_write_roots` (default on; see "Agents
under the write sandbox" below), `agent_writable` (extra folders the agents may write) and `ignore`. The result records `machine_leaks` and
`sandbox.run_root`; the import stores the audit as a `machine_leak` check, and the web compare page
shows runs with setup problems and runs that left files or processes. For the length of a run the
runner's own TMPDIR and cache variables point into the run root, so everything the kit starts (the
project's baseline `npm test`, git, npm) writes its temp files there. Before this, the roombook
project's tests left a `roombook-*` folder in the real `$TMPDIR` on every run. The app and its
daemon get their temp and cache folders under the run's local root (`<local>/ext/`) on the internal
disk, because macOS does not let the app use the external volume.

A run stopped by Ctrl-C, SIGTERM or SIGHUP is still stopped and audited; it is written to
`logs/interrupted-ui__<run>.json` (not a result, so the batch runs it again). A result is written
with `sandbox.audit: "pending"` and gets the audit right after; the import fails the leak check of a
sandboxed run whose audit never finished. A `--check` run's sandbox is removed when its audit is clean.

**One root per run.** `beginRun({ runId })` creates:

| Root | Default | Holds |
|---|---|---|
| main | `/Volumes/Big/bench-live/runs/<id>` (`BENCH_RUNS_ROOT`) | work dir, `home/` (HOME), `tmp/` (TMPDIR), `xdg/*`, `cache/` (cargo home, target and build dirs, npm, pnpm, bun, yarn, pip), frames, logs, the sandbox profile |
| local | `~/.tamma-bench/runs/<local_id>` (`BENCH_LOCAL_RUNS_ROOT`) | the app home (`TAMMA_HOME`); a short id (`r` + 12 hex), because the daemon socket lives in it (104-byte limit) |
| projects | `~/TammaBench/<id>` (`BENCH_PROJECTS_ROOT`) | the project the app works on |

`<id>` is the run id made safe for a folder name; a run id longer than 32 characters is cut and gets
a hash suffix. Every folder name is computed from the run id alone.

The app home and project are on the internal disk because macOS privacy prompts (TCC) stall the app
on a removable volume. A base on `/Volumes/<name>` must be a mounted volume, not a folder on the system
disk. `sb.env()` points HOME, TMPDIR, XDG and every cache at the main root. The person agent, the judges
and the app get `sb.env({ keepHome: true })`: HOME and the XDG config/data dirs stay, because their
sign-ins live there; temp files and caches still go to the run root.

**Process containment.** The machine is shared, so a process is the run's only with proof:

- a pid the runner tracks (what it starts; the app's pid) or a descendant of one;
- an orphan (parent launchd) that started after the run began, with its cwd or command line in a root
  (a dev server an agent detached);
- the app, adopted as the parent of its daemon, whose command line names the run's data folder;
- a process that started after the run in the process group of a run process (a daemon that forked
  twice). The runner's own group is never used.

Each process is identified by pid and start time, checked again before every signal, so a reused pid
is never signalled. A process that is in a root only by cwd or command line but descends from
something else (a shell a person opened there, another agent) is a bystander: it is remembered for
the whole run, listed, and never signalled, even after its parent exits. The tracker samples every 2 s, so a child whose parent exits is still known. At the end
(pass, fail, timeout, or Ctrl-C/SIGTERM/SIGHUP through `endOnSignals`) `sb.end()` sends SIGTERM to
all of them, waits 10 s, then SIGKILLs the rest. A survivor counts as a leak.

**Write sandbox.** `sb.wrap(cmd, args)` runs a program under a `sandbox-exec` profile that allows
writes only inside the run roots (plus `/dev/null` and terminals); reads are allowed. Children inherit
the profile. The profile also denies writes to itself, the shims and the run's records, and denies
Apple events, opening apps through LaunchServices, launchd jobs and preference writes, so a sandboxed
program cannot write elsewhere through another program. `sb.shims({ name: realPath })` writes PATH
shims so tools that another program starts (the app's agents) run sandboxed too. The UI driver runs
outside the sandbox but writes only into the run root.

**Leak audit.** `beginRun` takes a snapshot of listening ports, this user's processes, and the
top-level entries of HOME, `~/.cache`, `~/Library/Caches`, `$TMPDIR`, `/tmp` and the `/Volumes/Big`
top level. `sb.end()` takes the same snapshot after the kill and compares. A leak is:

- a run process still alive;
- a port still listening that a run process holds;
- a new top-level entry outside the roots that the run is tied to: a run process had it open for
  writing or holds it, its name carries the run id, or it links into a root;
- an audit that could not see (ps or lsof failed at the end, three tracker samples in a row failed,
  a scanned folder vanished): fail-closed.

A file the run wrote, holds or links from is moved into `<root>/leaks/`. A folder, or an entry tied
only by its name, is reported and left in place. Other
new entries and listeners are listed under `unattributed` and never touched. On this Mac other
programs create temp folders and lock files all the time (a 90 s idle check found a dozen), so failing
the run for them would fail every run. The audit sees new top-level entries only, not writes inside
folders that already exist (`~/.npm`, `~/.config/...`); the write sandbox is what prevents those.
The result goes to `<root>/machine-leaks.json` and, once wired in, into the run result as
`machine_leaks`. A run with a leak is a `setup_problem`, never a pass.

**Retention.** After judging and import, `retain(rr)` marks the root retained, then keeps only the
result JSON, the timeline, the `.mov`, `tamma.db` (with `-wal`/`-shm`, copied to `app/`), the judge
outputs and `machine-leaks.json`, at the top level or in `work/`. It deletes the rest of the main
root and all of the local and projects roots. `sweepOld()` runs at startup and removes run roots that
were never retained, whose heartbeat (`.alive`, written by the runner every 30 s) is older than 24
hours, and that no process uses. A run that ended normally (`.ended`) but is not retained yet is
waiting for judging or import: it is kept up to 14 days. A run root with a leak is never discarded
early; it stays as the evidence until retained or swept. What it deletes is always `<base>/<id>`, recomputed from the bases,
never a path read from a file the run can write; the main root goes last.

In the entry scripts, `kit/runner/retain-runs.mjs --results-dir <dir>` runs after a successful import
and retains the roots its results name (`sandbox.run_root`). `batch.mjs` runs the sweep when it
starts.

**Known limits.**

- The app home and the project stay on the internal disk (TCC), under `~/.tamma-bench/runs/` and
  `~/TammaBench/`; only the main root is on `/Volumes/Big`.
- The person agent, the judges and the app keep the real HOME (their sign-ins live there); their temp
  files and caches move into the run root.
- codex and agy as the app's agents are confined by their own Seatbelt profile only, and Claude Code's
  own file edits by Tamma's permission rules, not the OS sandbox (see "Agents under the write
  sandbox"). The result lists these in `agent_write_sandbox_gaps`.
- macOS does not let one process read another's environment, so processes are tied to the run by
  ancestry, start time, process group, cwd and command line, never by an environment tag.

## Agents under the write sandbox

Every AI agent of a run writes only inside the run root and its own sign-in folders (sessions, token
refresh, logs). Each agent has its own profile, so one cannot write another's sign-in. The sign-in
folders are derived per CLI (`signinPaths` in `kit/runner/lib/run-sandbox.mjs`):
`CLAUDE_CONFIG_DIR` (or `~/.claude` and `~/.claude.json` with its lock and temp files), `CODEX_HOME`
(or `~/.codex`), `~/.local/share/opencode` and `~/.local/state/opencode`, `~/.kimi-code` (but not
its `bin`, which holds the kimi program), `~/.gemini`. Nothing else outside the run is writable:
not `~/.config/opencode` (its plugins and commands run in later starts outside the sandbox), and
not the agent programs themselves. The kit never creates a sign-in folder. Keychain items (Claude
Code's tokens on macOS) are written by `securityd`, not by the agent, so a token refresh works.

- **The person agent and the judges** (`wrap_kit_agents`): the kit starts each under its own profile
  (`sandbox/kit-<name>.sb`). The judges' `npm test` runs inside it too. Claude Code's per-command cwd
  files go to the run (`CLAUDE_CODE_TMPDIR`). The agy judge is not wrapped: it may apply its own
  Seatbelt profile. The result lists them in `kit_agent_sandbox`.
- **The app's agents** (`wrap_agents`): PATH shims in `<local root>/agent-sandbox/bin` (internal
  disk; the app cannot use the external volume) run opencode and kimi under their profiles
  (`agents-<cli>.sb`). A shim starts the program by the path PATH gave (version managers pick the
  tool from that name) and logs each start with its arguments (`agent_sandbox.started` and
  `started_clis` in the result). opencode always gets `--standalone` (unless it was given
  `--standalone` or `--server`), so it never attaches to a background `opencode serve --service`
  outside the run.
- **claude, codex and agy inside the app** are not wrapped. Tamma runs every shell command of a claude
  agent through its own `sandbox-exec` profile, and codex and agy apply their own. macOS cannot nest
  two Seatbelt profiles: a process in one cannot apply another (`sandbox_apply: Operation not
  permitted`, even under `(allow default)`).
- **The app's own write cap** (`app_write_roots`): the kit starts the app with
  `TAMMA_SANDBOX_WRITE_ROOTS` set to the run's worktrees folder (`<app home>/worktrees`) and its
  project folder, both made first (Tamma Desktop with tamma-desktop#895; an older app ignores it). With
  it, Claude's shell commands and Codex's writable roots stay inside those folders. The roots leave
  out the main root (the app cannot reach `/Volumes`, and a missing root makes the app refuse the run),
  the run's local root (it holds the app home, which the app refuses as too broad) and the sign-in
  folders (the CLIs write their sign-ins themselves, outside this sandbox; a root there would only
  let their commands write them). The result records `app_write_roots`.
- **The write probe**: while the app runs Claude turns, the kit reads each turn's launcher config
  (`<app home>/sandbox/launchers/<id>.json`, up to 10 turns) and runs the app's own
  `tammad tamma-sandbox-exec` with the same policy but its own marker files, so the app's proof that
  Claude's commands went through the sandbox is never touched. A config is used only if it is an
  owner-only file next to its launcher, names the app's own `tammad`, and has its run folder inside
  the run; otherwise nothing is run and it counts against the result. Each write reports its own exit
  status from inside the sandbox, so "blocked" means the command ran and the write failed: a control
  write to the turn's scratch folder (must be written), one to the home folder and one to `/tmp` (must
  be blocked), and one to the write root outside the run folder (written only when the app applied
  the roots). It removes what it wrote, and anything a killed probe left, before the audit. The result
  records `write_sandbox_probes`. An app without the roots still holds commands to the run folder:
  Tamma's default policy writes only the turn's worktree and scratch folder. A run whose folder is
  outside the write roots (its agent could not write its own work) becomes a setup problem.
- **Seat runs** use the shared seat folder as the app home, so the run folder is not inside the run:
  the probe refuses it and claude stays `app-profile-uncapped`.
- **`agent_write_sandbox`** in the result says what held the app's agents, from evidence:
  `run-root` (every agent the app ran started through a shim, or is claude with every usable probe
  showing its commands held inside the run and no config refused), `app-profile-uncapped` (it ran
  codex or agy, or claude without that evidence or with its own `binary`), `uncapped` (an agent ran
  outside the shims: an account with its own `binary`, a driver with no known CLI, no shim, or no
  start in the log; or a probe wrote outside the run), `off` (`wrap_agents` off).
  `agent_write_sandbox_gaps` lists what stays open: Claude Code's own file edits (gated by Tamma's
  permission rules, not the OS sandbox); that the kit relies on the app's own check that each
  command went through its launcher and trusts the configs it probed (an agent that can write the
  app home could write one); codex (its sandbox also lets commands write `/tmp`); and agy (no write
  cap in the app).
- The account probe runs the orchestrator's CLI under the same profile and temp folders as in the
  run, so a profile that breaks a CLI is caught before the app starts.

## Tests

`cd benchmark/kit && node --test runner/*.test.mjs` (CI job "Kit (node tests)"). Tests that need the
private tasks skip when they are not linked. `runner/sandbox.test.mjs` covers ownership (whole-path matching, pid
reuse, bystanders), the tree kill (grandchild and detached child), adopting the app, the audit (stray
HOME file, listener and process), retention, the startup sweep and the write sandbox (macOS only).
