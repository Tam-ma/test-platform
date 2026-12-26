// Do the app's own instruction texts talk about the task? An example that happens to be about the
// task's subject may help the app with this task and no other. Before any AI usage, this looks through
// the daemon's binary (where its built-in instructions are) and the role prompts it downloaded.
// The words come from the task's own task.json, which is not in the public kit:
//   "app_text_words": { "words": ["<regular expression>", …], "allow": ["<regular expression>", …] }
// `allow`: a place whose surroundings match one of these is about something else.
import fs from 'node:fs';
import path from 'node:path';

const AROUND = 60;

/** Every place in `text` that one of the words matches and no `allow` pattern explains. */
export function taskWordsIn(text, { words = [], allow = [] }) {
  const allowed = allow.map((a) => new RegExp(a, 'i'));
  const found = [];
  for (const word of words) {
    for (const m of text.matchAll(new RegExp(word, 'gi'))) {
      const around = text.slice(Math.max(0, m.index - AROUND), m.index + m[0].length + AROUND).replace(/[^\x20-\x7e]+/g, ' ');
      if (!allowed.some((a) => a.test(around))) found.push({ word: m[0], around });
    }
  }
  return found;
}

const promptFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.md')) : []);

/**
 * `ok`: true, false, or null when the task lists no words (nothing was looked for).
 * `promptDir`: a data folder's `flows`, or null where the runner downloads no prompts beforehand.
 * The places go to `detailFile` only: they show what the task is about, and results are shared.
 */
export function checkAppTexts({ tammad, promptDir = null, task, detailFile }) {
  const list = task.app_text_words;
  if (!list?.words?.length) return { ok: null, places: 0, prompts_read: 0, problems: [] };
  const prompts = promptDir ? promptFiles(promptDir) : [];
  const places = [
    ...taskWordsIn(fs.readFileSync(tammad, 'latin1'), list).map((f) => ({ in: 'tammad', ...f })),
    ...prompts.flatMap((p) => taskWordsIn(fs.readFileSync(path.join(promptDir, p), 'utf8'), list).map((f) => ({ in: p, ...f }))),
  ];
  if (places.length) {
    fs.mkdirSync(path.dirname(detailFile), { recursive: true });
    fs.writeFileSync(detailFile, `${JSON.stringify(places, null, 2)}\n`);
  }
  return {
    ok: !places.length,
    places: places.length,
    prompts_read: prompts.length,
    problems: places.length ? [`the app's instruction texts use the task's own words in ${places.length} places (listed in ${detailFile})`] : [],
  };
}

export const appTextLine = (r) => (r.ok === null ? 'NOT CHECKED: the task lists no app_text_words' : r.ok ? `ok (${r.prompts_read} prompts and the daemon)` : `FAILED: ${r.problems.join('; ')}`);
