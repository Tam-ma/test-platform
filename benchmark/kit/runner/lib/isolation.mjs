// Hard filesystem & read isolation checks enforced before and during benchmark runs
// (UI, CLI, Claude Code, and daemon).
//
// Hidden clarification answers and acceptance tests live in the benchmark kit (tasks/*/task.json),
// frozen task directories (BENCH_TASKS_DIR), and run-artifact directories. Protection is enforced
// at two layers:
//   1. Path & runtime worktree isolation (dev+ino identity + case-insensitive volume handling +
//      whole-component prefix checks so `kit` vs `KIT`, symlinks, and `..name` folders are exact).
//   2. Real read enforcement: daemon tool approval checks realpath inside project/worktrees;
//      Claude Code baseline runs with `--settings` enabling the OS sandbox (`sandbox.enabled`,
//      `sandbox.failIfUnavailable`, `sandbox.allowUnsandboxedCommands: false`,
//      `sandbox.filesystem.denyRead`) and `permissions.deny` rules for file tools.
import fs from 'node:fs';
import path from 'node:path';
import { KIT_DIR, run as execRun } from './util.mjs';

/** Split a path into clean non-empty path components (whole components only; never string prefixes). */
function splitComponents(p) {
  const parsed = path.parse(p);
  const rest = p.slice(parsed.root.length);
  return rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
}

/**
 * Probe whether the filesystem volume containing `existingPath` is case-insensitive.
 * Uses `fs.statSync` `(dev, ino)` comparison on a case-toggled existing component, avoiding any disk writes.
 */
