import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readLocalBuild } from './lib/app.mjs';
import { analysisMarkdown, analyseRun } from './lib/run-analysis.mjs';

const commit = 'a'.repeat(40);
const good = { base: 'v0.1.78', commit, branches: [{ name: 'fix/one', commit: 'b'.repeat(40) }], tammad_sha256: 'sha' };

test('a local build says what it was built from; a release has no such file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-build-'));
  const file = path.join(dir, 'build.json');
  try {
    assert.equal(readLocalBuild(file, 'sha'), null);
    const read = (b) => { fs.writeFileSync(file, JSON.stringify(b)); return () => readLocalBuild(file, 'sha'); };
    assert.deepEqual(read(good)(), { base: 'v0.1.78', commit, branches: good.branches });
    assert.throws(read({ ...good, commit: 'abc123' }), /full id/);
    assert.throws(read({ ...good, branches: [{ name: 'fix/one' }] }), /branches/);
    assert.throws(read({ ...good, tammad_sha256: 'other' }), /another build/);
    fs.writeFileSync(file, '{');
    assert.throws(() => readLocalBuild(file, 'sha'), /not readable/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the analysis names the branches of a local build', () => {
  const md = analysisMarkdown(analyseRun({ result: { run_id: 'r', outcome: 'timeout', app: { version: '0.1.78', local_build: { base: 'v0.1.78', commit, branches: good.branches } } } }));
  assert.match(md, /built here/);
  assert.match(md, /v0\.1\.78 plus fix\/one \(bbbbbbbbb\)/);
});
