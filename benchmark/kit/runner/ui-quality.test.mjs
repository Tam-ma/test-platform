import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCodexUnavailable,
  classifyTransitions,
  computeRowProfile,
  estimateVerticalShift,
  evaluateUiQualityOutcome,
  fmtTimestamp,
  reviewFramesWithAstra,
  selectKeyFrames,
} from './lib/ui-quality.mjs';

test('estimateVerticalShift recovers exact vertical pixel shift from row profiles', () => {
  const w = 64;
  const h = 360;
  const makeBuf = (shiftY) => {
    const buf = new Uint8Array(w * h);
    // Draw horizontal text-like bands at fixed vertical offsets shifted by shiftY.
    for (const bandY of [130, 155, 190, 225]) {
      const y = bandY + shiftY;
      if (y < 0 || y >= h - 4) continue;
      for (let dy = 0; dy < 4; dy++) {
        for (let x = 8; x < w - 8; x++) {
          buf[(y + dy) * w + x] = (x % 3 === 0) ? 220 : 40;
        }
      }
    }
    return buf;
  };
  const p0 = computeRowProfile(makeBuf(0), w, h);
  const pDown = computeRowProfile(makeBuf(50), w, h);
  const pUp = computeRowProfile(makeBuf(-50), w, h);

  const down = estimateVerticalShift(p0, pDown, 100);
  assert.equal(down.dy, 50);
  assert.ok(down.corr > 0.99, `expected r>0.99, got ${down.corr}`);

  const up = estimateVerticalShift(p0, pUp, 100);
  assert.equal(up.dy, -50);
  assert.ok(up.corr > 0.99, `expected r>0.99, got ${up.corr}`);
});

