// Recording for UI runs: the Tamma window only.
//
// The tool server takes an image of the app's own window every `interval` seconds into its
// temporary folder; afterwards the frames are joined into <run>.mov with ffmpeg. Each frame is
// shown until the next one, so the video keeps real time.
//   - AX tool server (default), video.method "ax-window-frames": ScreenCaptureKit with a
//     desktop-independent filter for the Tamma window alone, so other windows never show, even
//     when they cover Tamma.
//   - XCUITest server, video.method "xcuitest-window-frames": XCUIElement.screenshot of the
//     window's area of the screen; Xcode's own capture is turned off in the run's .xctestrun.
// Nothing records the whole screen, and the kit has no screencapture.
import fs from 'node:fs';
import path from 'node:path';
import { runAsync } from '../post-run.mjs';
import { run } from '../util.mjs';

export const VIDEO_METHOD = 'xcuitest-window-frames';

/** Seconds of video in a file, and whether ffprobe reads it as a video. */
export function videoSeconds(file) {
  const p = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file], { timeoutMs: 60000 });
  if (!p.ok) return { playable: null, detail: `ffprobe not usable: ${(p.out || p.error || '').trim().slice(0, 200)}` };
  try {
    const j = JSON.parse(p.stdout);
    const v = (j.streams || []).find((s) => s.codec_type === 'video');
    const seconds = Number(j.format?.duration ?? 0);
    return { playable: Boolean(v) && seconds > 0, seconds: Number(seconds.toFixed(1)), size: v ? [v.width, v.height] : null };
  } catch (e) {
    return { playable: false, detail: String(e) };
  }
}

export class WindowRecorder {
  constructor({ outFile, rawDir, interval = 0.5, width = 1440, method = VIDEO_METHOD }) {
    this.method = method;
    this.outFile = outFile;
    this.rawDir = rawDir;
    this.interval = interval;
    this.width = width;
    this.serverDir = null;
    this.started_at = null;
    this.ended_at = null;
    this.problems = [];
    this.stats = null;
  }

  /** Ask the tool server to start taking window frames. */
  async start(toolClient) {
    fs.mkdirSync(this.rawDir, { recursive: true });
    const r = await toolClient.call('window_frames', { on: true, interval: this.interval, width: this.width });
    if (!r.ok) throw new Error(`the tool server could not start window frames: ${r.error}`);
    this.serverDir = r.result.dir;
    this.started_at = new Date().toISOString();
  }

  /** Stop the frames (if the server still answers), collect them and write the video. */
  async stop(toolClient, { timeoutMs = 180000 } = {}) {
    this.ended_at = new Date().toISOString();
    if (toolClient) {
      const r = await toolClient.call('window_frames', { on: false }, { timeoutMs: Math.min(30000, Math.max(5000, timeoutMs)) });
      if (r.ok) this.stats = { frames: r.result.frames, errors: r.result.errors };
      else this.problems.push(`stopping window frames failed: ${r.error}`);
    }
    return this.record(await this.assemble({ timeoutMs }));
  }

  /** Move the frames out of the runner's sandbox, then join them. */
  async assemble({ timeoutMs = 180000 } = {}) {
    if (!this.serverDir || !fs.existsSync(this.serverDir)) {
      this.problems.push(`no window frames were found${this.serverDir ? ` at ${this.serverDir}` : ''}`);
      return null;
    }
    const framesDir = path.join(this.rawDir, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    // The server's temporary folder is on another volume: copy, then remove the original.
    for (const f of fs.readdirSync(this.serverDir)) {
      if (!f.endsWith('.jpg')) continue;
      fs.copyFileSync(path.join(this.serverDir, f), path.join(framesDir, f));
      fs.unlinkSync(path.join(this.serverDir, f));
    }
    // Frames may still be arriving if the tool server died mid-run: never fail the run on cleanup.
    try { fs.rmSync(this.serverDir, { recursive: true, force: true }); } catch { /* leave it */ }
    const frames = fs.readdirSync(framesDir).filter((f) => f.endsWith('.jpg')).sort();
    if (frames.length === 0) {
      this.problems.push('no window frames were taken');
      return null;
    }
    const times = frames.map((f) => Number(/_(\d+)\.jpg$/.exec(f)?.[1] ?? 0));
    const lines = [];
    frames.forEach((f, i) => {
      lines.push(`file '${path.join(framesDir, f)}'`);
      const d = i + 1 < frames.length ? Math.max(0.05, (times[i + 1] - times[i]) / 1000) : this.interval;
      lines.push(`duration ${d.toFixed(3)}`);
    });
    lines.push(`file '${path.join(framesDir, frames.at(-1))}'`);
    const list = path.join(this.rawDir, 'frames.txt');
    fs.writeFileSync(list, lines.join('\n') + '\n');
    // A window can change size; every frame is fitted into one fixed, even-sized canvas.
    const w = Math.round(this.width / 2) * 2;
    const h = Math.round((w * 10) / 16 / 2) * 2;
    const vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`;
    const t = await runAsync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', vf, '-fps_mode', 'vfr', '-c:v', 'h264_videotoolbox', '-b:v', '4M', '-tag:v', 'avc1', this.outFile], { timeoutMs: Math.max(15000, timeoutMs) });
    if (!t.ok) {
      this.problems.push(`ffmpeg could not join the frames: ${t.out.trim().slice(0, 300)}`);
      return null;
    }
    this.frameCount = frames.length;
    return this.outFile;
  }

  record(file) {
    const check = file ? videoSeconds(file) : null;
    if (check?.playable === false) this.problems.push(`the video does not read as a video (${check.detail ?? 'no video stream or zero length'})`);
    // The raw frames are 5-10x the video's size; drop them once the video plays. Unplayable keeps them.
    let framesKept = true;
    if (check?.playable) {
      try { fs.rmSync(path.join(this.rawDir, 'frames'), { recursive: true, force: true }); framesKept = false; } catch { /* keep */ }
    }
    return {
      path: file,
      method: this.method,
      what: this.method === VIDEO_METHOD ? 'the Tamma window only; Xcode screen capture off; no full-screen capture' : 'the Tamma window only (ScreenCaptureKit, that window alone); no full-screen capture',
      started_at: this.started_at,
      ended_at: this.ended_at,
      frames: this.frameCount ?? 0,
      frame_interval_s: this.interval,
      frames_dir: framesKept ? path.join(this.rawDir, 'frames') : null,
      frames_removed_after_video: !framesKept,
      server_stats: this.stats,
      playable: check?.playable ?? false,
      seconds: check?.seconds ?? null,
      size: check?.size ?? null,
      problems: this.problems,
    };
  }
}
