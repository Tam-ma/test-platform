// Post-run UI quality check (`ui_quality`) for UI benchmark recordings.
//
// Runs on the scoring budget (never the 30-min run cap), bounded to <= 5 minutes:
//   1. Jump detection: samples the main conversation content region with ffmpeg at 4-5 fps,
//      computes horizontal-gradient row profiles, and estimates vertical shift via normalized
//      cross-correlation across non-duplicate frames. Flags:
//        - oscillations: repeated alternating up/down shifts of matching magnitude
//        - unprovoked large shifts not caused by user scroll actions or normal bottom append
//      Generates a labeled contact-sheet PNG for every flagged jump.
//   2. Visual review: extracts key frames (stage changes, cards appearing & active/post-scroll
//      card states, plus every flagged jump contact sheet) and asks Astra (`gpt-6.3-astra` via
//      `codex exec -i ... --output-schema`) to check for overlap, clipped/covered text, flicker,
//      jumps, and broken layout.
//   3. Result check: fails (`ok: false`) on any confirmed jump or overlap (or broken layout).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cleanEnv } from './app.mjs';
import { killProcessGroup, runAsync } from './post-run.mjs';

export const UI_QUALITY_MAX_MS = 5 * 60_000;
export const DEFAULT_FPS = 4;
export const DEFAULT_MODEL = 'gpt-6.3-astra';

// Main conversation scroll region of the Tamma Desktop window (excludes left sidebar,
// top titlebar, right diff drawer, and bottom composer/sub-agent/status area).
export const DEFAULT_CROP = {
  xFrac: 0.16,
  yFrac: 0.055,
  wFrac: 0.58,
  hFrac: 0.60,
};

export const VISUAL_REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['timestamp', 'category', 'severity', 'confirmed', 'what', 'frame'],
        properties: {
          timestamp: { type: 'string' },
          category: {
            type: 'string',
            enum: ['overlap', 'clipped_text', 'jump', 'flicker', 'broken_layout'],
          },
          severity: { type: 'string', enum: ['defect', 'minor'] },
          confirmed: { type: 'boolean' },
          what: { type: 'string' },
          frame: { type: 'string' },
        },
      },
    },
  },
};

export function fmtTimestamp(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

export async function probeVideo(videoPath, timeoutMs = 15_000) {
  const r = await runAsync(
    'ffprobe',
    [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,nb_frames,duration:format=duration',
      '-of', 'json',
      videoPath,
    ],
    { timeoutMs },
  );
  if (!r.ok) {
    throw new Error(`ffprobe failed on ${videoPath}: ${(r.stderr || r.error || '').trim().slice(0, 200)}`);
  }
  const j = JSON.parse(r.stdout);
  const stream = (j.streams || [])[0];
  if (!stream) throw new Error(`no video stream in ${videoPath}`);
  const width = Number(stream.width);
  const height = Number(stream.height);
  const duration = Number(stream.duration ?? j.format?.duration ?? 0);
  if (!width || !height || !duration) {
    throw new Error(`invalid video metadata (${width}x${height}, ${duration}s)`);
  }
  return { width, height, duration, nbFrames: Number(stream.nb_frames || 0) };
}

/** Computes horizontal-gradient energy per row on an 8-bit grayscale buffer. */
export function computeRowProfile(buf, width, height) {
  const prof = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    const off = y * width;
    let sum = 0;
    for (let x = 1; x < width; x++) {
      sum += Math.abs(buf[off + x] - buf[off + x - 1]);
    }
    prof[y] = sum / width;
  }
  return prof;
}

/**
 * Estimates vertical shift `dy` (pixels; positive = content moved DOWN, negative = UP)
 * between two 1D row profiles via normalized cross-correlation (Pearson r).
 */
export function estimateVerticalShift(profA, profB, maxLag = 140) {
  const h = profA.length;
  const lag = Math.min(maxLag, Math.floor(h / 3));
  const y0 = lag;
  const y1 = h - lag;
  const n = y1 - y0;
  if (n < 16) return { dy: 0, corr: 0, zeroCorr: 1 };

  let meanA = 0;
  for (let y = y0; y < y1; y++) meanA += profA[y];
  meanA /= n;
  let varA = 0;
  for (let y = y0; y < y1; y++) {
    const d = profA[y] - meanA;
    varA += d * d;
  }
  if (varA < 1e-3) return { dy: 0, corr: 0, zeroCorr: 1 };

  let bestDy = 0;
  let bestCorr = -2;
  let zeroCorr = -2;
  for (let dy = -lag; dy <= lag; dy++) {
    let meanB = 0;
    for (let y = y0; y < y1; y++) meanB += profB[y + dy];
    meanB /= n;
    let cov = 0;
    let varB = 0;
    for (let y = y0; y < y1; y++) {
      const da = profA[y] - meanA;
      const db = profB[y + dy] - meanB;
      cov += da * db;
      varB += db * db;
    }
    const corr = varB > 1e-3 ? cov / Math.sqrt(varA * varB) : 0;
    if (dy === 0) zeroCorr = corr;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestDy = dy;
    }
  }
  return { dy: bestDy, corr: bestCorr, zeroCorr };
}

/**
 * Maps person_tool_calls timestamps in timeline.json to video seconds.
 * Returns { videoStartMs, scrollTimes, clickTimes }.
 */
