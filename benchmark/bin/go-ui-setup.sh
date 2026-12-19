#!/bin/zsh
# Recorded UI-driver run of Tamma Desktop, judged, then imported into the test platform.
# usage: go-ui-setup.sh <task> <iteration-label>   (BENCH_SETUP 1 local, 2 Lite, 3 full; BENCH_MODEL / BENCH_ACCOUNT pick another model)
# Paths and accounts come from benchmark/kit/local.env (see local.env.example); private kit files are
# linked in by benchmark/bin/kit-link.sh.
set -u
KIT=${0:A:h:h}/kit
REPO=${0:A:h:h:h}
[ -f "$KIT/local.env" ] && source "$KIT/local.env"
SETUP=${BENCH_SETUP:-1}; MODEL=${BENCH_MODEL:-gpt-6.2-astra}; ACCOUNT=${BENCH_ACCOUNT:-codex}; TIMEOUT=${BENCH_TIMEOUT_MINUTES:-15}
TASK=${1:?task}; IT=${2:?label}
export BENCH_ROOT=${BENCH_ROOT:?set BENCH_ROOT in $KIT/local.env}
export BENCH_APP=${BENCH_APP:-$BENCH_ROOT/app/local/TammaDesktop.app}
export BENCH_CLI=${BENCH_CLI:-$BENCH_ROOT/app/local/cli/tamma}
export BENCH_KEYS_FILE=${BENCH_KEYS_FILE:?set BENCH_KEYS_FILE in $KIT/local.env}
# Sign-in folders the tracked config names as ${...} (config/*.json): the runner reads them from its env.
export BENCH_KIT_CLAUDE_HOME BENCH_CLAUDE_HOME_2 BENCH_CLAUDE_HOME_3 2>/dev/null
for need in config/setups.json config/roles.json config/ranking.json config/ui-driver.json tasks; do
  [ -e "$KIT/$need" ] || { echo "missing $KIT/$need: run benchmark/bin/kit-link.sh" >&2; exit 2; }
done
# The local build carries its own version; the kit checks the app against it, not the release pin.
# Scrub BENCH_* before invoking the tested CLI binary.
export BENCH_APP_VERSION=$(env -u BENCH_API_KEY -u BENCH_READ_KEY -u BENCH_API_URL -u BENCH_KEYS_FILE -u BENCH_PULL_CLI "$BENCH_CLI" --version | awk '{print $2}')
# A refusal before start stops the batch (no 10-minute waits on the local build).
export BENCH_STOP_ON_REFUSAL=1
# Keep task files on internal disk so macOS removable-volume TCC never stalls post-run evaluation;
# starter/ticket are pulled & hash-verified from the platform.
FROZEN=${BENCH_TASKS_DIR:-$KIT/tasks}
export BENCH_TASKS_DIR=$FROZEN
RES=$BENCH_ROOT/results-ui-s$SETUP-$IT
mkdir -p "$BENCH_ROOT/logs"
LOG=$BENCH_ROOT/logs/go-ui-s$SETUP-$IT.log
export BENCH_API_URL=${BENCH_API_URL:-http://localhost:3187}
API_URL=$BENCH_API_URL
say() { echo "[$(date -u +%FT%TZ)] $*" | tee -a "$LOG"; }
BUILD=""; [ -n "${BENCH_APP_SRC:-}" ] && BUILD=", local build $(git -C "$BENCH_APP_SRC" rev-parse --short HEAD 2>/dev/null)"
cd "$KIT"
say "start UI setup $SETUP $TASK on $ACCOUNT / $MODEL (timeout=${TIMEOUT}m)$BUILD"
caffeinate -d -i node runner/batch.mjs --name "s$SETUP-ui-$IT-$TASK" --driver ui --setup "$SETUP" --models "$MODEL" --account "$ACCOUNT" --tasks "$TASK" --runs 1 --judge --timeout-minutes "$TIMEOUT" --tasks-dir "$FROZEN" --all-roles-model --real-money-cap 15 --results-dir "$RES" >> "$LOG" 2>&1
RUN_RC=$?
say "end UI $TASK (exit $RUN_RC)"

# Every run goes into the test platform (packages/api, local API on :3187).
# bench-ingest persists and reuses $RES/.tp-batch-id so retries report `unchanged` instead of creating new batches.
mkdir -p "$RES" && touch "$RES/.tp-pending"
TP=$REPO/packages/api
TPKEYS=$BENCH_KEYS_FILE
if ! curl -s -o /dev/null "$API_URL/"; then
  say "ERROR: TEST PLATFORM NOT RUNNING at $API_URL — run in $RES was NOT imported (retry with import-pending.sh)"
  exit 1
fi
IMPORT_OUT=$(cd "$TP" && BENCH_API_URL="$API_URL" \
  BENCH_API_KEY=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))[0])" "$TPKEYS") \
  npx tsx src/cli/bench-ingest.ts --dir "$RES" --batch "ui-s$SETUP-$IT" --require-runs 2>&1)
IMPORT_RC=$?
if [ -n "$IMPORT_OUT" ]; then
  echo "$IMPORT_OUT" | tee -a "$LOG"
fi
if [ "$IMPORT_RC" -ne 0 ]; then
  say "ERROR: TEST PLATFORM IMPORT FAILED (exit $IMPORT_RC) for $RES — retry with import-pending.sh"
  exit "$IMPORT_RC"
fi
rm -f "$RES/.tp-pending"
# Imported: shrink each run's sandbox to what is kept (benchmark/README.md "Sandbox").
(cd "$KIT" && node runner/retain-runs.mjs --results-dir "$RES") >> "$LOG" 2>&1 || say "WARNING: retention failed for $RES (see log)"
exit "$RUN_RC"
