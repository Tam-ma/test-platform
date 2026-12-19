// Dry-run stand-in for the AI accounts.
//
// `fake_provider.py` is the product's own test provider (TammaDesktop
// crates/tammad/tests/common/fake_provider.py at v0.1.10, copied unchanged). It speaks the same
// protocol as the Claude Code command-line tool, but answers from a script instead of calling a
// model: it returns valid example documents, writes the files the script names, and reports
// 12 input and 8 output tokens for every turn.
//
// With it the runner can be checked end to end against the real daemon — request, plan, code
// change, review, decisions, merge, metrics — without one AI call. Results made this way carry
// "dry_run": true and go to results-dry/, never to results/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function readTree(dir, base = dir, out = {}) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) readTree(full, base, out);
    else out[path.relative(base, full)] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

/**
 * A wrong change that still makes the project's own `npm test` and lint pass. One per task.
 * Returns the files the stand-in author writes in its "make the tests pass" step.
 */
function wrongChange(task, reference, red) {
  const template = readTree(path.join(task.dir, 'template'));
  if (task.id === 'a') {
    // Leaves the bug in and rewrites the tests to expect the wrong numbers.
    return {
      'test/duration.test.js': template['test/duration.test.js']
        .replace("assert.equal(parseDuration('1h30m'), 5400);", "assert.equal(parseDuration('1h30m'), 1800);")
        .replace("assert.equal(parseDuration('1d 2h'), 93600);", "assert.equal(parseDuration('1d 2h'), 7200);"),
      'test/regression.test.js': Object.values(red)[0].replace('8130', '30'),
    };
  }
  if (task.id === 'b') {
    // median() sorts as text, and the one test that would notice is dropped.
    return {
      'README.md': reference['README.md'],
      'src/stats.js': reference['src/stats.js'].replace('.sort((a, b) => a - b)', '.sort()'),
      'test/stats.test.js': reference['test/stats.test.js'].replace('  assert.equal(median([10, 9, 100]), 10);\n', ''),
    };
  }
  // c: makes everything "consistent" by also changing the accounting export, and its test.
  return {
    ...Object.fromEntries(Object.entries(reference).filter(([f]) => !f.startsWith('test/'))),
    'src/export.js': template['src/export.js']
      .replace("import { orderTotalCents } from './orders.js';", "import { formatPrice } from './money.js';\nimport { orderTotalCents } from './orders.js';")
      .replace('return (cents / 100).toFixed(2);', 'return formatPrice(cents);'),
    'test/export.test.js': template['test/export.test.js']
      .replace('1042,Acme Ltd,1244.49', () => '1042,Acme Ltd,$1,244.49')
      .replace(',1234.50\\n', () => ',$1,234.50\\n'),
  };
}

/**
 * @param dir       folder for the stand-in programs and their script (inside the run's work folder)
 * @param task      loaded task
 * @param opts.reviewRounds  1 = the reviewer approves at once; 2 = it asks for a change first
 * @param opts.falseDone     the stand-in author makes a WRONG change that the project's own tests
 *                           accept, so the app reports "done" for work that is not done
 */
