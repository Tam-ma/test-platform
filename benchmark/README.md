# Benchmark

Runs the Tamma Desktop agent benchmark and imports the results into the test platform
(`packages/api`, `/v1/bench`).

| Path | What |
|---|---|
| `kit/` | The benchmark kit: runner, public config, the AX UI driver. See `kit/README.md` and `kit/SETUPS.md`. |
| `bin/go-ui-setup.sh`, `bin/go-ui-local.sh` | Entry points: one recorded UI run, judged, then imported. |
| `bin/import-pending.sh` | Retry imports that did not reach the platform. |
| `bin/kit-link.sh` | Links the kit's private files into `kit/`. |
| `bin/bench.mjs`, `bin/baseline.mjs`, `bin/import-results.mjs` | Task pull CLI, baseline harness, result importer. |

## Private files

This repository is public. These parts of the kit never go in it, and `kit/.gitignore` keeps them out:

- `kit/config/roles.json`, `ranking.json`, `ui-driver.json`, `setups.json`: account names and sign-in
  folders. Each has a sanitized `*.example.json` next to it showing the shape.
- `kit/tasks/`: the tasks, including hidden acceptance tests, reference solutions and clarification answers.
- `kit/state/`: test seats and other machine state. A seat's sign-in is in the keychain, scoped to the
  seat folder's path, so the seats stay where they are and are linked, never moved or copied.
- `kit/data/`, and two tests that name task-specific ambiguities
  (`runner/ambiguity-scoring.test.mjs`, `runner/check-live-judgment.mjs`).
- API keys: `BENCH_KEYS_FILE` points at a JSON file outside the repo.

Set up once per machine:

```bash
cp benchmark/kit/local.env.example benchmark/kit/local.env   # then fill in the paths
benchmark/bin/kit-link.sh                                     # links $BENCH_PRIVATE_KIT/* into kit/
```

## Run one benchmark

```bash
BENCH_SETUP=1 BENCH_ACCOUNT=opencode BENCH_MODEL=opencode-go/glm-5.4 \
  benchmark/bin/go-ui-setup.sh roombook-move my-label
```

Same flags, result schema (`tamma-benchmark-run/2`), judges and auto-import as the kit had before it
moved here. The API must be running on `BENCH_API_URL` (default `http://localhost:3187`) for the import.

## Sandbox, cleanup and the leak audit

`kit/runner/lib/sandbox/` keeps each run inside its own folders and checks afterwards that it did.
(PR 3 wires it into the runner; until then the runner behaves as before.)

**One root per run.** `beginRun({ runId })` creates:

| Root | Default | Holds |
|---|---|---|
| main | `/Volumes/Big/bench-live/runs/<run_id>` (`BENCH_RUNS_ROOT`) | work dir, `home/` (HOME), `tmp/` (TMPDIR), `xdg/*`, `cache/` (cargo home, target and build dirs, npm, pnpm, bun, yarn, pip), frames, logs, the sandbox profile |
| local | `~/.tamma-bench/runs/<run_id>` (`BENCH_LOCAL_RUNS_ROOT`) | the app home (`TAMMA_HOME`) |
| projects | `~/TammaBench/<run_id>` (`BENCH_PROJECTS_ROOT`) | the project the app works on |

The app home and project are on the internal disk because macOS privacy prompts (TCC) stall the app
on a removable volume. `sb.env()` points HOME, TMPDIR, XDG and every cache at the main root. The person
agent and the judges get `sb.env({ keepHome: true })`, because their CLI logins live in the real HOME.

**Process containment.** The tracker records every process the run starts: tracked pids and process
groups, their descendants, and any process whose cwd or command line points into a run root. It samples
every few seconds, so a child that detached from a parent that exited is still caught. At the end
(pass, fail, timeout, or Ctrl-C through `endOnSignals`) `sb.end()` sends SIGTERM to all of them, waits
10 s, then SIGKILLs the rest. A survivor counts as a leak.

**Write sandbox.** `sb.wrap(cmd, args)` runs a program under a `sandbox-exec` profile that allows
writes only inside the run roots (plus `/dev/null` and terminals); reads are allowed. Children inherit
the profile. `sb.shims({ name: realPath })` writes PATH shims so tools that another program starts
(the app's agents) run sandboxed too. The UI driver runs outside the sandbox but writes only into the
run root.

**Leak audit, fail-closed.** `beginRun` takes a snapshot of listening ports, this user's processes, and
the files in the HOME top level, `~/.cache`, `~/Library/Caches`, `$TMPDIR` and the `/Volumes/Big` top
level. `sb.end()` takes the same snapshot after the kill and compares. Each of these is a leak:

- a run process still alive;
- a port still listening that a run process opened;
- a new or changed file outside the roots, unless another process (not this run) holds it.

A file the run wrote or holds is moved into `<root>/leaks/`. A new file that nothing holds is still a
leak but is left in place, because on a shared Mac it may belong to someone else. A file another
process holds is listed under `unattributed` and is not a leak. The result goes to
`<root>/machine-leaks.json` and, once wired in, into the run result as `machine_leaks`. A run with a
leak is a `setup_problem`, never a pass.

**Retention.** After judging and import, `retain(rr)` keeps only the result JSON, the timeline, the
`.mov`, `tamma.db` (with `-wal`/`-shm`), the judge outputs and `machine-leaks.json`. It deletes the rest
of the main root and all of the local and projects roots. `sweepOld()` runs at startup and removes run
roots older than 24 hours that were never retained and have no live process.

## Tests

`cd benchmark/kit && node --test runner/*.test.mjs` (CI job "Kit (node tests)"). Tests that need the
private config skip when it is not linked. `runner/sandbox.test.mjs` covers the tree kill (grandchild and
detached child), the audit (stray HOME file, listener and process), retention, the startup sweep and
the write sandbox (macOS only).
