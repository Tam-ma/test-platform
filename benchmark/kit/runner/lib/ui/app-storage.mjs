// The bench copy of the app keeps what its window saved (the unsent message, layout, open project)
// in ~/Library/WebKit/<bundle id>, outside TAMMA_HOME, so it is shared by every run. A message left
// unsent in one run was sent as part of the next run's request. This puts that storage aside before
// a run, so each run starts with an empty window state. Only the bench copy's own bundle id is ever
// touched, never the person's installed app.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, sleep } from '../util.mjs';

export const BENCH_BUNDLE_ID = 'dev.tamma.desktop.bench';

/** The folders where macOS keeps the bench copy's window storage. */
export function appStorageDirs({ bundleId = BENCH_BUNDLE_ID, library = path.join(os.homedir(), 'Library') } = {}) {
  if (bundleId !== BENCH_BUNDLE_ID) throw new Error(`refusing to clear the storage of ${bundleId}: only ${BENCH_BUNDLE_ID} is the kit's own`);
  return ['WebKit', 'Caches', 'HTTPStorages'].map((d) => path.join(library, d, bundleId)).concat(path.join(library, 'Saved Application State', `${bundleId}.savedState`));
}

const benchRunning = () => (run('/usr/bin/pgrep', ['-f', '/TammaDesktopBench\\.app/Contents/MacOS/tamma-desktop']).stdout ?? '').trim() !== '';

/**
 * Move the bench app's window storage to `keepIn` (part of the run's private work folder), so the
 * app starts with none. Throws when the app is still running, or when storage is there afterwards.
 */
export async function clearAppStorage({ keepIn, library, isRunning = benchRunning, settleMs = 1500, quitWaitMs = 15000 } = {}) {
  const end = Date.now() + quitWaitMs;
  while (isRunning()) {
    if (Date.now() > end) throw new Error('the bench app is still running; its saved window state cannot be cleared');
    await sleep(250);
  }
  const dirs = appStorageDirs({ library });
  const cleared = new Set();
  // WebKit's helpers may still write for a moment after the app quits: look again before trusting it.
  for (let pass = 0; pass < 3; pass++) {
    const there = dirs.filter((d) => fs.existsSync(d));
    if (!there.length) break;
    for (const d of there) {
      const kind = path.basename(path.dirname(d)).replace(/\s+/g, '-');
      fs.mkdirSync(keepIn, { recursive: true, mode: 0o700 });
      fs.cpSync(d, path.join(keepIn, `${kind}-${pass}`), { recursive: true });
      fs.rmSync(d, { recursive: true, force: true });
      cleared.add(kind);
    }
    await sleep(settleMs);
  }
  const left = dirs.filter((d) => fs.existsSync(d));
  if (left.length) throw new Error(`the bench app's saved window state came back after it was cleared (${left.map((d) => path.basename(path.dirname(d))).join(', ')})`);
  return { cleared: [...cleared] };
}