export function extractTimelineActionTimes(timeline, videoStartedAt = null) {
  const calls = Array.isArray(timeline?.person_tool_calls) ? timeline.person_tool_calls : [];
  let videoStartMs = videoStartedAt ? Date.parse(videoStartedAt) : NaN;
  if (!Number.isFinite(videoStartMs) && calls.length > 0) {
    // Fallback when result.video.started_at is absent (e.g. crashed/legacy runs like u41e):
    // recorder starts ~1.5s before the first launch_app tool call.
    const first = Date.parse(calls[0].at);
    if (Number.isFinite(first)) videoStartMs = first - 1500;
  }
  const scrollTimes = [];
  const clickTimes = [];
  if (Number.isFinite(videoStartMs)) {
    for (const c of calls) {
      const t = (Date.parse(c.at) - videoStartMs) / 1000;
      if (!Number.isFinite(t) || t < -2) continue;
      if (c.tool === 'scroll') {
        scrollTimes.push({ t, delta: c.delta ?? null });
      } else if (c.tool === 'click') {
        const label = String(c.target?.label_contains || c.target?.label || c.element?.label || '');
        clickTimes.push({ t, label });
        if (/jump to latest/i.test(label)) {
          scrollTimes.push({ t, delta: null, via: 'jump_to_latest' });
        }
      }
    }
  }
  return { videoStartMs: Number.isFinite(videoStartMs) ? videoStartMs : null, scrollTimes, clickTimes };
}

function nearAnyTime(t, list, beforeS = 0.6, afterS = 2.6) {
  return list.some((item) => t >= item.t - beforeS && t <= item.t + afterS);
}

/**
 * Classifies vertical-shift transitions into confirmed UI jump findings:
 *  - `oscillation`: repeated alternating up/down shifts of matching magnitude
 *  - `large_shift`: unprovoked large downward shift (viewport jumping back up without scroll)
 *    or sudden snap-back cycle not caused by scrolling.
 */
