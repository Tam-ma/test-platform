// Write sandbox for agents and dev servers: a macOS sandbox-exec (Seatbelt) profile that allows
// writes only inside the run's roots (plus the few device files every program needs). Reads stay
// allowed. A profile is inherited by every child, so a dev server an agent starts is held too.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Paths every process may write: terminals, /dev/null and friends. */
const DEVICE_WRITES = [
  '(literal "/dev/null")',
  '(literal "/dev/zero")',
  '(literal "/dev/random")',
  '(literal "/dev/urandom")',
  '(literal "/dev/dtracehelper")',
  '(literal "/dev/tty")',
  '(regex #"^/dev/fd/")',
  '(regex #"^/dev/ptmx$")',
  '(regex #"^/dev/ttys[0-9]+$")',
];

/**
 * The profile text. `writable` are directories (subpaths) the sandboxed program may write; each
 * is resolved with realpath, because Seatbelt matches resolved paths (/tmp is /private/tmp).
 */
export function profileText({ writable = [], writablePatterns = [], protect = [] } = {}) {
  const res = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const dirs = [...new Set(writable.filter(Boolean).map(res))];
  // Regexes for files that sit next to others (e.g. ~/.claude.json and its lock and temp files).
  // Written as Seatbelt #"..." literals, backslashes as they are (they are the regex's own escapes).
  // A pattern with a double quote is refused, not escaped: the profile would mean something else.
  const patterns = [...new Set(writablePatterns.filter(Boolean).map(String))].map((re) => {
    if (re.includes('"')) throw new Error(`write sandbox: a writable pattern cannot contain a double quote: ${re}`);
    return `(regex #"${re}")`;
  });
  // Protected paths both as given and resolved: a link (e.g. a program on PATH) and its target.
  const guarded = [...new Set(protect.filter(Boolean).flatMap((p) => [path.join(res(path.dirname(path.resolve(p))), path.basename(p)), res(p)]))];
  return [
    '(version 1)',
    '; Tamma benchmark: writes only inside the run root. Reads allowed.',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write*\n  ${[...dirs.map((d) => `(subpath ${q(d)})`), ...patterns, ...DEVICE_WRITES].join('\n  ')})`,
    // The profile, the shims and the run's own records stay out of the run's reach (later rules win).
    ...(guarded.length ? [`(deny file-write*\n  ${guarded.map((d) => `(subpath ${q(d)})`).join('\n  ')})`] : []),
    // No writing outside the run through another program: no Apple events, no opening apps or
    // documents through LaunchServices, no launchd jobs, no preference writes through cfprefsd.
    '(deny appleevent-send)',
    '(deny lsopen)',
    '(deny job-creation)',
    '(deny user-preference-write)',
    '',
  ].join('\n');
}

/** Write the profile into the run root and return its path. */
export function writeProfile(rr, { extraWritable = [] } = {}) {
  const file = path.join(rr.dirs.sandbox, 'write-only-run-root.sb');
  const protect = [rr.dirs.sandbox, rr.dirs.leaks, ...['.bench-run.json', '.alive', '.ended', '.retained', 'machine-leaks.json'].map((n) => path.join(rr.root, n))];
  fs.writeFileSync(file, profileText({ writable: [...rr.roots, ...extraWritable], protect }));
  return file;
}

let availableCache = null;
/** True when sandbox-exec exists and applies a profile on this machine. */
export function sandboxAvailable() {
  if (availableCache !== null) return availableCache;
  try {
    execFileSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore', timeout: 10000 });
    availableCache = true;
  } catch {
    availableCache = false;
  }
  return availableCache;
}

/** [command, args] that run `cmd args` under the profile. */
export function wrap(profileFile, cmd, args = []) {
  return [SANDBOX_EXEC, ['-f', profileFile, cmd, ...args]];
}

/**
 * Shims for tools started by a process the runner does not spawn itself (the app's daemon starts
 * the coding agents). Each shim is `<shims dir>/<name>`, runs the real program under the profile,
 * and is found first when the shims dir leads PATH. Returns { name: real path } for what was made.
 */
export function writeShims(rr, profileFile, tools, { prelude = {}, dir = rr.dirs.shims } = {}) {
  const made = {};
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, real] of Object.entries(tools)) {
    if (!real || !fs.existsSync(real)) continue;
    const shim = path.join(dir, name);
    // prelude[name]: shell lines run before exec (e.g. to adjust "$@").
    fs.writeFileSync(shim, `#!/bin/sh\n${prelude[name] ?? ''}exec ${SANDBOX_EXEC} -f ${shellQuote(profileFile)} ${shellQuote(real)} "$@"\n`, { mode: 0o755 });
    made[name] = real;
  }
  return made;
}

export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
