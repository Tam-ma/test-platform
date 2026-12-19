// The UI driver's use of the sandbox (runner/lib/run-sandbox.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { pointRunnerAtRun } from './lib/run-sandbox.mjs';

test('pointRunnerAtRun: the runner and every child it starts use the run root for temp files and caches, then get the old values back', () => {
  const sb = { env: () => ({ HOME: '/real/home', TMPDIR: '/run/tmp', TMP: '/run/tmp', TEMP: '/run/tmp', npm_config_cache: '/run/cache/npm', XDG_CACHE_HOME: '/run/xdg/cache' }) };
  const before = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, npm: process.env.npm_config_cache };
  const restore = pointRunnerAtRun(sb);
  try {
    assert.equal(process.env.TMPDIR, '/run/tmp');
    assert.equal(os.tmpdir(), '/run/tmp', 'node reads TMPDIR on every call');
    assert.equal(process.env.npm_config_cache, '/run/cache/npm');
    assert.equal(process.env.HOME, before.HOME, 'HOME stays (sign-ins)');
  } finally {
    restore();
  }
  assert.equal(process.env.TMPDIR, before.TMPDIR);
  assert.equal(process.env.npm_config_cache, before.npm);
});