export function classifyTransitions(transitions, { scrollTimes = [], clickTimes = [] } = {}) {
  const findings = [];

  // 1. Oscillations: consecutive alternating high-correlation shifts of >= 28px within <= 4.5s.
  const oscCandidates = transitions.filter(
    (x) => Math.abs(x.dy) >= 28 && x.corr >= 0.90 && (x.corr - x.zeroCorr) >= 0.15,
  );
  const rawOsc = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.reversals >= 2) rawOsc.push(cur);
    cur = null;
  };
  for (const x of oscCandidates) {
    if (!cur) {
      cur = {
        start: x.t,
        end: x.t,
        lastT: x.t,
        lastDy: x.dy,
        reversals: 0,
        items: [x],
      };
      continue;
    }
    const gap = x.t - cur.lastT;
    const opposite = (x.dy > 0) !== (cur.lastDy > 0);
    const absCur = Math.abs(x.dy);
    const absPrev = Math.abs(cur.lastDy);
    const magSimilar = Math.min(absCur, absPrev) / Math.max(absCur, absPrev) >= 0.72 || Math.abs(absCur - absPrev) <= 8;
    // Allow 2x harmonic (e.g. +100px / -100px inside a 50px poll oscillation).
    const harmonic = cur.reversals >= 2 && (Math.abs(absCur - absPrev * 2) <= 10 || Math.abs(absPrev - absCur * 2) <= 10);

    if (gap <= 4.5 && opposite && (magSimilar || harmonic)) {
      cur.end = x.t;
      cur.lastT = x.t;
      cur.lastDy = x.dy;
      cur.reversals += 1;
      cur.items.push(x);
    } else if (gap <= 4.5 && !opposite && cur.reversals >= 1 && magSimilar) {
      // Tolerate an aliased beat when 2fps capture skips one half-cycle.
      cur.end = x.t;
      cur.lastT = x.t;
      cur.lastDy = x.dy;
      cur.items.push(x);
    } else {
      flush();
      cur = {
        start: x.t,
        end: x.t,
        lastT: x.t,
        lastDy: x.dy,
        reversals: 0,
        items: [x],
      };
    }
  }
  flush();

  // Merge adjacent oscillations separated by <= 6s of similar amplitude.
  const mergedOsc = [];
  for (const o of rawOsc) {
    const prev = mergedOsc.at(-1);
    if (prev && o.start - prev.end <= 6.0) {
      prev.end = o.end;
      prev.reversals += o.reversals;
      prev.items.push(...o.items);
    } else {
      mergedOsc.push({ ...o, items: [...o.items] });
    }
  }

  for (const o of mergedOsc) {
    // Check whether opposing user scrolls actually explain the reversals.
    const scrollsInWindow = scrollTimes.filter((s) => s.t >= o.start - 1.0 && s.t <= o.end + 1.0).length;
    if (scrollsInWindow >= o.reversals) continue;
    const mags = o.items.map((i) => Math.abs(i.dy)).sort((a, b) => a - b);
    const medianPx = mags[Math.floor(mags.length / 2)];
    const maxPx = mags[mags.length - 1];
    findings.push({
      kind: 'oscillation',
      start_s: Number(o.start.toFixed(2)),
      end_s: Number(o.end.toFixed(2)),
      timestamp: `${fmtTimestamp(o.start)}-${fmtTimestamp(o.end)}`,
      transitions: o.items.length,
      reversals: o.reversals,
      amplitude_px: medianPx,
      max_shift_px: maxPx,
      scroll_caused: false,
      what: `Vertical oscillation of ~${medianPx}px across ${o.items.length} transitions (${o.reversals} reversals) from ${fmtTimestamp(o.start)} to ${fmtTimestamp(o.end)}`,
      sample_times: pickOscillationSampleTimes(o),
    });
  }

  // 2. Unprovoked large shifts outside oscillation windows:
  //    - sudden downward jump (dy >= +60px, viewport jumped back up) with no user scroll/click nearby
  //    - sudden snap-back pair (|dy| >= 50px followed within 4s by opposite shift of similar size) without scroll
  const inOsc = (t) => findings.some((f) => t >= f.start_s - 2.0 && t <= f.end_s + 2.0);
  const largeReported = [];
  for (let i = 0; i < transitions.length; i++) {
    const x = transitions[i];
    if (inOsc(x.t)) continue;
    if (x.corr < 0.92 || (x.corr - x.zeroCorr) < 0.25) continue;
    if (nearAnyTime(x.t, scrollTimes, 0.8, 2.8)) continue;
    if (nearAnyTime(x.t, clickTimes, 0.5, 2.0)) continue;
    if (largeReported.some((t) => Math.abs(t - x.t) < 5.0)) continue;

    // Check for immediate snap-back (1 full up/down cycle without scroll)
    const next = transitions[i + 1];
    const snapBack = next
      && !inOsc(next.t)
      && next.t - x.t <= 4.0
      && (next.dy > 0) !== (x.dy > 0)
      && Math.abs(x.dy) >= 50
      && Math.abs(next.dy) >= 50
      && next.corr >= 0.92
      && (Math.min(Math.abs(x.dy), Math.abs(next.dy)) / Math.max(Math.abs(x.dy), Math.abs(next.dy)) >= 0.72)
      && !nearAnyTime(next.t, scrollTimes, 0.8, 2.8);

    if (snapBack) {
      largeReported.push(x.t, next.t);
      findings.push({
        kind: 'large_shift',
        start_s: Number(x.t.toFixed(2)),
        end_s: Number(next.t.toFixed(2)),
        timestamp: `${fmtTimestamp(x.t)}-${fmtTimestamp(next.t)}`,
        transitions: 2,
        reversals: 1,
        amplitude_px: Math.round((Math.abs(x.dy) + Math.abs(next.dy)) / 2),
        max_shift_px: Math.max(Math.abs(x.dy), Math.abs(next.dy)),
        scroll_caused: false,
        what: `Unprovoked snap-back jump (${x.dy > 0 ? '+' : ''}${x.dy}px then ${next.dy > 0 ? '+' : ''}${next.dy}px) at ${fmtTimestamp(x.t)}-${fmtTimestamp(next.t)} with no scroll action`,
        sample_times: [Math.max(0, x.t - 0.5), x.t, (x.t + next.t) / 2, next.t, next.t + 0.5, next.t + 1.0],
      });
    } else if (x.dy >= 60) {
      largeReported.push(x.t);
      findings.push({
        kind: 'large_shift',
        start_s: Number(x.t.toFixed(2)),
        end_s: Number(x.t.toFixed(2)),
        timestamp: fmtTimestamp(x.t),
        transitions: 1,
        reversals: 0,
        amplitude_px: Math.abs(x.dy),
        max_shift_px: Math.abs(x.dy),
        scroll_caused: false,
        what: `Unprovoked large downward shift (+${x.dy}px, r=${x.corr}) at ${fmtTimestamp(x.t)} with no scroll or click action`,
        sample_times: [Math.max(0, x.t - 1.0), Math.max(0, x.t - 0.5), x.t, x.t + 0.5, x.t + 1.0, x.t + 1.5],
      });
    }
  }

  return findings;
}

function pickOscillationSampleTimes(osc) {
  // Pick 6 timestamps showing alternating states across the oscillation (before + 5 beats).
  const out = [Math.max(0, osc.start - 0.5)];
  const items = osc.items;
  if (items.length <= 5) {
    for (const it of items) out.push(it.t);
  } else {
    // First 3 consecutive transitions (clear up-down-up beat) + mid + end.
    out.push(items[0].t, items[1].t, items[2].t);
    out.push(items[Math.floor(items.length / 2)].t);
    out.push(items[items.length - 1].t);
  }
  while (out.length < 6) out.push(osc.end + 0.5 * out.length);
  return out.slice(0, 6).map((t) => Number(t.toFixed(2)));
}

/**
 * Streams grayscale main-content frames from `videoPath` via ffmpeg at `fps` (4-5 fps)
 * and detects vertical jump oscillations and unprovoked large shifts.
 */
