#!/bin/sh
# Downloads a released Tamma Desktop build into <BENCH_ROOT>/app/<version>/ and checks it against
# the release's own checksum list. The copy in /Applications is never touched: it is the person's
# own install and may be running.
#
# Two assets: the app (it holds tammad, the daemon the runner drives) and the command-line tools
# (`tamma`, used for `tamma unattended ...` to prepare each fresh data folder; v0.1.21 and later).
# They are unpacked to TammaDesktop.app and cli/.
#
#   sh runner/get-app.sh v0.1.21
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION="${1:?usage: sh runner/get-app.sh <version, for example v0.1.21>}"
ROOT="${BENCH_ROOT:-/Volumes/Big/Tamma-media/benchmark}"
DEST="$ROOT/app/$VERSION"
case "$(uname -m)" in arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
APP_ASSET="TammaDesktop-macos-$ARCH.app.tar.gz"
CLI_ASSET="tamma-cli-macos-$ARCH.tar.gz"
mkdir -p "$DEST"
cd "$DEST"
gh release download "$VERSION" --repo Tam-ma/tamma-desktop -p "$APP_ASSET" -p "$CLI_ASSET" -p SHA256SUMS.txt --clobber
for ASSET in "$APP_ASSET" "$CLI_ASSET"; do
  WANT="$(grep " \*\{0,1\}$ASSET\$" SHA256SUMS.txt | cut -d' ' -f1)"
  GOT="$(shasum -a 256 "$ASSET" | cut -d' ' -f1)"
  if [ -z "$WANT" ] || [ "$WANT" != "$GOT" ]; then
    echo "checksum mismatch for $ASSET (want $WANT, got $GOT)" >&2
    exit 1
  fi
done
rm -rf TammaDesktop.app cli
tar -xzf "$APP_ASSET"
mkdir -p cli
tar -xzf "$CLI_ASSET" -C cli
test -x cli/tamma || { echo "cli/tamma missing after unpacking $CLI_ASSET" >&2; exit 1; }
# The UI driver's own copy (its own bundle id; see make-bench-app.sh).
sh "$HERE/make-bench-app.sh" "$VERSION"
echo "ready: $DEST/TammaDesktop.app ($(defaults read "$DEST/TammaDesktop.app/Contents/Info.plist" CFBundleShortVersionString)), cli: $DEST/cli/tamma ($(env -u BENCH_API_KEY -u BENCH_READ_KEY -u BENCH_API_URL -u BENCH_KEYS_FILE -u BENCH_PULL_CLI cli/tamma --version 2>/dev/null || echo '?'))"