test('classifyTransitions flags 50px oscillation and ignores normal auto-scroll and user scrolls', () => {
  const transitions = [
    // Normal downward auto-scroll as chat messages arrive (negative dy, one-way): NOT a jump
    { t: 50.0, dt: 2.0, dy: -82, corr: 0.99, zeroCorr: 0.05 },
    { t: 55.0, dt: 5.0, dy: -105, corr: 0.99, zeroCorr: 0.02 },
    // User-caused downward scroll: NOT a jump
    { t: 120.5, dt: 1.0, dy: 90, corr: 0.99, zeroCorr: 0.01 },
    // Tiny 22px typing jitter: below threshold, NOT a jump
    { t: 160.0, dt: 1.0, dy: 22, corr: 0.92, zeroCorr: 0.5 },
    { t: 161.0, dt: 1.0, dy: -22, corr: 0.92, zeroCorr: 0.5 },
    { t: 162.0, dt: 1.0, dy: 22, corr: 0.92, zeroCorr: 0.5 },
    // Real 50px approvals-poll oscillation: MUST be flagged
    { t: 855.25, dt: 0.5, dy: -50, corr: 0.997, zeroCorr: -0.16 },
    { t: 855.75, dt: 0.5, dy: 50, corr: 0.999, zeroCorr: -0.16 },
    { t: 856.25, dt: 0.5, dy: -50, corr: 0.997, zeroCorr: -0.16 },
    { t: 856.75, dt: 0.5, dy: 50, corr: 0.999, zeroCorr: -0.16 },
  ];

  const findings = classifyTransitions(transitions, {
    scrollTimes: [{ t: 120.0 }],
    clickTimes: [],
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'oscillation');
  assert.equal(findings[0].amplitude_px, 50);
  assert.equal(findings[0].reversals, 3);
  assert.equal(findings[0].timestamp, `${fmtTimestamp(855.25)}-${fmtTimestamp(856.75)}`);
});

test('classifyTransitions flags unprovoked large downward jump when not caused by scroll', () => {
  const transitions = [
    { t: 300.0, dt: 1.0, dy: 85, corr: 0.98, zeroCorr: 0.05 },
  ];
  const unprovoked = classifyTransitions(transitions, { scrollTimes: [], clickTimes: [] });
  assert.equal(unprovoked.length, 1);
  assert.equal(unprovoked[0].kind, 'large_shift');

  const scrollCaused = classifyTransitions(transitions, { scrollTimes: [{ t: 299.5 }], clickTimes: [] });
  assert.equal(scrollCaused.length, 0);
});

test('selectKeyFrames captures post-scroll open card state (sticky overlap) and stage starts', () => {
  const v0 = Date.parse('2026-12-18T13:50:38.726Z');
  const iso = (s) => new Date(v0 + s * 1000).toISOString();
  const timeline = {
    person_tool_calls: [
      { tool: 'scroll', at: iso(220.08) },
    ],
    app_events: [
      { type: 'TASK.GATE.OPENED', at: iso(203.43), summary: 'Open points in the requirements' },
      { type: 'TASK.GATE.RESOLVED', at: iso(242.47), summary: 'resolved' },
      { type: 'WORKFLOW.STAGE.STARTED', at: iso(242.47), summary: 'stage_id=brief' },
      { type: 'WORKFLOW.STAGE.STARTED', at: iso(306.09), summary: 'stage_id=implement' },
    ],
  };
  const kfs = selectKeyFrames({
    duration: 900,
    timeline,
    videoStartedAt: '2026-12-18T13:50:38.726Z',
    jumpFindings: [],
  });
  assert.ok(kfs.some((k) => k.tag === 'card-open' && Math.abs(k.t - 205.43) < 1));
  assert.ok(kfs.some((k) => k.tag === 'card-scrolled' && k.t >= 221 && k.t <= 241), `missing card-scrolled in ${JSON.stringify(kfs)}`);
  assert.ok(kfs.some((k) => k.tag === 'stage-implement'));
});

test('evaluateUiQualityOutcome fails on confirmed jump or overlap and passes on clean review', () => {
  const clean = evaluateUiQualityOutcome({
    jumpFindings: [],
    visualReview: { status: 'reviewed', findings: [] },
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.failing_count, 0);

  const overlapFail = evaluateUiQualityOutcome({
    jumpFindings: [],
    visualReview: {
      status: 'reviewed',
      findings: [{ timestamp: '03:50.84', category: 'overlap', severity: 'defect', confirmed: true, what: 'Sticky form covers card heading', frame: '/tmp/f.png' }],
    },
  });
  assert.equal(overlapFail.ok, false);
  assert.equal(overlapFail.failing_count, 1);

  const jumpFail = evaluateUiQualityOutcome({
    jumpFindings: [{ kind: 'oscillation', start_s: 855.25, end_s: 869.25, timestamp: '14:15.25-14:29.25', transitions: 29, reversals: 28, amplitude_px: 50, what: '50px oscillation', contact_sheet: '/tmp/s.png' }],
    visualReview: { status: 'reviewed', findings: [] },
  });
  assert.equal(jumpFail.ok, false);
  assert.equal(jumpFail.failing_count, 1);
});

test('classifyCodexUnavailable classifies usage limit, missing binary, auth, network, timeout, and ignores ok runs', () => {
  assert.equal(
    classifyCodexUnavailable(
      { ok: false, status: 1, timedOut: false },
      'ERROR: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 21st, 2026 6:23 PM.',
    ),
    'usage_limit',
  );
  assert.equal(classifyCodexUnavailable({ ok: false, status: 127, timedOut: false }, 'codex: command not found'), 'binary_missing');
  assert.equal(classifyCodexUnavailable({ ok: false, status: null, error: 'spawn codex ENOENT', timedOut: false }, ''), 'binary_missing');
  assert.equal(classifyCodexUnavailable({ ok: false, status: 1, timedOut: false }, '401 Unauthorized: token expired'), 'auth');
  assert.equal(classifyCodexUnavailable({ ok: false, status: 1, timedOut: false }, 'fetch failed: ECONNREFUSED'), 'network');
  assert.equal(classifyCodexUnavailable({ ok: false, status: null, timedOut: true }, ''), 'timeout');
  assert.equal(classifyCodexUnavailable({ ok: true, status: 0, timedOut: false }, 'billing page screenshot has no defects'), null);
});

test('evaluateUiQualityOutcome records unavailable vision review and preserves jump detector verdict', () => {
  const cleanUnavailable = evaluateUiQualityOutcome({
    jumpFindings: [],
    visualReview: { status: 'unavailable', reason: 'usage_limit', findings: [] },
  });
  assert.equal(cleanUnavailable.ok, true);
  assert.equal(cleanUnavailable.vision_review, 'unavailable');
  assert.equal(cleanUnavailable.failing_count, 0);
  assert.match(cleanUnavailable.detail, /vision review: unavailable/);

  const jumpUnavailable = evaluateUiQualityOutcome({
    jumpFindings: [{ kind: 'oscillation', start_s: 855.25, end_s: 869.25, timestamp: '14:15.25-14:29.25', transitions: 29, reversals: 28, amplitude_px: 50, what: '50px oscillation', contact_sheet: '/tmp/s.png' }],
    visualReview: { status: 'unavailable', reason: 'usage_limit', findings: [] },
  });
  assert.equal(jumpUnavailable.ok, false);
  assert.equal(jumpUnavailable.vision_review, 'unavailable');
  assert.equal(jumpUnavailable.failing_count, 1);
  assert.match(jumpUnavailable.detail, /vision review: unavailable/);
});

test('reviewFramesWithAstra degrades to unavailable on usage-limit error, missing binary, auth error, and hang without hanging or throwing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-quality-codex-test-'));
  try {
    const dummyImg = path.join(tmpDir, 'frame.png');
    fs.writeFileSync(dummyImg, 'not-a-real-png');
    const items = [{ kind: 'keyframe', timestamp: '00:10.00', context: 'test frame', path: dummyImg }];

    // 1. Fake codex exiting with the exact usage-limit error
    const usageLimitBin = path.join(tmpDir, 'fake-codex-usage-limit.sh');
    fs.writeFileSync(
      usageLimitBin,
      '#!/bin/sh\necho "ERROR: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 21st, 2026 6:23 PM." >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const usageRes = await reviewFramesWithAstra({
      items,
      outDir: path.join(tmpDir, 'out-usage'),
      codexBin: usageLimitBin,
      timeoutMs: 5000,
    });
    assert.equal(usageRes.status, 'unavailable');
    assert.equal(usageRes.reason, 'usage_limit');
    assert.deepEqual(usageRes.findings, []);
    const outcomeClean = evaluateUiQualityOutcome({ jumpFindings: [], visualReview: usageRes });
    assert.equal(outcomeClean.ok, true);
    assert.equal(outcomeClean.vision_review, 'unavailable');

    // 2. Fake codex that hangs -> must be killed at timeoutMs and return status=unavailable, reason=timeout
    const hangBin = path.join(tmpDir, 'fake-codex-hang.sh');
    fs.writeFileSync(hangBin, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const t0 = Date.now();
    const hangRes = await reviewFramesWithAstra({
      items,
      outDir: path.join(tmpDir, 'out-hang'),
      codexBin: hangBin,
      timeoutMs: 600,
    });
    const elapsed = Date.now() - t0;
    assert.equal(hangRes.status, 'unavailable');
    assert.equal(hangRes.reason, 'timeout');
    assert.deepEqual(hangRes.findings, []);
    assert.ok(elapsed < 5000, `expected timeout kill well under 5s, took ${elapsed}ms`);

    // 3. Missing codex binary -> unavailable (binary_missing), no throw
    const missingRes = await reviewFramesWithAstra({
      items,
      outDir: path.join(tmpDir, 'out-missing'),
      codexBin: path.join(tmpDir, 'does-not-exist-codex'),
      timeoutMs: 5000,
    });
    assert.equal(missingRes.status, 'unavailable');
    assert.equal(missingRes.reason, 'binary_missing');
    assert.deepEqual(missingRes.findings, []);

    // 4. Fake codex failing with auth error -> unavailable (auth)
    const authBin = path.join(tmpDir, 'fake-codex-auth.sh');
    fs.writeFileSync(authBin, '#!/bin/sh\necho "ERROR: 401 Unauthorized - not logged in" >&2\nexit 1\n', { mode: 0o755 });
    const authRes = await reviewFramesWithAstra({
      items,
      outDir: path.join(tmpDir, 'out-auth'),
      codexBin: authBin,
      timeoutMs: 5000,
    });
    assert.equal(authRes.status, 'unavailable');
    assert.equal(authRes.reason, 'auth');
    assert.deepEqual(authRes.findings, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