export async function detectJumps({
  videoPath,
  timeline = null,
  videoStartedAt = null,
  fps = DEFAULT_FPS,
  crop = DEFAULT_CROP,
  timeoutMs = 90_000,
}) {
  const started = Date.now();
  const meta = await probeVideo(videoPath, Math.min(15_000, timeoutMs));
  const outW = 210;
  // Keep 1:1 vertical pixel scale up to 540px so dy maps directly to pixels.
  const cropPxH = Math.max(120, Math.round(meta.height * crop.hFrac));
  const outH = Math.min(540, cropPxH);
  const scaleYToVideo = cropPxH / outH;
  const frameBytes = outW * outH;
  const vf = `fps=${fps},crop=iw*${crop.wFrac}:ih*${crop.hFrac}:iw*${crop.xFrac}:ih*${crop.yFrac},scale=${outW}:${outH}:flags=area`;

  const transitions = [];
  let framesDecoded = 0;
  let uniqueFrames = 0;
  let prevProfile = null;
  let prevFrame = null;
  let prevT = 0;

  await new Promise((resolve, reject) => {
    const ff = spawn(
      'ffmpeg',
      ['-v', 'error', '-i', videoPath, '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    let settled = false;
    let carry = Buffer.alloc(0);
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      killProcessGroup(ff.pid, 'SIGKILL');
      done(new Error(`jump detection ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, Math.max(5_000, timeoutMs));
    timer.unref?.();

    const processFrame = (buf, idx) => {
      const t = idx / fps;
      if (!prevFrame) {
        prevProfile = computeRowProfile(buf, outW, outH);
        prevFrame = Buffer.from(buf);
        prevT = t;
        uniqueFrames++;
        return;
      }
      // Skip duplicate frames introduced when upsampling 2fps source to 4-5fps.
      let diff = 0;
      const stride = 17;
      for (let i = 0; i < frameBytes; i += stride) {
        diff += Math.abs(buf[i] - prevFrame[i]);
      }
      if (diff / (frameBytes / stride) < 0.3) return;
      uniqueFrames++;

      const prof = computeRowProfile(buf, outW, outH);
      const { dy, corr, zeroCorr } = estimateVerticalShift(prevProfile, prof, Math.round(140 / scaleYToVideo));
      const dyPx = Math.round(dy * scaleYToVideo);
      if (Math.abs(dyPx) >= 16 && corr >= 0.85 && (corr - zeroCorr) >= 0.12) {
        transitions.push({
          t: Number(t.toFixed(2)),
          dt: Number((t - prevT).toFixed(2)),
          dy: dyPx,
          corr: Number(corr.toFixed(3)),
          zeroCorr: Number(zeroCorr.toFixed(3)),
        });
      }
      prevProfile = prof;
      prevFrame = Buffer.from(buf);
      prevT = t;
    };

    ff.stdout.on('data', (chunk) => {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      while (carry.length >= frameBytes) {
        processFrame(carry.subarray(0, frameBytes), framesDecoded++);
        carry = carry.subarray(frameBytes);
      }
    });
    ff.stderr.on('data', (c) => {
      if (stderr.length < 2000) stderr += c.toString('utf8');
    });
    ff.on('error', (err) => done(err));
    ff.on('close', (code) => {
      if (code === 0) done(null);
      else done(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(0, 300)}`));
    });
  });

  const actionTimes = extractTimelineActionTimes(timeline, videoStartedAt);
  const findings = classifyTransitions(transitions, actionTimes);
  return {
    meta,
    fps,
    frames_decoded: framesDecoded,
    unique_frames: uniqueFrames,
    transitions_detected: transitions.length,
    findings,
    elapsed_ms: Date.now() - started,
  };
}

/** Extracts a single full-resolution PNG frame at `seconds` into `outPath`. */
export async function extractFramePng(videoPath, seconds, outPath, timeoutMs = 15_000) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const r = await runAsync(
    'ffmpeg',
    ['-y', '-v', 'error', '-ss', String(Math.max(0, seconds).toFixed(2)), '-i', videoPath, '-frames:v', '1', outPath],
    { timeoutMs },
  );
  if (!r.ok || !fs.existsSync(outPath)) {
    throw new Error(`ffmpeg frame extract failed at ${seconds}s: ${(r.stderr || r.error || '').trim().slice(0, 200)}`);
  }
  return outPath;
}

/**
 * Renders a 3x2 contact-sheet PNG for a flagged jump finding by extracting its 6 sample
 * frames and tiling them with ffmpeg (scaled to 720x450 per tile => 2160x900 contact sheet).
 */
