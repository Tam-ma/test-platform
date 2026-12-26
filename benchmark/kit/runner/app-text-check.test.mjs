import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { appTextLine, checkAppTexts, taskWordsIn } from './lib/app-text-check.mjs';

const list = { words: ['\\bkettles?\\b', 'teapot'], allow: ['kettle bells'] };

function app(t, { binary, prompts = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-text-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tammad = path.join(dir, 'tammad');
  fs.writeFileSync(tammad, Buffer.concat([Buffer.from([0, 1, 0xff, 0xfe]), Buffer.from(binary), Buffer.from([0, 0x80])]));
  for (const [name, text] of Object.entries(prompts)) {
    const f = path.join(dir, 'flows', 'store', 'prompts', name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return { tammad, promptDir: path.join(dir, 'flows'), detailFile: path.join(dir, 'work', 'detail.json') };
}

test('a word inside joined texts is found, in any case; an allowed one is not', () => {
  assert.deepEqual(taskWordsIn('ERROR.CODEteapots are hot. A Kettle.', list).map((f) => f.word).sort(), ['Kettle', 'teapot']);
  assert.deepEqual(taskWordsIn('lift kettle bells', list), []);
});

test('the binary and the downloaded prompts are both read; the words stay out of the answer', (t) => {
  const a = app(t, { binary: 'for example (a teapot that leaks)', prompts: { 'tester/check.md': 'Fill the kettle.', 'tester/plan.md': 'Nothing here.' } });
  const r = checkAppTexts({ ...a, task: { app_text_words: list } });
  assert.equal(r.ok, false);
  assert.equal(r.places, 2);
  assert.equal(r.prompts_read, 2);
  assert.doesNotMatch(JSON.stringify(r) + appTextLine(r), /teapot|kettle/i);
  const places = JSON.parse(fs.readFileSync(a.detailFile, 'utf8'));
  assert.deepEqual(places.map((p) => p.word), ['teapot', 'kettle']);
  assert.match(places[1].in, /tester\/check\.md$/);
});

test('neutral texts pass, and a task without a word list is reported as not checked', (t) => {
  const a = app(t, { binary: 'for example (a list that is sorted twice)' });
  assert.equal(checkAppTexts({ ...a, task: { app_text_words: list } }).ok, true);
  assert.equal(fs.existsSync(a.detailFile), false);
  const none = checkAppTexts({ ...a, task: {} });
  assert.equal(none.ok, null);
  assert.match(appTextLine(none), /NOT CHECKED/);
});
