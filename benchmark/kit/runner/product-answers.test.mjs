// The person's product answers: given only when asked, never named or shown otherwise.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  answersVersion, buildSemanticJudgmentPrompt, judgeAndAnswerQuestion, NON_AMBIGUITY_DEFAULT_ANSWER, productAnswers, resolveAnswerFromJudgment, startPrivateAnswerServer,
} from './lib/ambiguity.mjs';
import { runPerson as runCliPerson } from './lib/cli/person.mjs';
import { policyInWords, runPerson } from './lib/ui/person.mjs';
import { testsVersion } from './lib/project.mjs';
import { KIT_DIR, readJson } from './lib/util.mjs';

const COLOUR = 'Any colour can be used, the dark ones as well.';
const SIZE = 'The largest size is ten, and ten itself is allowed.';
const TASK = {
  id: 't', request: 'Add a palette.', answers_version: 't/2',
  ambiguity: { question: 'One palette or several?' }, clarification_answer: 'One palette for the whole team, please.',
  product_answers: [{ id: 'colours', about: 'Which colours can be used?', answer: COLOUR }, { id: 'size', about: 'What is the largest size?', answer: SIZE }],
};
const PLAIN = { id: 'p', request: 'Add a palette.' };

test('an answer is given only for the topic asked about; a message about several gets each', () => {
  const said = (d) => resolveAnswerFromJudgment(TASK, d).answer;
  assert.equal(said({ about_ambiguity: false }), NON_AMBIGUITY_DEFAULT_ANSWER);
  assert.equal(said({ about_ambiguity: false, topics: ['colours'] }), COLOUR);
  assert.equal(said({ about_ambiguity: true, topics: ['size'] }), `${TASK.clarification_answer}\n\n${SIZE}`);
  assert.equal(said({ about_ambiguity: false, topics: ['unknown'] }), NON_AMBIGUITY_DEFAULT_ANSWER);
  assert.equal(said({ about_ambiguity: false, topics: 'colours' }), NON_AMBIGUITY_DEFAULT_ANSWER);
});

test("the person is told the topics, never the answers; a task without them has the same instructions as before", () => {
  const policy = readJson(path.join(KIT_DIR, 'config', 'policy.json'));
  const places = { project: '/p', worktrees: '/w' };
  for (const words of [policyInWords(policy, TASK, places), buildSemanticJudgmentPrompt(TASK, 'Dark mode?'), buildSemanticJudgmentPrompt(TASK, 'Done?', { withAction: true })]) {
    assert.match(words, /colours: Which colours can be used\?/);
    assert.match(words, /never raise one/);
    for (const a of [COLOUR, SIZE, TASK.clarification_answer]) assert.ok(!words.includes(a));
  }
  assert.doesNotMatch(policyInWords(policy, PLAIN, places) + buildSemanticJudgmentPrompt(PLAIN, 'x'), /topics/);
});

test('the answer server: gives the answer, records the topic without it, and drops an unknown topic', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'answers-')), 'judgments.jsonl');
  const server = await startPrivateAnswerServer({ task: TASK, judgmentsFile: file });
  const ask = async (body) => {
    const r = await fetch(server.url, { method: 'POST', headers: { authorization: `Bearer ${server.token}` }, body: JSON.stringify({ question: 'Dark ones too?', about_ambiguity: false, reason: 'r', ...body }) });
    return { status: r.status, ...(await r.json()) };
  };
  try {
    assert.deepEqual(await ask({ topics: ['colours'] }), { status: 200, answer: COLOUR, redact: true, answers: [COLOUR] });
    assert.deepEqual(await ask({}), { status: 200, answer: NON_AMBIGUITY_DEFAULT_ANSWER, redact: false, answers: [] });
    assert.equal((await ask({ topics: ['sound', 'size'] })).answer, SIZE);
    assert.equal((await ask({ topics: ['none'] })).answer, NON_AMBIGUITY_DEFAULT_ANSWER);
    assert.equal((await ask({ topics: 'colours' })).status, 400);
  } finally { await server.close(); }
  const kept = fs.readFileSync(file, 'utf8');
  assert.ok(!kept.includes(COLOUR));
  assert.deepEqual(kept.trim().split('\n').map((l) => JSON.parse(l).topics), [['colours'], undefined, ['size'], undefined]);
});

test('a task with topics but no open point is judged too', async () => {
  const { ambiguity, clarification_answer, ...task } = TASK;
  const j = await judgeAndAnswerQuestion(task, 'Dark ones too?', { judgeFn: async () => ({ about_ambiguity: false, topics: ['colours'], reason: 'r' }) });
  assert.equal(j.answer, COLOUR);
});

test('answers need a version, and each its own id', () => {
  assert.deepEqual([answersVersion(TASK), answersVersion(PLAIN)], ['t/2', null]);
  assert.throws(() => productAnswers({ ...TASK, answers_version: '' }), /answers_version/);
  assert.throws(() => productAnswers({ ...TASK, product_answers: [TASK.product_answers[0], TASK.product_answers[0]] }), /own id/);
});

test("the runner's own log of the person and the result hold no answer", async () => {
  for (const run of [runPerson, runCliPerson]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'answers-'));
    const cli = path.join(dir, 'fake-person.mjs');
    const said = JSON.stringify({ type: 'result', subtype: 'success', result: `I said: ${COLOUR} And: ${TASK.clarification_answer}` });
    fs.writeFileSync(cli, `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on('end', () => console.log(${JSON.stringify(said)}));\n`, { mode: 0o755 });
    const answerServer = await startPrivateAnswerServer({ task: TASK, judgmentsFile: path.join(dir, 'j.jsonl') });
    try {
      const person = await run({ personCfg: { cli, model: 'm', max_resumes: 0 }, mcpCfg: { finish_file: path.join(dir, 'finish.json') }, answerServer, prompt: 'p', workDir: dir, deadlineMs: Date.now() + 20000 });
      const kept = fs.readFileSync(person.stream_log, 'utf8') + JSON.stringify(person);
      assert.match(kept, /I said: \[REDACTED/);
      for (const a of [COLOUR, TASK.clarification_answer]) assert.ok(!kept.includes(a));
    } finally { await answerServer.close(); }
  }
});

test('the version of the hidden tests changes with any of their files, and only with those', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tests-version-'));
  const dir = path.join(root, 'task');
  const shared = path.join(root, '_shared', 'harness');
  assert.equal(testsVersion({ dir }), null);
  fs.mkdirSync(path.join(dir, 'acceptance', 'more'), { recursive: true });
  const write = (f, s) => fs.writeFileSync(path.join(dir, f), s);
  write('acceptance/more/a.mjs', '1'); write('task.json', '{}');
  const first = testsVersion({ dir });
  assert.match(first, /^[0-9a-f]{12}$/);
  write('task.json', '{"x":1}');
  assert.equal(testsVersion({ dir }), first);
  write('acceptance/more/a.mjs', '2');
  const second = testsVersion({ dir });
  assert.notEqual(second, first);
  fs.mkdirSync(path.join(shared, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'node_modules', 'x', 'i.js'), '1');
  assert.equal(testsVersion({ dir }), second);
  fs.writeFileSync(path.join(shared, 'index.mjs'), '1');
  assert.notEqual(testsVersion({ dir }), second);
});
