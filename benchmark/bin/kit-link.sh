#!/bin/zsh
# Link the kit's private files into benchmark/kit. They never go in this public repository.
# usage: kit-link.sh [<private kit dir>]   (default: $BENCH_PRIVATE_KIT from benchmark/kit/local.env)
# Links (never copies, never writes into the private dir):
#   tasks/, state/, data/, runner/ambiguity-scoring.test.mjs, runner/check-live-judgment.mjs
# The config (config/*.json) is in the repository; a config link left from before is removed and the
# tracked file restored.
# The seats in state/seats stay at their own path: their sign-in is in the keychain, scoped to it.
set -eu
KIT=${0:A:h:h}/kit
[ -f "$KIT/local.env" ] && source "$KIT/local.env"
SRC=${1:-${BENCH_PRIVATE_KIT:-}}
if [ -z "$SRC" ] || [ ! -d "$SRC" ]; then
  echo "kit-link: no private kit dir (pass one, or set BENCH_PRIVATE_KIT in $KIT/local.env)" >&2
  exit 2
fi
SRC=${SRC:A}
if [ "$SRC" = "${KIT:A}" ]; then
  echo "kit-link: source and target are the same directory ($SRC)" >&2
  exit 2
fi
for rel in config/roles.json config/ranking.json config/ui-driver.json config/setups.json; do
  dst="$KIT/$rel"
  if [ -L "$dst" ]; then
    rm "$dst"
    git -C "$KIT" checkout -- "$rel" || { echo "kit-link: could not restore the tracked $rel" >&2; exit 1; }
    echo "restored tracked $rel (was a link)"
  fi
done
for rel in tasks state data runner/ambiguity-scoring.test.mjs runner/check-live-judgment.mjs; do
  if [ ! -e "$SRC/$rel" ]; then echo "kit-link: missing $rel (skipped)"; continue; fi
  dst="$KIT/$rel"
  if [ -L "$dst" ]; then rm "$dst"
  elif [ -e "$dst" ]; then echo "kit-link: $dst exists and is not a link; leaving it" >&2; continue; fi
  ln -s "$SRC/$rel" "$dst"
  echo "linked $rel"
done
