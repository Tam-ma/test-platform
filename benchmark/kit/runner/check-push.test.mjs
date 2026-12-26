import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pushProblems } from './check-push.mjs';

// Put together here, so that this file passes the check itself.
const HOME = ['', 'Users', 'jane', 'secret.txt'].join('/');

function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-push-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: path.join(dir, 'work'), encoding: 'utf8', stdio: 'pipe' });
  fs.mkdirSync(path.join(dir, 'work'));
  execFileSync('git', ['init', '-q', '--bare', path.join(dir, 'origin.git')]);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', path.join(dir, 'origin.git'));
  const write = (name, text) => { const f = path.join(dir, 'work', name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  const commit = (msg = 'x') => { git('add', '-A'); git('commit', '-qm', msg); };
  write('README.md', 'hello\n');
  commit();
  git('push', '-q', '-u', 'origin', 'main');
  return { cwd: path.join(dir, 'work'), origin: path.join(dir, 'origin.git'), git, write, commit };
}

test('ordinary changes and made-up names pass', (t) => {
  const r = repo(t);
  r.write('benchmark/kit/runner/a.mjs', "const p = '/Users/example/x';\n");
  r.write('packages/api/src/services/bench/fixtures/s1__orch-model-a__task-alpha__run-1.json', '{}\n');
  r.commit();
  assert.deepEqual(pushProblems(r.cwd), []);
});

test('result and self-test folders, run files, inner repositories and home paths are refused', (t) => {
  const r = repo(t);
  r.write('benchmark/kit/scratch-tests/work/selftest-1/a.txt', 'x\n');
  r.write('results-s0-x/summary.csv', 'x\n');
  r.write('other/s0__orch-m__task-t__run-2.json', '{}\n');
  r.write('notes.md', `see ${HOME}\n`);
  fs.mkdirSync(path.join(r.cwd, 'inner'));
  const inner = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: path.join(r.cwd, 'inner'), stdio: 'pipe' });
  inner('init', '-q');
  inner('commit', '-q', '--allow-empty', '-m', 'x');
  r.commit();
  const p = pushProblems(r.cwd).join('\n');
  for (const what of [/scratch-tests.*self-test folder/, /results-s0-x.*results/, /run-2\.json: a run's result/, /notes\.md: a path/, /inner: another git repository/]) assert.match(p, what);
});

test('a file removed again in a later commit is still refused; what origin already has is not', (t) => {
  const r = repo(t);
  r.write('notes.md', `see ${HOME}\n`);
  r.commit();
  r.write('notes.md', 'clean\n');
  r.commit();
  assert.equal(pushProblems(r.cwd).length, 1);
  r.git('push', '-q', 'origin', 'main');
  assert.deepEqual(pushProblems(r.cwd), []);
});

test('--push pushes a clean branch and refuses the other', (t) => {
  const r = repo(t);
  const run = () => spawnSync(process.execPath, [fileURLToPath(new URL('./check-push.mjs', import.meta.url)), '--push'], { cwd: r.cwd, encoding: 'utf8' });
  const remote = () => execFileSync('git', ['rev-parse', 'main'], { cwd: r.origin, encoding: 'utf8' });
  r.write('a.txt', 'fine\n');
  r.commit();
  assert.equal(run().status, 0);
  assert.equal(remote(), r.git('rev-parse', 'HEAD'));
  const before = remote();
  r.write('evidence/a.txt', 'x\n');
  r.commit();
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /NOT PUSHED/);
  assert.equal(remote(), before);
});
