#!/bin/zsh
# Retry pending test-platform imports for results, results-ui-*, results-cli-local-*, and setup-0 results-* folders.
# Usage:
#   import-pending.sh [--backfill] [--all]                      # scan $BENCH_ROOT/results and results-*
#   import-pending.sh [--backfill] <dir1> [dir2 ...]            # check/import specific result folders
#
# By default, automatic scans only import folders that already have `.tp-batch-id` or an explicit
# `.tp-pending` marker written by the run wrappers/runners; pass `--all` to include untracked
# historical folders. Uses <dir>/.tp-batch-id and <dir>/.tp-imported.json so re-runs skip
# already-imported runs and retries reuse the same batch ID.
# Pass `--backfill` to ignore `.tp-imported.json` markers and re-post runs against their saved
# batch ID so NULL aggregate and per-check columns are backfilled on the server.
# Corrupt or unreadable expected run files (`s<N>__*.json`, `daemon-s<N>__*.json`, `result.json`,
# or broken JSON) fail loudly with a non-zero exit and are never silently skipped.
set -u
KIT=${0:A:h:h}/kit
[ -f "$KIT/local.env" ] && source "$KIT/local.env"
BENCH_ROOT=${BENCH_ROOT:?set BENCH_ROOT in $KIT/local.env}
TP=${0:A:h:h:h}/packages/api
TPKEYS=${BENCH_KEYS_FILE:?set BENCH_KEYS_FILE in $KIT/local.env}
API_URL=${BENCH_API_URL:-http://localhost:3187}

BACKFILL=0
ALL=0
typeset -a POSITIONAL
for ARG in "$@"; do
  if [ "$ARG" = "--backfill" ]; then
    BACKFILL=1
  elif [ "$ARG" = "--all" ]; then
    ALL=1
  else
    POSITIONAL+=("$ARG")
  fi
done

if ! curl -s -o /dev/null "$API_URL/"; then
  echo "ERROR: test platform not reachable at $API_URL" >&2
  exit 1
fi

typeset -a DIRS
if [ "${#POSITIONAL[@]}" -gt 0 ]; then
  DIRS=("${POSITIONAL[@]}")
else
  setopt null_glob
  DIRS=("$BENCH_ROOT"/results "$BENCH_ROOT"/results-*)
fi

if [ "${#DIRS[@]}" -eq 0 ]; then
  echo "No results or results-* folders found under $BENCH_ROOT"
  exit 0
fi

FAILED=0
IMPORTED=0
SKIPPED=0

for DIR in "${DIRS[@]}"; do
  [ -d "$DIR" ] || continue
  BASE=$(basename "$DIR")
  if [[ "$BASE" == *-void ]]; then
    echo "skip     $BASE (voided attempts folder)"
    SKIPPED=$((SKIPPED + 1))
    continue
  fi
  if [[ "$BASE" == results-dry* ]]; then
    echo "skip     $BASE (dry-run results folder)"
    SKIPPED=$((SKIPPED + 1))
    continue
  fi
  if [ "${#POSITIONAL[@]}" -eq 0 ] && [ "$ALL" -eq 0 ] && [ ! -f "$DIR/.tp-batch-id" ] && [ ! -f "$DIR/.tp-pending" ]; then
    echo "skip     $BASE (untracked historical folder; pass --all to import)"
    SKIPPED=$((SKIPPED + 1))
    continue
  fi
  if [[ "$BASE" == results-cli-* ]]; then
    LABEL="${BASE#results-cli-}"
  elif [[ "$BASE" == results-* ]]; then
    LABEL="${BASE#results-}"
  else
    LABEL="$BASE"
  fi
  STATE=$(node -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const dir = process.argv[1];
    const isIgnored = (x) => x.startsWith(".") || x === "summary.json" || x.endsWith(".timeline.json");
    const isExpected = (x) => /^(?:(?:daemon-)?s\d+__.*\.json|result\.json)$/.test(x);
    const v2 = [];
    const bad = [];
    for (const f of fs.readdirSync(dir).filter(x => !isIgnored(x) && x.endsWith(".json")).sort()) {
      let raw, j;
      try {
        raw = fs.readFileSync(path.join(dir, f), "utf8");
        j = JSON.parse(raw);
      } catch (e) {
        bad.push(`${f}: ${e.message}`);
        continue;
      }
      if (j?.schema === "tamma-benchmark-run/2") {
        v2.push({ f, sha: crypto.createHash("sha256").update(raw).digest("hex") });
      } else if (isExpected(f)) {
        bad.push(`${f}: unexpected schema ${j?.schema ?? "missing"}`);
      }
    }
    if (bad.length > 0) { console.log("bad:" + bad.join("; ")); process.exit(0); }
    if (v2.length === 0) { console.log("empty"); process.exit(0); }
    const markerFile = path.join(dir, ".tp-imported.json");
    if (process.argv[2] !== "1" && fs.existsSync(markerFile)) {
      try {
        const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
        const allMatch = v2.every(({ f, sha }) => marker?.runs?.[f]?.sha256 === sha);
        if (allMatch) { console.log("done"); process.exit(0); }
      } catch {}
    }
    console.log("pending");
  ' "$DIR" "$BACKFILL")

  if [[ "$STATE" == bad:* ]]; then
    echo "ERROR: $BASE has bad result file(s): ${STATE#bad:}" >&2
    FAILED=$((FAILED + 1))
    continue
  fi
  if [ "$STATE" = "empty" ]; then
    echo "skip     $BASE (no v2 run files)"
    SKIPPED=$((SKIPPED + 1))
    continue
  fi
  if [ "$STATE" = "done" ]; then
    echo "skip     $BASE (already imported)"
    SKIPPED=$((SKIPPED + 1))
    continue
  fi

  if [ "$BACKFILL" -eq 1 ]; then
    echo "import   $BASE (batch label $LABEL, backfill)"
  else
    echo "import   $BASE (batch label $LABEL)"
  fi
  typeset -a EXTRA_FLAGS
  EXTRA_FLAGS=(--require-runs)
  if [ "$BACKFILL" -eq 1 ]; then
    EXTRA_FLAGS+=(--backfill)
  fi
  OUT=$(cd "$TP" && BENCH_API_URL="$API_URL" \
    BENCH_API_KEY=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))[0])" "$TPKEYS") \
    npx tsx src/cli/bench-ingest.ts --dir "$DIR" --batch "$LABEL" "${EXTRA_FLAGS[@]}" 2>&1)
  RC=$?
  echo "$OUT"
  if [ "$RC" -ne 0 ]; then
    echo "ERROR: import failed for $DIR (exit $RC)" >&2
    FAILED=$((FAILED + 1))
  else
    rm -f "$DIR/.tp-pending"
    (cd "$KIT" && node runner/retain-runs.mjs --results-dir "$DIR") || echo "WARNING: retention failed for $DIR" >&2
    IMPORTED=$((IMPORTED + 1))
  fi
done

echo "summary: $IMPORTED imported, $SKIPPED skipped, $FAILED failed"
[ "$FAILED" -eq 0 ]
