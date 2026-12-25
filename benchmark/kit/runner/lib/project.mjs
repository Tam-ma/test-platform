// Creates a fresh copy of a task's demo project as a local git repository.
// The repository has no remote and is never pushed anywhere.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_DIR, copyDir, git, gitOrThrow, readJson, run } from './util.mjs';

export const TASK_SLUGS = { a: 'a-bugfix', b: 'b-feature', c: 'c-ambiguous' };

/**
 * Which hidden tests scored a run: a hash of the task's acceptance and quality test files and of the
 * test helpers they share. The platform's task version covers the request and the starter project only.
 */
export function testsVersion(task) {
  const files = ['acceptance', 'quality', path.join('..', '_shared', 'harness')].flatMap((sub) => {
    const dir = path.join(String(task?.dir), sub);
    return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.name.startsWith('.')).map((f) => path.join(f.parentPath, f.name)) : [];
  }).filter((f) => !f.includes(`${path.sep}node_modules${path.sep}`)).sort();
  if (!files.length) return null;
  const hash = crypto.createHash('sha256');
  for (const f of files) hash.update(`${path.relative(task.dir, f)}\0`).update(fs.readFileSync(f)).update('\0');
  return hash.digest('hex').slice(0, 12);
}

export function loadTask(id, { allowVersioned = false } = {}) {
  const raw = String(id);
  if (raw.includes('@') && !allowVersioned) {
    throw new Error(
      `task "${raw}" specifies a platform version (@VERSION), which is not supported by this driver; refusing to silently fall back to the local template`,
    );
  }
  const baseId = raw.split('@')[0];
  const dirName = TASK_SLUGS[baseId] || baseId;
  // BENCH_TASKS_DIR: a frozen copy of task folders for one batch (so edits to tasks/ during the
  // batch can't change its tickets, projects or hidden checks). Falls back to the kit's tasks/.
  const frozen = process.env.BENCH_TASKS_DIR ? path.join(process.env.BENCH_TASKS_DIR, dirName) : null;
  if (frozen && fs.existsSync(path.join(frozen, 'task.json'))) return { ...readJson(path.join(frozen, 'task.json')), dir: frozen };
  let dir = path.join(KIT_DIR, 'tasks', dirName);
  // Retired tasks (a, b, c) and dropped calibration candidates stay loadable (selftests, rescoring).
  for (const sub of ['_retired', '_dropped']) if (!fs.existsSync(path.join(dir, 'task.json'))) dir = path.join(KIT_DIR, 'tasks', sub, dirName);
  if (!fs.existsSync(path.join(dir, 'task.json'))) {
    throw new Error(`unknown task "${id}" (looked in ${dir})`);
  }
  return { ...readJson(path.join(dir, 'task.json')), dir };
}

// A fixed identity and date make the first commit byte-for-byte the same on every run,
// so every run of a task starts from the same commit id.
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Benchmark',
  GIT_AUTHOR_EMAIL: 'benchmark@example.invalid',
  GIT_COMMITTER_NAME: 'Benchmark',
  GIT_COMMITTER_EMAIL: 'benchmark@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

/** Count tests and failures from `node --test` output (spec or TAP reporter). */
export function parseTestCounts(output) {
  const pick = (name) => {
    const m = output.match(new RegExp(`^(?:ℹ|#) ${name} (\\d+)`, 'm'));
    return m ? Number(m[1]) : null;
  };
  return { tests: pick('tests'), pass: pick('pass'), fail: pick('fail') };
}

export function npmTest(cwd) {
  const r = run('npm', ['test', '--silent'], { cwd, timeoutMs: 180000 });
  return { ok: r.ok, status: r.status, ...parseTestCounts(r.out), output: r.out.slice(-6000) };
}

/**
 * Copy the template (or unpack a platform-pulled `starterZip`) to `dest` (which must not exist),
 * make it a git repository on `main` with one commit, and record what the project looks like
 * before any agent touches it.
 */
