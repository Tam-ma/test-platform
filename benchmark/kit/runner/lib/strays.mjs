// Stop processes an attempt left behind (2026-12-05: test servers started by agents ran at full
// CPU for two days). A leftover is any process of this user, other than this one, whose working
// directory is inside one of the attempt's own folders (its work folder, its app home).
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { scrubBenchSecrets } from './util.mjs';

/** Pids whose working directory is inside one of dirs. */
export function straysIn(dirs) {
  const roots = dirs.filter(Boolean).map((d) => path.resolve(d) + path.sep);
  if (!roots.length) return [];
  let out = '';
  try {
    out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fpn'], { encoding: 'utf8', env: scrubBenchSecrets(process.env), timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    out = String(e.stdout ?? '');
  }
  const pids = [];
  let pid = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid && pid !== process.pid && roots.some((r) => (line.slice(1) + path.sep).startsWith(r))) pids.push(pid);
  }
  return [...new Set(pids)];
}

/** Stop them: ask first, then force. Returns the pids that were found. */
export async function stopStrays(dirs) {
  const found = straysIn(dirs);
  for (const p of found) try { process.kill(p, 'SIGTERM'); } catch {}
  if (found.length) await new Promise((r) => setTimeout(r, 3000));
  for (const p of straysIn(dirs)) try { process.kill(p, 'SIGKILL'); } catch {}
  return found;
}
