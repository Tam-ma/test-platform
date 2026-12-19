// Which app version a run expects (runner/lib/app-version.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appVersionCheck } from './lib/app-version.mjs';

const app = (version, cli_version = version) => ({ version, cli_version, path: '/A.app' });

test('by default the run takes the version of the app; a different pin is only a note', () => {
  assert.deepEqual(appVersionCheck(app('0.1.65'), { writtenFor: '0.1.65' }), { ok: true, want: '0.1.65', from: 'app', note: null, error: null });
  const r = appVersionCheck(app('0.1.65'), { writtenFor: '0.1.63' });
  assert.equal(r.ok, true);
  assert.equal(r.want, '0.1.65');
  assert.match(r.note, /written for Tamma Desktop 0\.1\.63; running 0\.1\.65/);
});

test('the app and its tamma tool must be one release', () => {
  assert.equal(appVersionCheck(app('0.1.65', '0.1.64')).ok, false);
  assert.match(appVersionCheck(app('0.1.65', null)).error, /no tamma tool/);
  assert.equal(appVersionCheck(app(null, null)).ok, false);
});

test('--app-version / BENCH_APP_VERSION pins: the app must be exactly that version', () => {
  assert.equal(appVersionCheck(app('0.1.65'), { pin: '0.1.65', writtenFor: '0.1.63' }).ok, true);
  const r = appVersionCheck(app('0.1.65'), { pin: '0.1.63' });
  assert.equal(r.ok, false);
  assert.equal(r.from, 'pin');
  assert.match(r.error, /get-app\.sh v0\.1\.63/);
});

test('a release older than the kit supports is refused, pinned or not', () => {
  assert.match(appVersionCheck(app('0.1.21')).error, /0\.1\.22 or newer/);
  assert.equal(appVersionCheck(app('0.1.21'), { pin: '0.1.21' }).ok, false);
  assert.equal(appVersionCheck(app('0.1.22')).ok, true);
  assert.equal(appVersionCheck(app('0.2.0')).ok, true);
});