export function prepareProject(task, dest, options = {}) {
  if (fs.existsSync(dest)) {
    throw new Error(`refusing to reuse ${dest}: every run needs a fresh copy`);
  }
  if (task?.version && !options.starterZip) {
    throw new Error(
      `refusing to copy local template for versioned task ${task.id}@${task.version}: a verified starterZip from the test platform is required`,
    );
  }
  if (options.starterZip) {
    fs.mkdirSync(dest, { recursive: true });
    const u = run('unzip', ['-q', options.starterZip, '-d', dest]);
    if (!u.ok) throw new Error(`unzip starter archive failed: ${u.out.trim()}`);
    // Preserve any local gitignored shared node_modules (e.g. tabby's wrangler install) without
    // shipping node_modules in the platform starter archive.
    const localNm = task.dir ? path.join(task.dir, 'template', 'node_modules') : null;
    const destNm = path.join(dest, 'node_modules');
    if (localNm && fs.lstatSync(localNm, { throwIfNoEntry: false }) && !fs.existsSync(destNm)) {
      const target = fs.realpathSync(localNm);
      const cloned = process.platform === 'darwin' && run('cp', ['-cR', target, destNm]).ok;
      if (!cloned) fs.cpSync(target, destNm, { recursive: true, verbatimSymlinks: true });
    }
  } else {
    copyDir(path.join(task.dir, 'template'), dest);
    // A person's checkout holds its own node_modules folder, not a link to a folder outside it
    // (Tabby i14t: Tamma rightly refuses to share a linked install into the run's worktree, so
    // the run had no wrangler). The template's shared install becomes a real folder here: an
    // APFS clone (copy-on-write) on macOS, a plain copy elsewhere.
    const nm = path.join(dest, 'node_modules');
    const nmStat = fs.lstatSync(nm, { throwIfNoEntry: false });
    if (nmStat?.isSymbolicLink()) {
      const target = fs.realpathSync(nm);
      fs.unlinkSync(nm);
      const cloned = process.platform === 'darwin' && run('cp', ['-cR', target, nm]).ok;
      if (!cloned) fs.cpSync(target, nm, { recursive: true, verbatimSymlinks: true });
    }
  }
  const g = (...args) => {
    const r = run('git', args, { cwd: dest, env: GIT_ENV });
    if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.out.trim()}`);
    return r.stdout.trim();
  };
  g('init', '--quiet', '--initial-branch=main');
  g('config', 'user.name', 'Benchmark');
  g('config', 'user.email', 'benchmark@example.invalid');
  g('config', 'commit.gpgsign', 'false');
  g('add', '-A');
  g('commit', '--quiet', '-m', `${task.project}: initial commit`);
  const sha = g('rev-parse', 'HEAD');

  const test = npmTest(dest);
  const lint = run('npm', ['run', 'lint', '--silent'], { cwd: dest });
  const baseline = {
    sha,
    branch: 'main',
    remotes: g('remote'),
    npm_test: test.ok ? 'pass' : 'fail',
    npm_test_counts: { tests: test.tests, pass: test.pass, fail: test.fail },
    npm_lint: lint.ok ? 'pass' : 'fail',
  };
  // The template must behave the way task.json says it does, or the run would measure nothing.
  const want = task.baseline;
  if (baseline.npm_test !== want.npm_test || baseline.npm_lint !== want.npm_lint) {
    throw new Error(
      `template for task ${task.id} is not in its expected starting state: ` +
        `test ${baseline.npm_test} (want ${want.npm_test}), lint ${baseline.npm_lint} (want ${want.npm_lint})` +
        (test.ok ? '' : `\n${test.output.split('\n').filter((l) => /^\s*(✖|not ok)|Error/.test(l)).slice(0, 12).join('\n') || test.output.slice(-800)}`),
    );
  }
  if (baseline.remotes !== '') throw new Error('demo project must not have a git remote');
  // `main` stays checked out, as in a person's own project. Since v0.1.21 the app then ends
  // finished work "ready to merge" and the person merges it (see drive.mjs).
  return baseline;
}

/** After the run (daemon stopped): check `main` out again in the project folder. */
export function reattachMain(projectDir) {
  const r = run('git', ['checkout', '--quiet', 'main'], { cwd: projectDir });
  return r.ok ? null : r.out.trim();
}

/**
 * Write the committed files of `ref` into `dest`. Checks run against this export, so they see
 * what is committed on main, not whatever is lying in a working folder.
 */
export function exportRef(projectDir, ref, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tarFile = `${dest}.tar`;
  gitOrThrow(projectDir, 'archive', '--format=tar', '-o', tarFile, ref);
  const x = run('tar', ['-xf', tarFile, '-C', dest]);
  fs.unlinkSync(tarFile);
  if (!x.ok) throw new Error(`tar failed: ${x.out}`);
  return dest;
}

export function diffStat(projectDir, from, to) {
  const r = git(projectDir, 'diff', '--numstat', `${from}..${to}`);
  const files = [];
  let added = 0;
  let removed = 0;
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const [a, d, file] = line.split('\t');
    files.push({ file, added: Number(a) || 0, removed: Number(d) || 0 });
    added += Number(a) || 0;
    removed += Number(d) || 0;
  }
  const status = git(projectDir, 'diff', '--name-status', `${from}..${to}`).stdout;
  const newFiles = status
    .split('\n')
    .filter((l) => l.startsWith('A\t'))
    .map((l) => l.slice(2));
  return { files, files_changed: files.length, lines_added: added, lines_removed: removed, new_files: newFiles };
}
