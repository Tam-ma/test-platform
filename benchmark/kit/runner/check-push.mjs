#!/usr/bin/env node
// This repository is public: a push must not carry run results, self-test output or paths of a person's
// home folder. Looks at every commit that is not on origin yet, not only at the last state, because a
// file removed again later is still in the history.
//   node benchmark/kit/runner/check-push.mjs            check only (exit 1: do not push)
//   node benchmark/kit/runner/check-push.mjs --push     check, then push this branch to origin
//   node benchmark/kit/runner/check-push.mjs <a>..<b>   check this range (used by CI)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FOLDER = /(^|\/)(scratch-tests|selftest-[^/]*|results(-[^/]*)?|project-copies|rescore-[^/]*|work-claude-code|evidence)\//;
const RUN_FILE = /(^|\/)s\d+__[^/]*__run-\d+[^/]*$/;
// Files made up for tests are named like run files.
const MADE_UP = /^packages\/api\/src\/services\/bench\/fixtures\//;
// Names that stand for nobody.
const HOME_PATH = /\/Users\/(?!(?:example|someone|real|me|you|runner|Shared)\b)[A-Za-z0-9][\w.-]*/;

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30 });

/** What must not be pushed, one line each. `range`: arguments of `git log`. */
export function pushProblems(cwd, range = ['HEAD', '--not', '--remotes=origin']) {
  const problems = new Set();
  for (const commit of git(cwd, ['rev-list', '--no-merges', ...range]).split('\n').filter(Boolean)) {
    const at = commit.slice(0, 8);
    for (const line of git(cwd, ['-c', 'core.quotePath=false', 'show', '--raw', '--no-renames', '--no-abbrev', '--format=', commit]).split('\n').filter(Boolean)) {
      const [info, file] = line.split('\t');
      const [, mode, , , status] = info.split(' ');
      if (status === 'D') continue;
      if (mode === '160000') problems.add(`${at} ${file}: another git repository`);
      else if (FOLDER.test(file)) problems.add(`${at} ${file}: a results or self-test folder`);
      else if (RUN_FILE.test(file) && !MADE_UP.test(file)) problems.add(`${at} ${file}: a run's result file`);
    }
    let file = '';
    for (const line of git(cwd, ['-c', 'core.quotePath=false', 'show', '--text', '--no-renames', '--no-ext-diff', '--unified=0', '--format=', commit]).split('\n')) {
      if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '');
      else if (line.startsWith('+') && HOME_PATH.test(line)) problems.add(`${at} ${file}: a path in a person's home folder`);
    }
  }
  return [...problems];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
  const cwd = process.cwd();
  const range = process.argv.slice(2).filter((a) => a !== '--push');
  const problems = pushProblems(cwd, range.length ? range : undefined);
  if (problems.length) {
    console.error(`NOT PUSHED: ${problems.length} thing(s) that must not be public:`);
    for (const p of problems.slice(0, 30)) console.error(`  - ${p}`);
    if (problems.length > 30) console.error(`  … and ${problems.length - 30} more`);
    process.exit(1);
  }
  console.log('nothing private in the commits to push');
  if (process.argv.includes('--push')) execFileSync('git', ['push', '-u', 'origin', 'HEAD'], { cwd, stdio: 'inherit' });
}
