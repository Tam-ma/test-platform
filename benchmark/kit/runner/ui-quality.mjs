#!/usr/bin/env node
// Standalone CLI to run the `ui_quality` check on any existing UI run folder or .mov file.
// Examples:
//   node kit/runner/ui-quality.mjs --dir local-root/results-ui-s1-u41g
//   node kit/runner/ui-quality.mjs --video path/to/run.mov --out /tmp/uiq --no-vision
import fs from 'node:fs';
import path from 'node:path';
import { runUiQualityCheck } from './lib/ui-quality.mjs';

const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(name);

const dir = arg('--dir');
let videoPath = arg('--video');
let timelinePath = arg('--timeline');
let resultPath = arg('--result');
let outDir = arg('--out');
const skipVision = flag('--no-vision');
const fps = Number(arg('--fps', '4'));
const updateResult = flag('--write-result');

if (dir) {
  const files = fs.readdirSync(dir);
  if (!videoPath) {
    const mov = files.find((f) => f.endsWith('.mov'));
    if (mov) videoPath = path.join(dir, mov);
  }
  if (!timelinePath) {
    const tl = files.find((f) => f.endsWith('.timeline.json'));
    if (tl) timelinePath = path.join(dir, tl);
  }
  if (!resultPath) {
    const res = files.find((f) => /^s\d+__.*\.json$/.test(f) && !f.endsWith('.timeline.json'));
    if (res) resultPath = path.join(dir, res);
  }
  if (!outDir) {
    const base = path.basename(videoPath || dir, '.mov');
    outDir = path.join(dir, `${base}.ui-quality`);
  }
}

if (!videoPath) {
  console.error('Usage: node ui-quality.mjs --dir <results-dir> | --video <file.mov> [--timeline <file>] [--out <dir>] [--no-vision] [--write-result]');
  process.exit(2);
}
outDir = outDir || path.join(path.dirname(videoPath), `${path.basename(videoPath, '.mov')}.ui-quality`);

const timeline = timelinePath && fs.existsSync(timelinePath) ? JSON.parse(fs.readFileSync(timelinePath, 'utf8')) : null;
const resultJson = resultPath && fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null;
const videoStartedAt = resultJson?.video?.started_at ?? null;

const report = await runUiQualityCheck({
  videoPath,
  timeline,
  videoStartedAt,
  outDir,
  fps,
  skipVision,
  log: (line) => console.error(line),
});

fs.writeFileSync(path.join(outDir, 'ui-quality.json'), JSON.stringify(report, null, 2));

if (updateResult && resultJson && resultPath) {
  resultJson.ui_quality = report;
  if (!resultJson.kit_checks) resultJson.kit_checks = { pass: true, acceptance: null, checks: [] };
  resultJson.kit_checks.checks = (resultJson.kit_checks.checks || []).filter((c) => c.id !== 'ui_quality');
  resultJson.kit_checks.checks.push({
    id: 'ui_quality',
    ok: report.ok,
    detail: report.detail,
    vision_review: report.vision_review ?? report.visual_review?.status ?? 'skipped',
    passed: report.passed,
    total: report.total,
    findings: report.findings,
    contact_sheets: report.contact_sheets,
  });
  resultJson.kit_checks.pass = resultJson.kit_checks.checks.every((c) => c.ok);
  fs.writeFileSync(resultPath, JSON.stringify(resultJson, null, 2));
}

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