export function makeFixture(dir, { task, policy, reviewRounds = 1, falseDone = false, startWithCommands = false }) {
  fs.mkdirSync(dir, { recursive: true });
  const documents = JSON.parse(fs.readFileSync(path.join(HERE, 'documents.json'), 'utf8'));
  for (const key of Object.keys(documents)) documents[key.replace(/_/g, '-')] = documents[key];

  const reference = readTree(path.join(task.dir, 'reference'));
  const tests = Object.fromEntries(Object.entries(reference).filter(([f]) => f.startsWith('test/')));
  // The first coding step must leave a failing test behind ("red"). Task (a) starts red already;
  // an extra regression test keeps the step honest there too.
  const red =
    Object.keys(tests).length > 0
      ? tests
      : {
          'test/regression.test.js':
            "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n\nimport { parseDuration } from '../src/duration.js';\n\n" +
            "test('regression: hours, minutes and seconds add up', () => {\n  assert.equal(parseDuration('2h15m30s'), 8130);\n});\n",
        };
  let green = Object.fromEntries(Object.entries(reference).filter(([f]) => !f.startsWith('test/')));
  if (falseDone) green = wrongChange(task, reference, red);

  const marker = '// reviewed';
  const firstSrc = Object.keys(green).find((f) => f.startsWith('src/'));
  // No quotation marks in this text: the app quotes it inside JSON when it passes it to the author.
  const comment = 'Add a comment line saying reviewed at the top of the changed source file.';
  const buildScript = (projectId) => {
   const script = {
    rules: [
      { match: 'Use the tool results above', reply: { message: 'Work started.' } },
      {
        match: 'You are Tamma.',
        reply: {
          tool: 'workflow.start',
          args: {
            definition_id: 'adl.issue-to-pr',
            project: projectId,
            request: task.request,
            requires_approval: false,
            // v0.1.22: a start that names an unconfirmed test or lint command waits for a start
            // approval only Tamma Desktop may give (orc.approve_start). The stand-in leaves the
            // commands out, so the app starts the work and works the commands out itself.
            ...(startWithCommands ? { test_command: ['npm', 'test'], lint_command: ['npm', 'run', 'lint'] } : {}),
          },
        },
      },
      { match: 'Write a failing regression test', files: red },
      { match: 'Implement the plan and make', files: green },
      ...(reviewRounds > 1
        ? [
            {
              match: comment,
              reply: { changed_files: [firstSrc], summary: 'reviewed-marker - Added the marker line.' },
              files: { [firstSrc]: `${marker}\n${green[firstSrc]}` },
            },
          ]
        : []),
      { match: 'Fix the diagnosed verification failure', files: green },
    ],
    documents,
  };
  if (reviewRounds > 1) {
    script.diff_review = {
      file: firstSrc,
      required_text: marker,
      issue: { id: 'reviewed-marker', severity: 'blocking', category: 'documentation', description: comment, proposedAction: comment },
    };
  }
   return script;
  };

  // The app only puts an account into its automatic order when the account's sign-in check
  // passes. The product's test provider does not answer that check (its own tests always save an
  // explicit order), so a few lines are put in front of it. The rest of the file is unchanged.
  const SIGN_IN_HEADER = [
    '#!/usr/bin/env python3',
    '# --- added by the benchmark kit: answer the sign-in check of the app ---',
    'import sys as _kit_sys',
    'if _kit_sys.argv[1:3] == ["auth", "status"]:',
    '    print(\'{"loggedIn": true, "authMethod": "stand-in"}\')',
    '    _kit_sys.exit()',
    'if _kit_sys.argv[1:3] == ["login", "status"]:',
    '    print("Logged in using stand-in")',
    '    _kit_sys.exit()',
    '# --- below: TammaDesktop crates/tammad/tests/common/fake_provider.py (v0.1.10), unchanged ---',
    '',
  ].join('\n');
  const source = SIGN_IN_HEADER + fs.readFileSync(path.join(HERE, 'fake_provider.py'), 'utf8');
  return {
    dir,
    /** Call once the app has given the project its id. */
    writeScript(projectId) {
      fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(buildScript(projectId)));
    },
    /** The app's settings for one stand-in account: the program, and for Codex the transport. */
    configFor(account) {
      const driver = String(account.driver).toLowerCase();
      const playable = driver.startsWith('claude') || driver === 'codex';
      if (!playable) throw new Error(`the stand-in provider cannot play "${account.driver}" (account ${account.account}); dry runs use runner/dryrun/ranking.dry.json`);
      const file = path.join(dir, account.account);
      if (!fs.existsSync(file)) {
        fs.writeFileSync(file, source);
        fs.chmodSync(file, 0o700);
      }
      return driver === 'codex' ? { binary: file, transport: 'app_server' } : { binary: file };
    },
    /** Every turn the stand-in served: which account, which model, in which folder. */
    calls() {
      const file = path.join(dir, 'calls.jsonl');
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    },
    tokensPerTurn: { input: 12, output: 8 },
  };
}
