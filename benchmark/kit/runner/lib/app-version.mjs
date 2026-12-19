// Which Tamma Desktop version a run expects. By default it is the version of the app it runs: the
// bundle's version and its `tamma --version` must agree (one release), and the kit's own pin
// (config/setups.json `app_version`) is only recorded, so a stale pin needs no flag. --app-version
// or BENCH_APP_VERSION pins a version: then the app must be exactly that one.

/** The oldest release the kit works with. */
export const MIN_APP_VERSION = '0.1.22';
const atLeast = (version, min) => {
  const a = String(version).split('.').map(Number);
  const b = String(min).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
};

/**
 * `app` has { version, cli_version, path }. Returns { ok, want, from: 'pin' | 'app', note, error }.
 * `note` says when the app differs from the version the kit was written for.
 */
export function appVersionCheck(app, { pin = null, writtenFor = null } = {}) {
  const v = app.version ? String(app.version) : null;
  const cli = app.cli_version ? String(app.cli_version) : null;
  const seen = `the app at ${app.path} is ${v ?? '(unknown)'} and its \`tamma --version\` says ${cli ?? '(no tamma tool)'}`;
  if (v && !atLeast(v, MIN_APP_VERSION)) return { ok: false, want: v, from: pin ? 'pin' : 'app', note: null, error: `The kit needs Tamma Desktop ${MIN_APP_VERSION} or newer; ${seen}. Run: sh runner/get-app.sh v<version>` };
  if (pin) {
    const want = String(pin);
    if (v === want && cli === want) return { ok: true, want, from: 'pin', note: null, error: null };
    return { ok: false, want, from: 'pin', note: null, error: `The run is pinned to Tamma Desktop ${want} (--app-version / BENCH_APP_VERSION); ${seen}. Run: sh runner/get-app.sh v${want}` };
  }
  if (!v || !cli || v !== cli) {
    return { ok: false, want: v, from: 'app', note: null, error: `The app and its tamma tool must be one release; ${seen}. Run: sh runner/get-app.sh v<version>` };
  }
  const note = writtenFor && String(writtenFor) !== v ? `the kit was written for Tamma Desktop ${writtenFor}; running ${v}, the version of the app` : null;
  return { ok: true, want: v, from: 'app', note, error: null };
}
