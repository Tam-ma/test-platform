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

## Tests

`cd benchmark/kit && node --test runner/*.test.mjs` (CI job "Kit (node tests)"). Tests that need the
private config skip when it is not linked.
