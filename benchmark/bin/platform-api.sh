#!/bin/zsh
# Start the test platform API on the live benchmark data (BENCH_STATE_DIR in benchmark/kit/local.env).
# Usage: platform-api.sh [--port 3187] [--check]     (--check: check the data folder, start nothing)
# Don't use `npm run dev` for this: it opens the checkout's own, separate database.
set -u
KIT=${0:A:h:h}/kit
[ -f "$KIT/local.env" ] && source "$KIT/local.env"
export BENCH_STATE_DIR=${BENCH_STATE_DIR:?set BENCH_STATE_DIR in $KIT/local.env}
API=${0:A:h:h:h}/packages/api
[ -f "$API/node_modules/tsx/dist/loader.mjs" ] || { echo "ERROR: run npm ci in $API first" >&2; exit 1; }
# One process, not the tsx wrapper: a signal to this script must reach the code that stops wrangler.
exec node --import "$API/node_modules/tsx/dist/loader.mjs" "$API/src/cli/platform-api.ts" "$@"
