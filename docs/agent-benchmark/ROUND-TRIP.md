# Verify a Gridcalc result

From the repository root, use a benchmark API key with `bench:pull` in `BENCH_API_KEY`. Set `BENCH_API_URL` if the API is elsewhere than localhost port 3187.

```sh
task=gridcalc-sort@a9daf3fc26aa5955ae805ace69ba3b01cc57a2d2817a30db25d41aa34eda43ed
npm run bench -- pull "$task" pulled
node benchmark/bin/baseline.mjs pulled run-1 "$task" patch-baseline openai "$BENCH_MODEL" one-shot 1
```

The baseline reads `OPENAI_API_KEY` from the environment. Supply the exact model ID in `BENCH_MODEL`. The output directory must be new. A successful patch application produces an ungraded result, a Git diff, and a timeline.

The evaluator must grade that checkout using the private frozen checks and write the measured boolean to `kit_checks.pass` in `run-1/result.json`. Place the corresponding QuickTime recording in `run-1/video.mov`. Keep the evaluator material outside the model workspace.

For local storage, apply the API's D1 migrations and start Wrangler in `packages/api`. For a deployed Worker, provision the private R2 bucket bound as `BENCH_RAW`. Create a real batch using `POST /v1/bench/batches`. With an ingest key in `BENCH_API_KEY` and a separate read key for the same organization in `BENCH_READ_KEY`, run:

```sh
node benchmark/bin/verify-upload.mjs run-1 "$BENCH_BATCH_ID"
```

The verifier posts the graded result twice and checks that its stored ID and pass/fail agree. It uploads each artifact twice, requires the second upload to report unchanged, then downloads and hashes every artifact. The artifact route is `/v1/bench/batches/:id/runs/:result/artifacts/:kind`, where `:result` is the database ID returned by ingest. Each kind is immutable for the logical run. Single uploads support up to 16 MiB per artifact. Use a short recording of the benchmark app alone and inspect it for private information before upload. Downloads are private to the organization. A changed result submitted through ingest keeps its result ID, artifact metadata, and publication-review state.
