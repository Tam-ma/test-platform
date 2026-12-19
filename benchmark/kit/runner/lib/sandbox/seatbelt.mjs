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
  '(regex #"^/dev/tty")',
  '(regex #"^/dev/fd/")',
  '(regex #"^/dev/ptmx$")',
  '(regex #"^/dev/ttys[0-9]+$")',
];

/**
 * The profile text. `writable` are directories (subpaths) the sandboxed program may write; each
 * is resolved with realpath, because Seatbelt matches resolved paths (/tmp is /private/tmp).
 */
export function profileText({ writable = [] } = {}) {
  const dirs = [...new Set(writable.filter(Boolean).map((p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }))];
  return [
    '(version 1)',
    '; Tamma benchmark: writes only inside the run root. Reads allowed.',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write*\n  ${[...dirs.map((d) => `(subpath ${q(d)})`), ...DEVICE_WRITES].join('\n  ')})`,
    '',
  ].join('\n');
}

/** Write the profile into the run root and return its path. */
export function writeProfile(rr, { extraWritable = [] } = {}) {
  const file = path.join(rr.dirs.sandbox, 'write-only-run-root.sb');
  fs.writeFileSync(file, profileText({ writable: [...rr.roots, ...extraWritable] }));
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
export function writeShims(rr, profileFile, tools) {
  const made = {};
  for (const [name, real] of Object.entries(tools)) {
    if (!real || !fs.existsSync(real)) continue;
    const shim = path.join(rr.dirs.shims, name);
    fs.writeFileSync(shim, `#!/bin/sh\nexec ${SANDBOX_EXEC} -f ${shellQuote(profileFile)} ${shellQuote(real)} "$@"\n`, { mode: 0o755 });
    made[name] = real;
  }
  return made;
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
