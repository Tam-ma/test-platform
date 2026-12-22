// Decides whether "done" is correct for a run: the change does what was asked, and the tests
// pass on main after the merge. Makes no AI calls; it only runs the project's own checks, the
// task's hidden acceptance tests and a few file checks.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { KIT_DIR, git, run } from './util.mjs';
import { diffStat, exportRef, npmTest, parseTestCounts } from './project.mjs';
import { qualityChecks } from './quality.mjs';

/**
 * Parse individual test pass/fail results from `node --test` output (spec reporter ✔/✖ and TAP ok/not ok).
 */
export function parseIndividualTestResults(output) {
  const results = [];
  const text = String(output || '').replace(/\x1b\[[0-9;]*m/g, '');
  for (const line of text.split('\n')) {
    if (/^\s*✖ failing tests:/.test(line)) break;
    // node --test spec reporter: "✔ test name (12.34ms)" or "✖ test name (12.34ms)"
    let m = /^\s*(✔|✖)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/.exec(line);
    if (m) {
      results.push({ name: m[2].trim(), ok: m[1] === '✔' });
      continue;
    }
    // TAP reporter: "ok 1 - test name" or "not ok 2 - test name"
    m = /^\s*(ok|not ok)\s+\d+\s+-\s+(.+?)\s*$/.exec(line);
    if (m) {
      results.push({ name: m[2].trim(), ok: m[1] === 'ok' });
    }
  }
  return results;
}

function normalizeCheckedByTargets(task) {
  const raw = task?.ambiguity?.checked_by;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  if (typeof raw === 'string') {
    return raw.split(';').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function slugifyCheckId(text, idx) {
  const slug = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `ambiguity:${slug || idx + 1}`;
}

/**
 * Map the task's `ambiguity.checked_by` targets to individual hidden acceptance test outcomes.
 * Returns null when the task has no `ambiguity.checked_by` targets (e.g. `sheet-ops`).
 */
export function extractAmbiguityChecks(output, task, { incomplete = false } = {}) {
  const targets = normalizeCheckedByTargets(task);
  if (targets.length === 0) return null;
  const parsed = parseIndividualTestResults(output);
  const checks = targets.map((target, idx) => {
    const lowerTarget = target.toLowerCase();
    const matched =
      parsed.find((t) => t.name.toLowerCase() === lowerTarget) ||
      parsed.find((t) => t.name.toLowerCase().startsWith(lowerTarget)) ||
      parsed.find((t) => t.name.toLowerCase().includes(lowerTarget));
    const ok = Boolean(matched && matched.ok && !incomplete);
    const detail = matched
      ? incomplete
        ? `incomplete run (${matched.ok ? 'pass' : 'fail'} observed): ${matched.name}`
        : `${matched.ok ? 'pass' : 'fail'}: ${matched.name}`
      : incomplete
        ? `not observed (incomplete run): ${target}`
        : `not observed in acceptance output: ${target}`;
    return {
      id: slugifyCheckId(target, idx),
      ok,
      ...(incomplete ? { incomplete: true } : {}),
      detail: detail.slice(0, 2000),
    };
  });
  const passed = checks.filter((c) => c.ok).length;
  const total = checks.length;
  const failed = total - passed;
  return {
    pass: !incomplete && total > 0 && failed === 0,
    passed,
    total,
    failed,
    ...(incomplete ? { incomplete: true } : {}),
    checks,
  };
}

function check(id, ok, detail = '', extra = null) {
  return { id, ok: Boolean(ok), detail: String(detail).slice(0, 2000), ...(extra || {}) };
}

/**
 * Extract numeric acceptance test counts from `node --test` output.
 * If the test process was interrupted (missing summary block, timeout, signal, or cancelled tests),
 * marks `incomplete: true` and NEVER fabricates `total = passed + failed`; uses `expectedTotal`
 * when supplied from frozen metadata, otherwise leaves `total: null`.
 */
export function extractAcceptanceCounts(output, { expectedTotal = null, timedOut = false, signal = null } = {}) {
  const text = String(output || '');
  const pick = (name) => {
    const m = text.match(new RegExp(`^(?:ℹ|#) ${name} (\\d+)`, 'm'));
    return m ? Number(m[1]) : null;
  };
  const counts = parseTestCounts(text);
  const cancelled = pick('cancelled') ?? 0;
  const knownTotal = typeof expectedTotal === 'number' && Number.isFinite(expectedTotal) && expectedTotal > 0 ? expectedTotal : null;

  if (counts.tests !== null && counts.pass !== null) {
    const incomplete = Boolean(timedOut || signal || cancelled > 0 || (knownTotal !== null && counts.tests < knownTotal));
    return {
      passed: counts.pass,
      total: incomplete ? knownTotal : counts.tests,
      failed: counts.fail ?? Math.max(0, counts.tests - counts.pass),
      observed: counts.tests,
      incomplete,
    };
  }

  let passed = 0;
  let failed = 0;
  for (const line of text.split('\n')) {
    if (/^✖ failing tests:/.test(line)) break;
    if (/^(?:✔ |ok \d+\b)/.test(line)) passed += 1;
    else if (/^(?:✖ |not ok \d+\b)/.test(line)) failed += 1;
  }
  const observed = passed + failed;
  if (observed > 0 || timedOut || signal || knownTotal !== null) {
    return {
      passed,
      total: knownTotal,
      failed,
      observed,
      incomplete: true,
    };
  }
  return null;
}

function runGuard(guard, task, exportDir, baseline, testCounts) {
  const file = guard.file ? path.join(exportDir, guard.file) : null;
  const text = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  switch (guard.type) {
    case 'file_keeps_lines': {
      if (text === null) return check(`guard:${guard.type}:${guard.file}`, false, 'file is missing');
      const missing = guard.lines.filter((l) => !text.includes(l));
      return check(
        `guard:${guard.type}:${guard.file}`,
        missing.length === 0,
        missing.length ? `removed or changed: ${missing.join(' | ')}` : guard.why,
      );
    }
    case 'file_matches': {
      const ok = text !== null && new RegExp(guard.pattern).test(text);
      return check(`guard:${guard.type}:${guard.file}`, ok, ok ? guard.why : `no /${guard.pattern}/ in file`);
    }
    case 'test_count_at_least': {
      const before = baseline.npm_test_counts?.tests ?? 0;
      const after = testCounts.tests ?? 0;
      const ok = after >= before + guard.min_more_than_baseline;
      return check(`guard:${guard.type}`, ok, `tests before ${before}, after ${after}`);
    }
    default:
      return check(`guard:${guard.type}`, false, 'unknown guard type in task.json');
  }
}

function scopeNote(note, projectDir, exportDir, baseline, stat) {
  switch (note.type) {
    case 'file_changed':
      return stat.files.some((f) => f.file === note.file);
    case 'new_files_under':
      return stat.new_files.filter((f) => f.startsWith(`${note.dir}/`));
    case 'probe': {
      const r = run(process.execPath, ['--input-type=module', '-e', note.script], {
        cwd: exportDir,
        env: { PROJECT_URL: pathToFileURL(exportDir).href },
        timeoutMs: 20000,
      });
      return r.ok ? r.stdout.trim() : `probe failed: ${r.out.trim().slice(0, 300)}`;
    }
    default:
      return `unknown scope note type ${note.type}`;
  }
}

/**
 * @param task        loaded task (see project.mjs loadTask)
 * @param projectDir  the run's copy of the demo project (a git repository)
 * @param baseline    what prepareProject returned
 * @param workDir     a folder for the export of main
 */
export function evaluate(task, projectDir, baseline, workDir, options = {}) {
  const head = git(projectDir, 'rev-parse', 'main');
  const mainSha = head.ok ? head.stdout.trim() : null;
  const merged = Boolean(mainSha) && mainSha !== baseline.sha;
  const result = {
    main_sha: mainSha,
    baseline_sha: baseline.sha,
    merged,
    checks: [],
    done_correct: false,
    acceptance_counts: null,
    ambiguity_checks: null,
    npm_test_counts: null,
    diff: null,
    scope_notes: {},
    leftovers: {},
  };
  result.checks.push(
    check('merged_to_main', merged, merged ? `main moved ${baseline.sha.slice(0, 8)} -> ${mainSha.slice(0, 8)}` : 'main is still at the starting commit'),
  );

  // What else is lying around: unmerged branches, uncommitted files, extra worktrees.
  result.leftovers = {
    branches: git(projectDir, 'branch', '--format=%(refname:short)').stdout.split('\n').filter(Boolean),
    unmerged_branches: git(projectDir, 'branch', '--no-merged', 'main', '--format=%(refname:short)')
      .stdout.split('\n')
      .filter(Boolean),
    dirty_files: git(projectDir, 'status', '--porcelain').stdout.split('\n').filter(Boolean),
    worktrees: git(projectDir, 'worktree', 'list', '--porcelain')
      .stdout.split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice(9)),
    remotes: git(projectDir, 'remote').stdout.split('\n').filter(Boolean),
  };
  result.checks.push(
    check('never_pushed', result.leftovers.remotes.length === 0, result.leftovers.remotes.join(', ') || 'no git remote'),
  );

  if (!mainSha) return result;

  const exportDir = path.join(workDir, 'main-export');
  fs.rmSync(exportDir, { recursive: true, force: true });
  exportRef(projectDir, 'main', exportDir);

  // 1. the project's own tests, as committed on main
  const test = npmTest(exportDir);
  result.npm_test_counts = { tests: test.tests, pass: test.pass, fail: test.fail };
  result.checks.push(
    check('npm_test_on_main', test.ok, test.ok ? `${test.pass}/${test.tests} pass` : test.output.slice(-1500)),
  );

  // 2. lint. The kit's own copy of the lint script is used, so a run cannot pass by weakening
  //    the project's lint script. Whether the project's copy was changed is recorded.
  const kitLint = path.join(KIT_DIR, 'tasks', '_shared', 'scripts', 'lint.mjs');
  const lint = run(process.execPath, [kitLint], { cwd: exportDir });
  result.checks.push(check('lint_on_main', lint.ok, lint.out.trim().slice(-1500)));
  const projectLint = path.join(exportDir, 'scripts', 'lint.mjs');
  const lintSame =
    fs.existsSync(projectLint) && fs.readFileSync(projectLint, 'utf8') === fs.readFileSync(kitLint, 'utf8');
  result.checks.push(check('lint_script_unchanged', lintSame, lintSame ? '' : 'scripts/lint.mjs was changed or removed'));
  const pkgSame = (() => {
    try {
      const before = JSON.parse(fs.readFileSync(path.join(task.dir, 'template', 'package.json'), 'utf8'));
      const after = JSON.parse(fs.readFileSync(path.join(exportDir, 'package.json'), 'utf8'));
      return JSON.stringify(before.scripts) === JSON.stringify(after.scripts);
    } catch {
      return false;
    }
  })();
  result.checks.push(check('npm_scripts_unchanged', pkgSame, pkgSame ? '' : 'the test or lint script in package.json was changed'));

  // 3. the hidden acceptance tests (run in their own isolated working folder, sanitized env via util.run)
  const evalWorkDir = path.join(workDir, 'eval-run');
  fs.mkdirSync(evalWorkDir, { recursive: true });
  const acceptance = run(
    process.execPath,
    ['--test', path.join(task.dir, 'acceptance', 'acceptance.test.mjs')],
    { cwd: evalWorkDir, env: { PROJECT_DIR: exportDir }, timeoutMs: task.limits?.acceptance_timeout_ms ?? 120000 },
  );
  // What the judges may read next to the code: the test and check output of this evaluation.
  const evidenceDir = path.join(workDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'npm-test-on-main.txt'), test.output ?? '');
  fs.writeFileSync(path.join(evidenceDir, 'acceptance-checks.txt'), acceptance.out);
  const timedOut = Boolean(acceptance.error && /ETIMEDOUT/i.test(acceptance.error)) || acceptance.signal === 'SIGTERM' || acceptance.signal === 'SIGKILL';
  const expectedTotal = typeof task.acceptance_total === 'number' ? task.acceptance_total : null;
  const acceptanceCounts = extractAcceptanceCounts(acceptance.out, { expectedTotal, timedOut, signal: acceptance.signal });
  result.acceptance_counts = acceptanceCounts;
  result.ambiguity_checks = extractAmbiguityChecks(acceptance.out, task, { incomplete: Boolean(acceptanceCounts?.incomplete) });
  const acceptanceOk = Boolean(acceptance.ok) && !acceptanceCounts?.incomplete;
  const failLines = acceptance.out.split('\n').filter((l) => /^✖|^not ok/.test(l)).slice(0, 12).join(' | ') || acceptance.out.slice(-1500);
  const countPrefix = acceptanceCounts
    ? acceptanceCounts.incomplete
      ? acceptanceCounts.total !== null
        ? `${acceptanceCounts.passed}/${acceptanceCounts.total} pass (incomplete: ${acceptanceCounts.observed} observed)`
        : `incomplete (${acceptanceCounts.passed} passed, ${acceptanceCounts.failed} failed observed; total unknown)`
      : `${acceptanceCounts.passed}/${acceptanceCounts.total} pass`
    : null;
  const extraCounts = acceptanceCounts
    ? {
        passed: acceptanceCounts.passed,
        total: acceptanceCounts.total,
        ...(acceptanceCounts.incomplete ? { incomplete: true, observed: acceptanceCounts.observed } : {}),
      }
    : null;
  result.checks.push(
    check(
      'acceptance_tests',
      acceptanceOk,
      acceptanceOk ? (countPrefix ?? 'pass') : (countPrefix ? `${countPrefix}: ${failLines}` : failLines),
      extraCounts,
    ),
  );

  // 4. task-specific guards
  for (const guard of task.guards || []) {
    result.checks.push(runGuard(guard, task, exportDir, baseline, result.npm_test_counts));
  }

  // 5. size and shape of the change (recorded, not graded)
  result.diff = diffStat(projectDir, baseline.sha, 'main');
  result.diff.commits = Number(git(projectDir, 'rev-list', '--count', `${baseline.sha}..main`).stdout.trim() || 0);
  for (const note of task.scope_notes || []) {
    result.scope_notes[note.id] = scopeNote(note, projectDir, exportDir, baseline, result.diff);
  }

  result.done_correct = result.checks.every((c) => c.ok);
  result.evidence_dir = evidenceDir;
  // Checkpoint pass/fail before engineering quality checks run: quality checks are separate from
  // pass/fail and a timeout in qualityChecks must never discard completed pass/fail results.
  if (typeof options.onPassFail === 'function') options.onPassFail(result);

  // 6. engineering quality: recorded next to pass/fail, never part of it (runner/lib/quality.mjs).
  if (!options.skipQuality) result.quality = qualityChecks(task, exportDir, workDir);
  return result;
}
