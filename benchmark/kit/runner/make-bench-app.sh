#!/bin/sh
# Makes the UI driver's own copy of a downloaded Tamma Desktop build:
#   <BENCH_ROOT>/app/<version>/TammaDesktopBench.app
#
# The release copy (TammaDesktop.app, used by the daemon driver) shares the bundle id
# dev.tamma.desktop with the person's installed app, so a UI run would share that app's
# preferences (for example the folder dialog's last folder), saved window state, WebKit storage
# and macOS permission records. The bench copy differs in its Info.plist only:
#   - CFBundleIdentifier dev.tamma.desktop.bench (its own preferences, state and permissions);
#   - no CFBundleURLTypes, so it never claims tamma:// links (the person's sign-in links).
# Then the outer bundle is signed again, ad hoc, as the release is (no Developer ID; the release
# is ad hoc / linker-signed with no entitlements). tammad, tamma and tamma-desktop keep their
# bytes and signatures, so their SHA-256 still match the release.
#
# get-app.sh runs this after every download. By hand:  sh runner/make-bench-app.sh v0.1.22
set -eu
VERSION="${1:?usage: sh runner/make-bench-app.sh <version, for example v0.1.22>}"
ROOT="${BENCH_ROOT:-/Volumes/Big/Tamma-media/benchmark}"
DIR="$ROOT/app/$VERSION"
SRC="$DIR/TammaDesktop.app"
DST="$DIR/TammaDesktopBench.app"
BUNDLE_ID="dev.tamma.desktop.bench"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
test -d "$SRC" || { echo "no $SRC: run sh runner/get-app.sh $VERSION first" >&2; exit 1; }
if pgrep -f "^$DST/Contents/MacOS/" >/dev/null 2>&1; then
  echo "the bench copy is running; quit it first" >&2
  exit 1
fi
rm -rf "$DST"
ditto "$SRC" "$DST"
PLIST="$DST/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string "$BUNDLE_ID" "$PLIST"
plutil -remove CFBundleURLTypes "$PLIST" 2>/dev/null || true
# BENCH_SIGN_IDENTITY: a fixed signing certificate keeps the app's identity the same across
# rebuilds, so macOS remembers its permissions (removable volumes) instead of asking every run.
codesign --force --sign "${BENCH_SIGN_IDENTITY:--}" "$DST" 2>&1
codesign --verify --deep --strict "$DST"
for BIN in tammad tamma tamma-desktop; do
  A="$(shasum -a 256 "$SRC/Contents/MacOS/$BIN" | cut -d' ' -f1)"
  B="$(shasum -a 256 "$DST/Contents/MacOS/$BIN" | cut -d' ' -f1)"
  [ "$A" = "$B" ] || echo "note: $BIN changed by signing ($A -> $B)"
done
# The release copy may have been opened by an earlier UI run; LaunchServices then lists it as a
# tamma:// handler. Only the bench copy is opened from now on, so take the release copy off the list.
"$LSREGISTER" -u "$SRC" >/dev/null 2>&1 || true
echo "ready: $DST ($(defaults read "$PLIST" CFBundleIdentifier), $(defaults read "$PLIST" CFBundleShortVersionString))"