export async function buildJumpContactSheet(videoPath, finding, outPath, { duration = Infinity, timeoutMs = 30_000 } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uiq-sheet-'));
  try {
    const times = (finding.sample_times || []).slice(0, 6).map((t) => Math.min(Math.max(0, t), Math.max(0, duration - 0.1)));
    while (times.length < 6) times.push(times.at(-1) ?? 0);
    const tileFiles = [];
    for (let i = 0; i < times.length; i++) {
      const tile = path.join(tmpDir, `tile-${i}.png`);
      await extractFramePng(videoPath, times[i], tile, Math.min(10_000, timeoutMs));
      tileFiles.push(tile);
    }
    const inputs = tileFiles.flatMap((f) => ['-i', f]);
    // Scale each tile to 720x450, draw a crisp white-on-black timestamp box in top-left if drawtext
    // is available; fall back to clean 3x2 xstack without drawtext if libfreetype isn't built in.
    const filter = [
      '[0:v]scale=720:450[v0]',
      '[1:v]scale=720:450[v1]',
      '[2:v]scale=720:450[v2]',
      '[3:v]scale=720:450[v3]',
      '[4:v]scale=720:450[v4]',
      '[5:v]scale=720:450[v5]',
      '[v0][v1][v2]hstack=inputs=3[top]',
      '[v3][v4][v5]hstack=inputs=3[bot]',
      '[top][bot]vstack=inputs=2[out]',
    ].join(';');
    const r = await runAsync(
      'ffmpeg',
      ['-y', '-v', 'error', ...inputs, '-filter_complex', filter, '-map', '[out]', '-frames:v', '1', outPath],
      { timeoutMs },
    );
    if (!r.ok || !fs.existsSync(outPath)) {
      throw new Error(`contact sheet build failed: ${(r.stderr || r.error || '').trim().slice(0, 200)}`);
    }
    return { path: outPath, sample_timestamps: times.map(fmtTimestamp) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Selects key frames for visual review:
 *  - Every flagged jump (its contact sheet)
 *  - Cards appearing (`TASK.GATE.OPENED` / `LAWH.DECISION.PUBLISHED`), sampled both at initial
 *    render (`+2s`) AND post-scroll/active state while open (catching sticky-form overlaps!)
 *  - Distinct workflow stage transitions (`WORKFLOW.STAGE.STARTED`, excluding `repo-hygiene`)
 *  - Fallback evenly-spaced frames when timeline/events are sparse
 */
export function selectKeyFrames({ duration, timeline = null, videoStartedAt = null, jumpFindings = [], maxFrames = 10 }) {
  const clamp = (t) => Number(Math.min(Math.max(1, t), Math.max(1, duration - 1)).toFixed(2));
  const candidates = [];

  const { videoStartMs, scrollTimes } = extractTimelineActionTimes(timeline, videoStartedAt);
  const appEvents = Array.isArray(timeline?.app_events) ? timeline.app_events : [];

  if (Number.isFinite(videoStartMs) && appEvents.length > 0) {
    // 1. Cards appearing & active/scrolled card states (highest priority after jumps)
    const gateOpens = [];
    const gateCloses = [];
    for (const e of appEvents) {
      const s = (Date.parse(e.at) - videoStartMs) / 1000;
      if (!Number.isFinite(s) || s < 0 || s > duration) continue;
      if (e.type === 'TASK.GATE.OPENED' || e.type === 'LAWH.DECISION.PUBLISHED') {
        if (!gateOpens.some((g) => Math.abs(g.t - s) < 4)) {
          gateOpens.push({ t: s, summary: String(e.summary || e.type) });
        }
      } else if (e.type === 'TASK.GATE.RESOLVED' || e.type === 'WORKFLOW.BOOKMARK.CONSUMED') {
        gateCloses.push(s);
      }
    }
    for (const g of gateOpens) {
      const resolved = gateCloses.find((c) => c > g.t + 1) ?? Math.min(duration - 1, g.t + 30);
      candidates.push({ t: clamp(g.t + 2.0), priority: 1, tag: 'card-open', reason: `Card opened: ${g.summary.slice(0, 80)}` });
      // Sample post-scroll / active state while card is open (critical for sticky-form overlap!).
      const scrollsDuring = scrollTimes.filter((sc) => sc.t > g.t && sc.t < resolved - 1);
      if (scrollsDuring.length > 0) {
        const lastScroll = scrollsDuring.at(-1).t;
        const activeT = Math.min(resolved - 2.0, lastScroll + 8.0);
        candidates.push({
          t: clamp(Math.max(lastScroll + 1.5, activeT)),
          priority: 1,
          tag: 'card-scrolled',
          reason: `Card active after scroll: ${g.summary.slice(0, 80)}`,
        });
      } else if (resolved - g.t >= 10) {
        candidates.push({
          t: clamp(g.t + (resolved - g.t) * 0.65),
          priority: 2,
          tag: 'card-active',
          reason: `Card active mid-interaction: ${g.summary.slice(0, 80)}`,
        });
      }
    }

    // 2. Stage changes (excluding fast repo-hygiene stages)
    const seenStages = new Set();
    for (const e of appEvents) {
      if (e.type !== 'WORKFLOW.STAGE.STARTED') continue;
      const summary = String(e.summary || '');
      if (/stage_id=(hygiene-check|propose|approve|apply|report)\b/.test(summary)) continue;
      const s = (Date.parse(e.at) - videoStartMs) / 1000;
      if (!Number.isFinite(s) || s < 10 || s > duration - 1) continue;
      const stageMatch = /stage_id=([^\s]+)/.exec(summary);
      const stage = stageMatch ? stageMatch[1] : 'stage';
      if (seenStages.has(stage)) continue;
      seenStages.add(stage);
      candidates.push({ t: clamp(s + 2.0), priority: 2, tag: `stage-${stage}`, reason: `Stage started: ${stage}` });
    }
  }

  // Fallback evenly-spaced frames if timeline gave fewer than 4 frames (e.g. crashed/legacy run).
  if (candidates.length < 4 && duration > 10) {
    for (const frac of [0.15, 0.35, 0.55, 0.75, 0.90]) {
      candidates.push({ t: clamp(duration * frac), priority: 3, tag: 'sample', reason: `Periodic sample (${Math.round(frac * 100)}%)` });
    }
  }

  // Sort by priority then time, deduplicate within 6s, keep up to `maxFrames`.
  candidates.sort((a, b) => a.priority - b.priority || a.t - b.t);
  const chosen = [];
  for (const c of candidates) {
    if (chosen.some((x) => Math.abs(x.t - c.t) < 6.0)) continue;
    // Skip frames that land right inside a flagged jump (already covered by jump contact sheet).
    if (jumpFindings.some((j) => c.t >= j.start_s - 1 && c.t <= j.end_s + 1)) continue;
    chosen.push(c);
    if (chosen.length >= maxFrames) break;
  }
  chosen.sort((a, b) => a.t - b.t);
  return chosen;
}

function buildVisualReviewPrompt(items) {
  const listing = items
    .map((it, idx) => `Image ${idx + 1}: timestamp=${it.timestamp} | type=${it.kind} | context=${it.context} | frame=${it.path}`)
    .join('\n');
  return [
    'You are performing an automated UI quality review of Tamma Desktop benchmark screenshots.',
    'Each attached image is either a single full-window screenshot or a 3x2 contact sheet of consecutive frames from a flagged vertical jump.',
    '',
    'Attached images (in exact attachment order):',
    listing,
    '',
    'Inspect every attached image carefully for these UI defects:',
    '1. overlap: a sticky/floating form, banner, header, or modal visibly covers or cuts through another element\'s badges (e.g. "Pending", "Always escalates"), decision heading, buttons, or readable text.',
    '2. clipped_text: text or buttons clipped/unreadable inside a non-scrolling element, header, or control.',
    '3. jump: on a jump contact sheet, the conversation content visibly shifts up and down between consecutive tiles without a scrollbar/user scroll.',
    '4. flicker: visual flashing, missing/reappearing panels, or unstable rendering across tiles.',
    '5. broken_layout: broken grid/columns, overlapping panes, blank/unrendered content panel, or unreadable layout.',
    '',
    'IMPORTANT — Do NOT flag normal expected UI behavior as defects:',
    '- A card partially scrolled past the top/bottom edge of a scrollable conversation feed is NORMAL scrolling, NOT clipped_text or overlap.',
    '- Long lines or URLs truncated with "..." or scrolled horizontally inside the right-hand diff/code pane are NORMAL.',
    '- The small "Jump to latest" pill sitting cleanly at the bottom-right edge of the conversation scroll area (when NOT covering card headings or inputs) is NORMAL.',
    '- A card waiting on input ("Waiting for your reply before starting.") is NORMAL.',
    '',
    'Rules for your JSON response:',
    '- Return ONLY defects you actually observe in the attached images. If an image looks clean, emit NO finding for it.',
    '- For each finding, copy the exact `timestamp` and exact `frame` path from the image list above, describe `what` concisely and specifically, set `severity` ("defect" for real visible UI bugs like overlap/jump/broken layout, "minor" for small polish issues), and set `confirmed: true` only when clearly visible.',
    '- Return JSON matching the output schema.',
  ].join('\n');
}

/**
 * Classifies whether a failed/timed-out `codex exec` invocation means Codex (Astra) is
 * unavailable (usage limit, missing binary, auth error, network outage, or hang/timeout).
 * Returns a short reason code when unavailable, or `null` otherwise.
 */
export function classifyCodexUnavailable(runResult, combinedOutput = '') {
  if (runResult?.timedOut) return 'timeout';
  if (runResult?.ok) return null;
  const errText = `${runResult?.error || ''}\n${combinedOutput || ''}`;
  if (/ENOENT|not found|No such file or directory/i.test(errText) || runResult?.status === 127) {
    return 'binary_missing';
  }
  if (/usage limit|rate limit|too many requests|\b429\b|insufficient_quota|quota exceeded|purchase more credits|try again at|billing|overloaded|service unavailable|\b503\b|\b502\b/i.test(errText)) {
    return 'usage_limit';
  }
  if (/unauthorized|\b401\b|\b403\b|not logged in|login required|authentication|invalid api key|token expired/i.test(errText)) {
    return 'auth';
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network error|connection refused|connection reset|socket hang up/i.test(errText)) {
    return 'network';
  }
  return null;
}

/**
 * Calls Astra (`codex exec -m gpt-6.3-astra`) with the extracted frames + jump contact sheets.
 * Never throws and never hangs: when Codex is unavailable (usage limit, missing binary, auth,
 * network error, or timeout), records `status: 'unavailable'` so the caller keeps the jump
 * detector's verdict.
 */
export async function reviewFramesWithAstra({
  items,
  outDir,
  model = DEFAULT_MODEL,
  codexBin = 'codex',
  timeoutMs = 180_000,
}) {
  if (!items.length) {
    return { status: 'skipped', model, summary: 'No frames to review', findings: [], seconds: 0 };
  }
  fs.mkdirSync(outDir, { recursive: true });
  const schemaFile = path.join(outDir, 'visual-review-schema.json');
  const outFile = path.join(outDir, 'visual-review-out.json');
  const promptFile = path.join(outDir, 'visual-review-prompt.txt');
  fs.writeFileSync(schemaFile, JSON.stringify(VISUAL_REVIEW_SCHEMA, null, 2));
  const prompt = buildVisualReviewPrompt(items);
  fs.writeFileSync(promptFile, prompt);

  const imageArgs = items.flatMap((it) => ['-i', it.path]);
  const args = [
    'exec',
    '-m', model,
    '-c', 'approval_policy="never"',
    '-c', 'model_reasoning_effort="low"',
    '--sandbox', 'read-only',
    '--ephemeral',
    '--skip-git-repo-check',
    '-C', outDir,
    '--output-schema', schemaFile,
    '-o', outFile,
    ...imageArgs,
    '-',
  ];

  const env = cleanEnv(os.tmpdir(), {});
  delete env.TAMMA_HOME;
  const started = Date.now();
  const r = await runAsync(codexBin, args, {
    cwd: outDir,
    env,
    exactEnv: true,
    input: prompt,
    timeoutMs: Math.max(500, timeoutMs),
    killGraceMs: 2000,
  });
  const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  fs.writeFileSync(path.join(outDir, 'astra-review.stdout.txt'), r.stdout || '');
  if (r.stderr) fs.writeFileSync(path.join(outDir, 'astra-review.stderr.txt'), r.stderr);

  const combined = `${r.stderr || ''}\n${r.stdout || ''}`.trim();
  if (r.timedOut || !r.ok || !fs.existsSync(outFile)) {
    const unavailableReason = classifyCodexUnavailable(r, combined);
    const reason = unavailableReason || 'exec_failed';
    const tail = (combined || r.error || '').trim().slice(-300);
    return {
      status: 'unavailable',
      reason,
      model,
      summary: reason === 'timeout'
        ? `Astra vision review unavailable (timed out after ${seconds}s)`
        : unavailableReason
          ? `Astra vision review unavailable (${reason}): ${tail}`
          : `Astra vision review unavailable (exit ${r.status ?? r.signal}): ${tail}`,
      findings: [],
      seconds,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
    return {
      status: 'reviewed',
      model,
      summary: String(parsed.summary || ''),
      findings,
      seconds,
    };
  } catch (e) {
    return {
      status: 'unavailable',
      reason: 'invalid_output',
      model,
      summary: `Astra vision review unavailable (invalid JSON output): ${e.message}`,
      findings: [],
      seconds,
    };
  }
}

/**
 * Evaluates pass/fail from jump findings + visual review findings.
 * Fails on any confirmed jump or overlap (or confirmed broken_layout defect).
 */
export function evaluateUiQualityOutcome({ jumpFindings = [], visualReview = null }) {
  const normalized = [];

  for (const j of jumpFindings) {
    normalized.push({
      source: 'jump_detector',
      category: 'jump',
      kind: j.kind,
      timestamp: j.timestamp,
      start_s: j.start_s,
      end_s: j.end_s,
      amplitude_px: j.amplitude_px,
      transitions: j.transitions,
      reversals: j.reversals,
      confirmed: true,
      severity: 'defect',
      what: j.what,
      frame: j.contact_sheet || null,
    });
  }

  for (const v of visualReview?.findings || []) {
    if (!v.confirmed) continue;
    // Avoid double-counting a jump that the jump detector already emitted for the same contact sheet.
    if (v.category === 'jump' && normalized.some((n) => n.category === 'jump' && n.frame && n.frame === v.frame)) {
      const existing = normalized.find((n) => n.frame === v.frame);
      if (existing) existing.vision_confirmed = true;
      continue;
    }
    normalized.push({
      source: 'astra_vision',
      category: v.category,
      timestamp: v.timestamp,
      confirmed: true,
      severity: v.severity || 'defect',
      what: v.what,
      frame: v.frame,
    });
  }

  const failing = normalized.filter(
    (f) => f.confirmed && f.severity === 'defect' && (f.category === 'jump' || f.category === 'overlap' || f.category === 'broken_layout'),
  );
  const ok = failing.length === 0;
  const visionStatus = visualReview?.status || 'skipped';
  const visionLabel = visionStatus === 'reviewed'
    ? 'Astra reviewed'
    : visionStatus === 'unavailable'
      ? 'vision review: unavailable'
      : visionStatus;
  const detail = ok
    ? `0 confirmed UI defects (${visionLabel})`
    : `${failing.map((f) => `[${f.category} @ ${f.timestamp}] ${f.what}`).join(' | ')}${visionStatus === 'unavailable' ? ' (vision review: unavailable)' : ''}`.slice(0, 1200);

  return {
    ok,
    detail,
    vision_review: visionStatus,
    findings: normalized,
    failing_count: failing.length,
    passed: ok ? 1 : 0,
    total: 1,
  };
}

/**
 * End-to-end post-run `ui_quality` kit check, bounded to <= `timeoutMs` (default 5 min).
 */
export async function runUiQualityCheck({
  videoPath,
  timeline = null,
  videoStartedAt = null,
  outDir,
  fps = DEFAULT_FPS,
  model = DEFAULT_MODEL,
  skipVision = false,
  timeoutMs = UI_QUALITY_MAX_MS,
  log = () => {},
}) {
  const started = Date.now();
  const capMs = Math.min(UI_QUALITY_MAX_MS, Math.max(10_000, timeoutMs));
  const deadlineMs = started + capMs;
  const remaining = () => Math.max(0, deadlineMs - Date.now());

  if (!videoPath || !fs.existsSync(videoPath)) {
    return {
      id: 'ui_quality',
      ok: true,
      skipped: true,
      detail: 'skipped: no playable UI recording available',
      passed: 0,
      total: 0,
      findings: [],
      contact_sheets: [],
      keyframes_reviewed: [],
      seconds: 0,
    };
  }

  fs.mkdirSync(outDir, { recursive: true });
  log(`  post-run: ui_quality jump scan at ${fps} fps (cap ${Math.round(capMs / 1000)}s)`);

  // 1. Jump detection
  const jumpResult = await detectJumps({
    videoPath,
    timeline,
    videoStartedAt,
    fps,
    timeoutMs: Math.min(90_000, remaining()),
  });

  // 2. Contact sheets for each flagged jump (cap at 4 contact sheets to stay bounded)
  const contactSheets = [];
  for (let i = 0; i < jumpResult.findings.length; i++) {
    const f = jumpResult.findings[i];
    if (i < 4 && remaining() > 25_000) {
      const slug = f.timestamp.replace(/[^0-9a-zA-Z_-]+/g, '_');
      const sheetPath = path.join(outDir, `jump-${i + 1}-${slug}.png`);
      try {
        const sheet = await buildJumpContactSheet(videoPath, f, sheetPath, {
          duration: jumpResult.meta.duration,
          timeoutMs: Math.min(30_000, remaining()),
        });
        f.contact_sheet = sheet.path;
        f.sample_timestamps = sheet.sample_timestamps;
        contactSheets.push({ index: i + 1, kind: f.kind, timestamp: f.timestamp, path: sheet.path, sample_timestamps: sheet.sample_timestamps });
      } catch (e) {
        log(`  ! ui_quality: could not build contact sheet ${i + 1}: ${e.message}`);
      }
    }
  }

  // 3. Key-frame extraction + Astra vision review
  const reviewItems = [];
  for (const s of contactSheets) {
    reviewItems.push({
      kind: 'jump_contact_sheet',
      timestamp: s.timestamp,
      context: `3x2 contact sheet of flagged ${s.kind} at frames [${s.sample_timestamps.join(', ')}]`,
      path: s.path,
    });
  }
  const keyFrames = selectKeyFrames({
    duration: jumpResult.meta.duration,
    timeline,
    videoStartedAt,
    jumpFindings: jumpResult.findings,
    maxFrames: Math.max(4, 10 - reviewItems.length),
  });
  for (let i = 0; i < keyFrames.length; i++) {
    if (remaining() <= 20_000) break;
    const kf = keyFrames[i];
    const ts = fmtTimestamp(kf.t);
    const framePath = path.join(outDir, `frame-${String(i + 1).padStart(2, '0')}-${ts.replace(/[:.]/g, '')}-${kf.tag}.png`);
    try {
      await extractFramePng(videoPath, kf.t, framePath, Math.min(10_000, remaining()));
      reviewItems.push({
        kind: 'keyframe',
        timestamp: ts,
        context: kf.reason,
        path: framePath,
      });
    } catch (e) {
      log(`  ! ui_quality: could not extract frame at ${ts}: ${e.message}`);
    }
  }

  let visualReview = null;
  if (!skipVision && reviewItems.length > 0 && remaining() > 20_000) {
    log(`  post-run: ui_quality Astra vision review on ${reviewItems.length} image(s) (${Math.round(remaining() / 1000)}s left)`);
    try {
      visualReview = await reviewFramesWithAstra({
        items: reviewItems,
        outDir,
        model,
        timeoutMs: remaining(),
      });
    } catch (e) {
      visualReview = {
        status: 'unavailable',
        reason: 'exception',
        model,
        summary: `Astra vision review unavailable: ${e?.message || e}`,
        findings: [],
        seconds: 0,
      };
    }
  } else if (skipVision) {
    visualReview = { status: 'skipped', model, summary: 'Vision review skipped by option', findings: [], seconds: 0 };
  } else if (reviewItems.length === 0) {
    visualReview = { status: 'skipped', model, summary: 'No frames to review', findings: [], seconds: 0 };
  } else {
    visualReview = { status: 'unavailable', reason: 'timeout', model, summary: 'Insufficient scoring budget remaining for Astra vision review', findings: [], seconds: 0 };
  }

  const outcome = evaluateUiQualityOutcome({ jumpFindings: jumpResult.findings, visualReview });
  const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  log(`  post-run: ui_quality ${outcome.ok ? 'PASS' : 'FAIL'} in ${seconds}s — ${outcome.detail.slice(0, 180)}`);

  return {
    id: 'ui_quality',
    ok: outcome.ok,
    detail: outcome.detail,
    vision_review: outcome.vision_review,
    passed: outcome.passed,
    total: outcome.total,
    findings: outcome.findings,
    contact_sheets: contactSheets,
    keyframes_reviewed: reviewItems.map((it) => ({ timestamp: it.timestamp, kind: it.kind, context: it.context, frame: it.path })),
    jump_scan: {
      fps: jumpResult.fps,
      duration_s: Number(jumpResult.meta.duration.toFixed(2)),
      frames_decoded: jumpResult.frames_decoded,
      unique_frames: jumpResult.unique_frames,
      transitions_detected: jumpResult.transitions_detected,
      findings_count: jumpResult.findings.length,
      elapsed_ms: jumpResult.elapsed_ms,
    },
    visual_review: visualReview,
    seconds,
  };
}