export function isVolumeCaseInsensitive(existingPath) {
  if (!existingPath || !fs.existsSync(existingPath)) {
    return process.platform === 'darwin' || process.platform === 'win32';
  }
  let origStat;
  try {
    origStat = fs.statSync(existingPath);
  } catch {
    return process.platform === 'darwin' || process.platform === 'win32';
  }

  let cur = path.resolve(existingPath);
  while (true) {
    const base = path.basename(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    if (/[a-zA-Z]/.test(base)) {
      const toggled = base.replace(/[a-zA-Z]/g, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
      if (toggled !== base) {
        const candidate = path.join(parent, toggled);
        try {
          const curStat = fs.statSync(cur);
          const candStat = fs.statSync(candidate);
          return curStat.dev === candStat.dev && curStat.ino === candStat.ino;
        } catch {
          return false;
        }
      }
    }
    cur = parent;
  }
  return process.platform === 'darwin' || process.platform === 'win32';
}

/**
 * Resolve `p` to an absolute canonical path, resolving symlinks on the deepest existing ancestor.
 */
export function canonicalPath(p) {
  if (!p) return null;
  const resolved = path.resolve(String(p));
  const tail = [];
  let cur = resolved;
  while (true) {
    if (fs.existsSync(cur)) {
      let real;
      try {
        real = fs.realpathSync(cur);
      } catch {
        real = cur;
      }
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    tail.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Decompose `p` into its deepest existing ancestor (with filesystem identity `dev` + `ino`,
 * `caseInsensitive` volume flag, and existing ancestor chain) plus any non-existent trailing
 * whole path components.
 */
function inspectPathIdentity(p) {
  const resolved = path.resolve(String(p));
  const tail = [];
  let cur = resolved;
  while (true) {
    if (fs.existsSync(cur)) {
      let real;
      try {
        real = fs.realpathSync(cur);
      } catch {
        real = cur;
      }
      let stat = null;
      try {
        stat = fs.statSync(real);
      } catch {
        stat = null;
      }
      // Collect (dev, ino, name) along the existing ancestor chain from `real` up to root.
      const ancestors = [];
      let a = real;
      while (true) {
        let aStat = null;
        try {
          aStat = fs.statSync(a);
        } catch {
          aStat = null;
        }
        ancestors.push({ path: a, dev: aStat?.dev ?? null, ino: aStat?.ino ?? null });
        const parent = path.dirname(a);
        if (parent === a) break;
        a = parent;
      }
      const tailOrdered = tail.reverse();
      return {
        resolved,
        canonical: tailOrdered.length ? path.join(real, ...tailOrdered) : real,
        existingPath: real,
        dev: stat?.dev ?? null,
        ino: stat?.ino ?? null,
        ancestors,
        tail: tailOrdered,
        caseInsensitive: isVolumeCaseInsensitive(real),
      };
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return {
        resolved,
        canonical: resolved,
        existingPath: null,
        dev: null,
        ino: null,
        ancestors: [],
        tail: splitComponents(resolved),
        caseInsensitive: process.platform === 'darwin' || process.platform === 'win32',
      };
    }
    tail.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * True if `childPath` is identical to `parentPath` or strictly inside `parentPath`.
 * - Compares existing ancestors by filesystem identity (`dev` + `ino` via `fs.statSync`) so
 *   `kit` vs `KIT` on case-insensitive volumes and symlinks are always recognized.
 * - Compares non-existent trailing segments on whole path components (case-insensitively when
 *   the volume is case-insensitive), so names starting with `..` (e.g. `..secrets`) work cleanly.
 */
export function isSameOrInside(parentPath, childPath) {
  if (!parentPath || !childPath) return false;
  const parent = inspectPathIdentity(parentPath);
  const child = inspectPathIdentity(childPath);

  // Case 1: parent exists on disk (no non-existent tail).
  // Child is inside parent iff ANY existing ancestor of child has the exact same (dev, ino).
  if (parent.tail.length === 0 && parent.dev !== null && parent.ino !== null) {
    for (const anc of child.ancestors) {
      if (anc.dev === parent.dev && anc.ino === parent.ino) return true;
    }
    return false;
  }

  // Case 2: parent has non-existent trailing components.
  // Find the ancestor of child matching parent's deepest existing ancestor by (dev, ino),
  // then compare remaining whole components.
  if (parent.dev !== null && parent.ino !== null) {
    const matchIdx = child.ancestors.findIndex((anc) => anc.dev === parent.dev && anc.ino === parent.ino);
    if (matchIdx < 0) return false;
    // Collect existing components between child's matched ancestor and child.existingPath, plus child.tail.
    const middle = [];
    for (let i = matchIdx - 1; i >= 0; i--) {
      middle.push(path.basename(child.ancestors[i].path));
    }
    const childRest = [...middle, ...child.tail];
    if (childRest.length < parent.tail.length) return false;
    const ci = parent.caseInsensitive || child.caseInsensitive;
    for (let k = 0; k < parent.tail.length; k++) {
      const a = ci ? parent.tail[k].toLowerCase() : parent.tail[k];
      const b = ci ? childRest[k].toLowerCase() : childRest[k];
      if (a !== b) return false;
    }
    return true;
  }

  // Fallback when neither ancestor exists: compare canonical whole components.
  const pComps = splitComponents(parent.canonical);
  const cComps = splitComponents(child.canonical);
  if (cComps.length < pComps.length) return false;
  const ci = parent.caseInsensitive || child.caseInsensitive;
  for (let k = 0; k < pComps.length; k++) {
    const a = ci ? pComps[k].toLowerCase() : pComps[k];
    const b = ci ? cComps[k].toLowerCase() : cComps[k];
    if (a !== b) return false;
  }
  return true;
}

/** True if `a` and `b` are identical, or either directory sits inside the other. */
export function pathsOverlap(a, b) {
  if (!a || !b) return false;
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

/** Extract all `--add-dir` paths from a CLI argument list, resolved against the real launch `cwd`. */
export function extractAddDirs(argv = [], launchCwd = process.cwd()) {
  const out = [];
  if (!Array.isArray(argv)) return out;
  const base = launchCwd ? path.resolve(String(launchCwd)) : process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] ?? '');
    if (a === '--add-dir' && i + 1 < argv.length) {
      out.push(path.resolve(base, String(argv[++i])));
    } else if (a.startsWith('--add-dir=')) {
      const val = a.slice('--add-dir='.length);
      if (val) out.push(path.resolve(base, val));
    }
  }
  return out;
}

/** Collect any active frozen task directory paths (e.g. BENCH_TASKS_DIR and explicit overrides). */
export function collectFrozenTaskDirs(explicitDirs = [], env = process.env) {
  const raw = [];
  if (env?.BENCH_TASKS_DIR) raw.push(env.BENCH_TASKS_DIR);
  for (const d of explicitDirs || []) if (d) raw.push(d);
  const seen = new Set();
  const out = [];
  for (const d of raw) {
    const c = canonicalPath(d);
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

/**
 * Verify that none of the agent's readable/working paths (`projectDir`, `worktreeDirs`, `cwd`,
 * and any `--add-dir`) overlap with the benchmark kit dir, frozen task dirs, or run-artifact dir(s)
 * in either direction.
 */
export function checkRunIsolation({
  projectDir,
  artifactDir,
  kitDir = KIT_DIR,
  frozenTaskDirs = [],
  worktreeDirs = [],
  cwd = null,
  extraReadableDirs = [],
  extraProtectedDirs = [],
  agentArgs = [],
  env = process.env,
} = {}) {
  const cProject = canonicalPath(projectDir);
  const cArtifact = canonicalPath(artifactDir);
  const cKit = canonicalPath(kitDir);
  const violations = [];

  if (!cProject) violations.push('Isolation check failed: project_dir is missing.');
  if (!cArtifact) violations.push('Isolation check failed: artifact_dir is missing.');
  if (!cKit) violations.push('Isolation check failed: kit_dir is missing.');

  // Resolve relative `--add-dir` against the REAL launch cwd (not projectDir when different).
  const launchCwd = cwd ? path.resolve(String(cwd)) : process.cwd();

  const agentPaths = [];
  if (cProject) agentPaths.push({ label: 'project_dir', path: cProject });
  if (cwd) agentPaths.push({ label: 'cwd', path: canonicalPath(cwd) });
  for (const w of worktreeDirs || []) {
    if (w) agentPaths.push({ label: 'worktrees_dir', path: canonicalPath(w) });
  }
  for (const r of extraReadableDirs || []) {
    if (r) agentPaths.push({ label: 'readable_dir', path: canonicalPath(r) });
  }
  for (const d of extractAddDirs(agentArgs, launchCwd)) {
    agentPaths.push({ label: '--add-dir', path: canonicalPath(d) });
  }

  const protectedPaths = [];
  if (cKit) protectedPaths.push({ label: 'kit_dir', path: cKit });
  if (cArtifact) protectedPaths.push({ label: 'artifact_dir', path: cArtifact });
  for (const ft of collectFrozenTaskDirs(frozenTaskDirs, env)) {
    protectedPaths.push({ label: 'frozen_tasks_dir', path: ft });
  }
  for (const p of extraProtectedDirs || []) {
    if (p) protectedPaths.push({ label: 'results_dir', path: canonicalPath(p) });
  }

  for (const ap of agentPaths) {
    for (const pp of protectedPaths) {
      if (pathsOverlap(ap.path, pp.path)) {
        violations.push(
          `Isolation violation: ${ap.label} (${ap.path}) overlaps ${pp.label} (${pp.path}). Agent-readable paths must stay strictly outside the benchmark kit, frozen task, and run-artifact directories (and vice versa).`,
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    project_dir: cProject,
    artifact_dir: cArtifact,
    ...(violations.length ? { violations } : {}),
  };
}

/** Assert isolation at run start; throws a clear Error if any path overlaps. */
export function assertRunIsolation(opts) {
  const res = checkRunIsolation(opts);
  if (!res.ok) {
    const err = new Error(`Refusing to start run: ${res.violations.join(' | ')}`);
    err.isolation = res;
    throw err;
  }
  return { ok: true, project_dir: res.project_dir, artifact_dir: res.artifact_dir };
}

/** Extract created worktree paths from Tamma Desktop worktree-created events. */
export function extractCreatedWorktreePaths(events = []) {
  const seen = new Set();
  const out = [];
  for (const e of events || []) {
    const type = String(e?.type ?? '');
    if (type !== 'WORKTREE.CREATE.SUCCEEDED' && type !== 'WORKFLOW.WORKTREE.CREATED' && type !== 'WORKTREE.SETUP.RESULT') continue;
    const p = e?.payload || {};
    const wtPath = p.worktree_path ?? p.worktreePath ?? p.path ?? null;
    if (typeof wtPath !== 'string' || !wtPath.trim()) continue;
    const resolved = path.resolve(wtPath.trim());
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push({ path: resolved, type, seq: e.seq ?? null, at: e.recorded_at ?? null, worktree_id: p.worktree_id ?? p.worktreeId ?? null });
    }
  }
  return out;
}

/** Check a dynamically created worktree path against all protected benchmark directories. */
export function checkCreatedWorktreeIsolation(
  worktreePath,
  { kitDir = KIT_DIR, artifactDir = null, frozenTaskDirs = [], extraProtectedDirs = [], env = process.env } = {},
) {
  const cWt = canonicalPath(worktreePath);
  const protectedPaths = [];
  if (kitDir) protectedPaths.push({ label: 'kit_dir', path: canonicalPath(kitDir) });
  if (artifactDir) protectedPaths.push({ label: 'artifact_dir', path: canonicalPath(artifactDir) });
  for (const ft of collectFrozenTaskDirs(frozenTaskDirs, env)) {
    protectedPaths.push({ label: 'frozen_tasks_dir', path: ft });
  }
  for (const p of extraProtectedDirs || []) {
    if (p) protectedPaths.push({ label: 'results_dir', path: canonicalPath(p) });
  }
  const violations = [];
  for (const pp of protectedPaths) {
    if (pathsOverlap(cWt, pp.path)) {
      violations.push(`Created worktree (${cWt}) overlaps ${pp.label} (${pp.path}).`);
    }
  }
  return { ok: violations.length === 0, worktree_path: cWt, ...(violations.length ? { violations } : {}) };
}

/**
 * Convert an absolute POSIX path `/a/b` into Claude Code settings `//a/b` root-anchored syntax.
 * Claude Code treats single `/` as project-relative and `//` as filesystem-root absolute.
 */
function toClaudeAbsPattern(absPath) {
  const cleaned = String(absPath).replace(/\/+$/, '');
  if (!cleaned) return null;
  return cleaned.startsWith('//') ? cleaned : `/${cleaned}`;
}

/**
 * Build Claude Code `--settings` JSON enforcing BOTH:
 *   1. OS-level Bash sandbox (`sandbox.enabled: true`, `sandbox.allowUnsandboxedCommands: false`,
 *      `sandbox.failIfUnavailable: true`, `sandbox.filesystem.denyRead`).
 *   2. Application-layer file tool deny rules (`permissions.deny` for `Read`, `Grep`, `Glob`,
 *      `Edit`, `Write`) covering the kit dir, frozen task dirs, artifact dir, and results dir.
 */
export function buildClaudeSandboxSettings({
  kitDir = KIT_DIR,
  artifactDir = null,
  frozenTaskDirs = [],
  extraProtectedDirs = [],
  env = process.env,
} = {}) {
  const rawDirs = [
    kitDir,
    artifactDir,
    ...collectFrozenTaskDirs(frozenTaskDirs, env),
    ...(extraProtectedDirs || []),
  ].filter(Boolean);

  // Include both resolved and canonical realpath forms so symlink aliases (e.g. /var vs /private/var) are blocked too.
  const allPaths = new Set();
  for (const d of rawDirs) {
    const r = path.resolve(String(d));
    const c = canonicalPath(r);
    if (r) allPaths.add(r);
    if (c) allPaths.add(c);
  }

  const denyRead = [];
  const permDeny = [];
  const fileTools = ['Read', 'Grep', 'Glob', 'Edit', 'Write'];
  for (const p of allPaths) {
    const claudeAbs = toClaudeAbsPattern(p);
    if (!claudeAbs) continue;
    denyRead.push(claudeAbs, `${claudeAbs}/**`);
    for (const tool of fileTools) {
      permDeny.push(`${tool}(${claudeAbs})`, `${tool}(${claudeAbs}/**)`);
    }
  }

  return {
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      filesystem: {
        denyRead,
      },
      // The project's own tests start a local server. The internet stays closed.
      network: {
        allowLocalBinding: true,
      },
    },
    permissions: {
      deny: permDeny,
    },
  };
}

/**
 * Preflight check before launching Claude Code: verify the OS sandbox backend is available
 * (Seatbelt `/usr/bin/sandbox-exec` on macOS, Bubblewrap `bwrap` on Linux) and that the CLI
 * supports `--settings`. If not, the runner refuses to start.
 */
export function verifyClaudeSandboxAvailable({
  cli = 'claude',
  platform = process.platform,
  fsExists = fs.existsSync,
  execFn = execRun,
} = {}) {
  let engine = null;
  if (platform === 'darwin') {
    if (!fsExists('/usr/bin/sandbox-exec')) {
      return { ok: false, reason: 'macOS Seatbelt (/usr/bin/sandbox-exec) is unavailable; cannot enable Claude Code sandbox.' };
    }
    engine = 'seatbelt';
  } else if (platform === 'linux') {
    const probe = execFn('which', ['bwrap'], { timeoutMs: 5000 });
    if (!probe?.ok && !fsExists('/usr/bin/bwrap')) {
      return { ok: false, reason: 'Linux Bubblewrap (bwrap) is unavailable; cannot enable Claude Code sandbox.' };
    }
    engine = 'bubblewrap';
  } else {
    return { ok: false, reason: `Claude Code OS sandbox is unsupported on platform "${platform}".` };
  }

  const help = execFn(cli, ['--help'], { timeoutMs: 15000 });
  if (!help?.ok || !/--settings\b/.test(String(help.out ?? help.stdout ?? ''))) {
    return { ok: false, reason: `Claude Code CLI (${cli}) does not support --settings; cannot enable sandbox settings.` };
  }
  return { ok: true, engine };
}

/**
 * Collect every protected benchmark directory (kit dir, frozen task dirs, artifact dir, results dir),
 * returning BOTH each resolved given path AND its canonical realpath (deduplicated).
 */
export function collectProtectedPaths({
  kitDir = KIT_DIR,
  artifactDir = null,
  frozenTaskDirs = [],
  extraProtectedDirs = [],
  env = process.env,
} = {}) {
  const rawDirs = [
    kitDir,
    artifactDir,
    ...collectFrozenTaskDirs(frozenTaskDirs, env),
    ...(extraProtectedDirs || []),
  ].filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const d of rawDirs) {
    const resolved = path.resolve(String(d));
    const canonical = canonicalPath(resolved);
    for (const p of [resolved, canonical]) {
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

/** Verify the OS sandbox backend (`sandbox-exec` on macOS, `bwrap` on Linux) is available. */
export function verifyOsSandboxAvailable({
  platform = process.platform,
  fsExists = fs.existsSync,
  execFn = execRun,
} = {}) {
  if (platform === 'darwin') {
    if (!fsExists('/usr/bin/sandbox-exec')) {
      return { ok: false, reason: 'macOS Seatbelt (/usr/bin/sandbox-exec) is unavailable; refusing to start unsandboxed daemon.' };
    }
    return { ok: true, engine: 'seatbelt', bin: '/usr/bin/sandbox-exec' };
  }
  if (platform === 'linux') {
    const probe = execFn('which', ['bwrap'], { timeoutMs: 5000 });
    const bin = probe?.ok ? String(probe.stdout || '').trim() || 'bwrap' : fsExists('/usr/bin/bwrap') ? '/usr/bin/bwrap' : null;
    if (!bin) {
      return { ok: false, reason: 'Linux Bubblewrap (bwrap) is unavailable; refusing to start unsandboxed daemon.' };
    }
    return { ok: true, engine: 'bubblewrap', bin };
  }
  return { ok: false, reason: `OS process sandboxing is unsupported on platform "${platform}"; refusing to start unsandboxed daemon.` };
}

function escapeSbplString(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Build a macOS Seatbelt (`sandbox-exec -p`) profile that allows everything by default
 * and denies `file-read*` and `file-write*` on every protected directory (both given paths and realpaths).
 */
export function buildMacOsSandboxProfile(protectedDirs = []) {
  const paths = [];
  const seen = new Set();
  for (const d of protectedDirs || []) {
    if (!d) continue;
    const resolved = path.resolve(String(d));
    const canonical = canonicalPath(resolved);
    for (const p of [resolved, canonical]) {
      if (p && !seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
  }
  const rules = paths.map((p) => `  (subpath "${escapeSbplString(p)}")`).join('\n');
  if (!rules) return '(version 1)\n(allow default)\n';
  return `(version 1)\n(allow default)\n(deny file-read* file-write*\n${rules}\n)\n`;
}

/**
 * Wrap a command + args to execute under the OS sandbox (macOS `sandbox-exec` or Linux `bwrap`),
 * denying read & write access to all protected directories (both given paths and realpaths).
 * Throws if OS sandboxing is unavailable.
 */
export function wrapCommandWithOsSandbox(
  cmd,
  args = [],
  {
    protectedDirs = [],
    platform = process.platform,
    fsExists = fs.existsSync,
    execFn = execRun,
  } = {},
) {
  const sb = verifyOsSandboxAvailable({ platform, fsExists, execFn });
  if (!sb.ok) {
    throw new Error(`Refusing to start sandboxed process: ${sb.reason}`);
  }
  const deniedPaths = [];
  const seen = new Set();
  for (const d of protectedDirs || []) {
    if (!d) continue;
    const resolved = path.resolve(String(d));
    const canonical = canonicalPath(resolved);
    for (const p of [resolved, canonical]) {
      if (p && !seen.has(p)) {
        seen.add(p);
        deniedPaths.push(p);
      }
    }
  }
  if (sb.engine === 'seatbelt') {
    const profile = buildMacOsSandboxProfile(deniedPaths);
    return {
      bin: sb.bin,
      args: ['-p', profile, cmd, ...args],
      engine: sb.engine,
      profile,
      deniedPaths,
    };
  }
  // Linux bubblewrap: bind root, then hide each existing protected dir behind an empty read-only tmpfs.
  const bwrapArgs = ['--dev-bind', '/', '/'];
  const mounted = new Set();
  for (const p of deniedPaths) {
    if (fsExists(p) && !mounted.has(p)) {
      mounted.add(p);
      bwrapArgs.push('--tmpfs', p, '--remount-ro', p);
    }
  }
  bwrapArgs.push('--', cmd, ...args);
  return {
    bin: sb.bin,
    args: bwrapArgs,
    engine: sb.engine,
    profile: null,
    deniedPaths,
  };
}

/**
 * Second-layer shell command check: returns the first protected path referenced in `command`
 * (matching either the given path, its realpath, or a relative `..` path token resolving into a
 * protected dir), or `null` if clean.
 */
export function findProtectedPathInCommand(command, protectedDirs = [], baseCwd = process.cwd()) {
  const text = String(command ?? '');
  if (!text || !protectedDirs?.length) return null;
  const expanded = [];
  const seen = new Set();
  for (const d of protectedDirs) {
    if (!d) continue;
    const resolved = path.resolve(String(d));
    const canonical = canonicalPath(resolved);
    for (const p of [resolved, canonical]) {
      if (p && !seen.has(p)) {
        seen.add(p);
        expanded.push({ path: p, ci: isVolumeCaseInsensitive(p) });
      }
    }
  }
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const { path: p, ci } of expanded) {
    const trimmed = p.replace(/\/+$/, '');
    if (!trimmed) continue;
    // Match exact path or subpath boundary (never false-positive on `/kit-extra` for `/kit`).
    const re = new RegExp(`(^|[\\s'"=:,;(|><\`])${escapeRe(trimmed)}(?=$|[\\s/'"=:,;)|><\`])`, ci ? 'i' : '');
    if (re.test(text)) return p;
  }
  // Also check any relative `..` path tokens resolved against baseCwd.
  const tokens = text.match(/[^\s'"`|;&()<>]+/g) || [];
  for (const rawTok of tokens) {
    if (!rawTok.includes('..')) continue;
    const cleaned = rawTok.replace(/^[^=./~]+=/, '');
    if (!cleaned.split(/[\\/]/).includes('..')) continue;
    const resolved = path.resolve(baseCwd || process.cwd(), cleaned);
    for (const { path: p } of expanded) {
      if (pathsOverlap(resolved, p)) return p;
    }
  }
  return null;
}
