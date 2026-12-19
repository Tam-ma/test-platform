# Gridcalc cmp7 and Claude Code

Four private local records, one attempt per setup. Time is the kit's `wall_time_s` for Desktop and Claude Code's reported harness duration for the baseline. Test quality is the fraction of five seeded bugs caught by the candidate's tests.

| Harness | Setup | Main model | Time (min) | Kit checks | Hidden acceptance | Test quality |
| --- | --- | --- | ---: | --- | --- | ---: |
| Tamma Desktop 0.1.64 | 1 · local | gpt-6.2-astra | 10.04 | Pass | 42/42 | 2/5 (40%) |
| Tamma Desktop 0.1.64 | 2 · Lite | gpt-6.2-astra | 17.62 | Fail | Failed, count unavailable | 0/5 (0%) |
| Tamma Desktop 0.1.64 | 3 · full | gpt-6.2-astra | 17.65 | Fail | Failed, count unavailable | 0/5 (0%) |
| Claude Code | One-shot | claude-sonnet-5-5 | 2.68 | Pass | 42/42 | 1/5 (20%) |

Local passed correctness but exceeded the 5.7-minute on-time target. Lite and full had a 20-minute ceiling. Both ended with workflow status `running`, an unchanged main branch, failed hidden acceptance checks, and no new tests. Their full start-to-end intervals, including harness overhead, were 21.04 and 21.05 minutes. Claude Code also reported minor Haiku usage. Its recording is a candidate-app demo. The Desktop recordings cover the UI runs.

## Import

Create a batch once via `POST /v1/bench/batches`. Set `BENCH_API_URL` and `BENCH_API_KEY` (scope `bench:ingest`) and reuse that batch ID on retries.

```sh
node benchmark/bin/import-results.mjs "$KIT_RESULT_FOLDER" "$BATCH_ID"
node benchmark/bin/import-results.mjs "$BASELINE_PROOF_FOLDER" "$BATCH_ID" --baseline
```

The recorded UI files already use the v2 run schema. The importer identifies Desktop as the harness, preserves measured timings, kit checks and failure reasons, quality checks and judge verdicts, and uploads the sibling recording unchanged. It converts the timeline to private NDJSON containing the request timestamp and timestamped tool and application event names. The timeline excludes free text, screenshots and tool arguments. Run records retain scrubbed check details, failure reasons and judge evidence. Original recordings can show visible screen content and are private to the organization, with publication review initially false. Single videos up to 96 MiB are supported.

## Gaps for the kit

- Desktop records lack an immutable task version or starter checksum. They are stored as unversioned. The comparison is by ticket slug; identical starter bytes across the four runs cannot be verified from cmp7.
- Failed acceptance checks carry failure text but no structured passed/total counts in these run JSON files. The successful run carries the count in its detail string. Emit numeric counts for both outcomes.
- Lite and full record the workflow as still running and omit a structured end reason. Separate a harness timeout from workflow completion, and label active task time, ceiling and total elapsed time explicitly.
