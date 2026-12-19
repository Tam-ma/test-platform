// The person agent for the CLI driver: the same Claude model, sign-in, answer policy and limits
// as the UI driver's person (runner/lib/ui/person.mjs, config/ui-driver.json), but its only way
// into Tamma is the `tamma` command-line tool (runner/lib/cli/person-mcp.mjs). It is never given
// the task's acceptance tests, reference solution or what "done" means to the judges.
//
// runPerson / runOnce mirror runner/lib/ui/person.mjs (copied, not shared, so the UI driver's
// files stay untouched); only the MCP server, its name and the persona differ.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { expandHome, scrubBenchSecrets } from '../app.mjs';
import { mask, sleep } from '../util.mjs';
import { createSecretRedactor } from '../ambiguity.mjs';
import { policyInWords } from '../ui/person.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const SERVER_NAME = 'tamma-cli';

export const PERSONA = [
  'You are a person sitting at a Mac, using Tamma for real work from the terminal, through its command-line tool `tamma`. Tamma Desktop, the window app, is not available to you today.',
  'You can only use Tamma through the tools you are given: the `tamma` tool runs one `tamma` command for you.',
  'You cannot read files, run other programs or reach the app\'s internals. The one exception is the "terminal" tool, for the single git command the app may ask you to run yourself.',
  'Behave like a careful, busy developer: read what the tool shows you, answer what it asks, and keep the work moving. Do not do the coding work yourself; the app\'s agents do it.',
].join(' ');

export function buildCliPersonPrompt({ task, policy, projectDir, home, timeoutMinutes, projectAdded = false }) {
  const places = { project: projectDir, worktrees: path.join(home, 'worktrees') };
  return [
    '# Your job today',
    '',
    "Use Tamma's command-line tool to get this request done by the project's Orchestrator. You give it the request; the app's agents do the work.",
    '',
    'The request, to send word for word:',
    '',
    '"""',
    task.request,
    '"""',
    '',
    `The project is the folder ${projectDir} (a git repository on this Mac).`,
    '',
    "Tamma's background service is already running for this session, on its own data folder. Every command you give the `tamma` tool goes to it: the tool adds `--home <that folder>` and `--json` for you, so leave those out. Accounts, models and the automation level are already set up: do not change them.",
    '',
    '# Steps',
    '',
    '1. Find your way around: `tamma --help`, then `--help` on any command you need (for example ["run", "--help"]). `tamma status` shows what is going on.',
    projectAdded
      ? `2. The project ${projectDir} is already added to Tamma.`
      : `2. Add the project if it is not in Tamma yet: ["project", "add", "${projectDir}"].`,
    "3. Send the request above, exactly as written, as one message, to the project's Orchestrator: the same as starting a new thread with the Orchestrator in Tamma Desktop. Find the command for that in the help. If the tool has no way to send a message to the project's Orchestrator, report that with report_gap, then start the work the closest way the tool offers, with the request word for word.",
    "4. Then follow the work: its status, threads, what waits for you (the inbox, and `tamma unattended approvals list`), and logs. Answer everything the app asks you by the rules below. Between checks, use wait (30–120 s) instead of looking constantly; wait ends early when something is waiting for you.",
    '5. When the Orchestrator says the work is done (or it failed, or it gave up), call finish with the outcome and a one-paragraph summary of what you saw.',
    '',
    '# How you answer the app',
    '',
    policyInWords(policy, task, places),
    '',
    'These rules were written for the Desktop window. Where they say card, press, click or choose, use the `tamma` command that gives the same answer (for example `tamma unattended approvals answer`, `tamma unattended approve-start`, `tamma inbox approve`, `tamma inbox respond`, `tamma threads send`). Check its --help first.',
    '',
    '# When the command-line tool cannot do something',
    '',
    '- Whenever you need to do something a person can do in Tamma Desktop and the `tamma` tool cannot do it, call report_gap: the exact command you tried (or the help you read), what it said, and what is missing. Examples: no command for it, a command that says to use Tamma Desktop, a refusal or error, or output you cannot act on.',
    '- Then carry on the closest way the tool allows. Report each gap once, when you first hit it.',
    '- If a gap stops the work (nothing the tool offers moves it forward), report it and call finish with outcome "gave_up". Never try to get around a gap by other means.',
    '',
    '# How to use the tools',
    '',
    '- `tamma` takes the command\'s words as a list, for example ["status"], ["inbox"], ["unattended", "approvals", "list"], ["threads", "send", "<thread id>", "<text>"]. A text with spaces is one item of the list. Nothing goes through a shell.',
    '- Some commands are refused in this session (for example the interactive terminal UI, `tamma desktop`, stopping the work, or changing the setup); the refusal says why.',
    `- You have about ${timeoutMinutes} minutes in all. Every tool answer says how many are left.`,
    '- Do not stop until you have called finish.',
  ].join('\n');
}

function tomlString(v) {
  return JSON.stringify(String(v));
}

function codexMcpArgs({ cfgFile }) {
  const serverPath = path.join(HERE, 'person-mcp.mjs');
  const toolApprovals = ['tamma', 'wait', 'terminal', 'answer_question', 'report_gap', 'finish'].flatMap((name) => [
    '-c',
    `mcp_servers.${SERVER_NAME}.tools.${name}.approval_mode="approve"`,
  ]);
  return [
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--sandbox', 'read-only',
    '-c', 'approval_policy="never"',
    '-c', `mcp_servers.${SERVER_NAME}.command=${tomlString(process.execPath)}`,
    '-c', `mcp_servers.${SERVER_NAME}.args=[${tomlString(serverPath)}]`,
    '-c', `mcp_servers.${SERVER_NAME}.env={CLI_PERSON_CONFIG=${tomlString(cfgFile)}}`,
    '-c', `mcp_servers.${SERVER_NAME}.env_vars=["BENCH_ANSWER_SERVER_URL","BENCH_ANSWER_SERVER_TOKEN"]`,
    '-c', `mcp_servers.${SERVER_NAME}.enabled=true`,
    '-c', `mcp_servers.${SERVER_NAME}.required=true`,
    ...toolApprovals,
  ];
}

/**
 * Run the person agent until it calls finish, the deadline passes, or it stops on its own
 * (then it is resumed, at most `max_resumes` times). Same as ui/person.mjs runPerson.
 * Supports `cli: 'codex'` (e.g. via BENCH_PERSON_CLI=codex) when Claude accounts are out of quota.
 */
export async function runPerson({ personCfg, mcpCfg, answerServer = null, prompt, workDir, deadlineMs, stopCheck = () => null, log = () => {} }) {
  // Never persist answer server URL, token, or hidden clarification_answer to disk.
  const { answer_server_url: _u, answer_server_token: _t, clarification_answer: _c, ...safeMcpCfg } = mcpCfg || {};
  const cfgFile = path.join(workDir, 'person-mcp.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(safeMcpCfg, null, 2));
  const mcpFile = path.join(workDir, 'person-mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [path.join(HERE, 'person-mcp.mjs')], env: { CLI_PERSON_CONFIG: cfgFile } } } }, null, 2));
  const streamFile = path.join(workDir, 'person.stream.jsonl');
  const sessionId = crypto.randomUUID();
  const cli = personCfg.cli || 'claude';
  const isCodex = path.basename(cli) === 'codex';

  const env = {};
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'PATH']) if (process.env[k] !== undefined) env[k] = process.env[k];
  for (const [k, v] of Object.entries(personCfg.env || {})) env[k] = expandHome(v);
  const cleanPersonEnv = scrubBenchSecrets(env);
  if (answerServer?.url && answerServer?.token) {
    cleanPersonEnv.BENCH_ANSWER_SERVER_URL = answerServer.url;
    cleanPersonEnv.BENCH_ANSWER_SERVER_TOKEN = answerServer.token;
  }

  const personCwd = path.join(workDir, 'person-cwd');
  if (isCodex) fs.mkdirSync(personCwd, { recursive: true });

  const hiddenRedactor = createSecretRedactor(answerServer?.hiddenAnswer ? [answerServer.hiddenAnswer] : []);
  const sessions = [];
  const finishFile = mcpCfg.finish_file;
  let codexThreadId = null;
  for (let attempt = 0; attempt <= (personCfg.max_resumes ?? 2); attempt++) {
    if (fs.existsSync(finishFile) || Date.now() > deadlineMs || stopCheck()) break;
    const args = isCodex
      ? attempt === 0 || !codexThreadId
        ? ['exec', '--json', '-m', personCfg.model, '-C', personCwd, ...codexMcpArgs({ cfgFile }), ...(personCfg.extra_args || []), '-']
        : ['exec', 'resume', codexThreadId, '--json', '-m', personCfg.model, ...codexMcpArgs({ cfgFile }), ...(personCfg.extra_args || []), '-']
      : [
          '-p',
          '--model', personCfg.model,
          '--output-format', 'stream-json',
          '--verbose',
          '--mcp-config', mcpFile,
          '--strict-mcp-config',
          '--tools', '',
          '--allowedTools', `mcp__${SERVER_NAME}`,
          '--permission-mode', 'dontAsk',
          '--settings', JSON.stringify({ disableAllHooks: true }),
          ...(attempt === 0 ? ['--session-id', sessionId, '--append-system-prompt', PERSONA] : ['--resume', sessionId]),
          ...(personCfg.extra_args || []),
        ];
    const input =
      attempt === 0
        ? isCodex
          ? `${PERSONA}\n\nIMPORTANT: Do NOT use shell or file tools. Use ONLY the \`${SERVER_NAME}\` MCP tools (\`tamma\`, \`wait\`, \`terminal\`, \`answer_question\`, \`report_gap\`, \`finish\`).\n\n${prompt}`
          : prompt
        : 'Your session stopped before you called finish. Look at Tamma again (`tamma status`, what waits for you) and carry on from where things are. Call finish when the Orchestrator says the work is done, or it failed, or you cannot go on.';
    log(`  person agent ${attempt === 0 ? 'started' : `resumed (${attempt})`}: ${cli} / ${personCfg.model}`);
    const s = await runOnce({ cli, isCodex, args, env: cleanPersonEnv, cwd: isCodex ? personCwd : undefined, input, streamFile, hiddenRedactor, killAtMs: deadlineMs + (personCfg.grace_after_deadline_s ?? 180) * 1000, finishFile, stopCheck });
    if (s.threadId) codexThreadId = s.threadId;
    sessions.push(s);
    if (s.quota || s.result?.subtype === 'error_max_budget_usd' || /usage limit|rate limit|out of (extra )?usage/i.test(s.result?.result ?? '')) break;
  }
  const finish = fs.existsSync(finishFile) ? JSON.parse(fs.readFileSync(finishFile, 'utf8')) : null;
  const sum = (f) => sessions.reduce((a, s) => a + (Number(s.result?.[f]) || 0), 0);
  const usage = (k) => sessions.reduce((a, s) => a + (Number(s.result?.usage?.[k]) || 0), 0);
  return {
    model: personCfg.model,
    account: personCfg.account ?? null,
    account_folder: mask(String(isCodex ? env.CODEX_HOME ?? '~/.codex' : env.CLAUDE_CONFIG_DIR ?? '(tool default)')),
    session_id: codexThreadId ?? sessionId,
    stopped_by_runner: sessions.map((s) => s.stoppedBy).find(Boolean) ?? null,
    quota_refused: sessions.map((s) => s.quota).find(Boolean) ?? null,
    sessions: sessions.map((s) => ({ exit: s.exit, signal: s.signal, killed: s.killed, stopped_by: s.stoppedBy ?? null, subtype: s.result?.subtype ?? null, is_error: s.result?.is_error ?? null, num_turns: s.result?.num_turns ?? null, cost_usd: s.result?.total_cost_usd ?? null, last_text: hiddenRedactor.redactString(mask(String(s.result?.result ?? s.stderr ?? ''))).slice(0, 600) })),
    finish,
    turns: sum('num_turns'),
    cost_usd: sessions.some((s) => typeof s.result?.total_cost_usd === 'number') ? Number(sum('total_cost_usd').toFixed(4)) : null,
    input_tokens: usage('input_tokens'),
    output_tokens: usage('output_tokens'),
    cache_read_tokens: usage('cache_read_input_tokens'),
    cache_write_tokens: usage('cache_creation_input_tokens'),
    stream_log: streamFile,
    _about: "The person agent's own AI usage. Kept apart from the run's numbers (it stands in for a human).",
  };
}

async function runOnce({ cli, isCodex = false, args, env, cwd, input, streamFile, hiddenRedactor = null, killAtMs, finishFile, stopCheck }) {
  const out = fs.createWriteStream(streamFile, { flags: 'a' });
  const child = spawn(cli, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(input);
  let buf = '';
  let result = null;
  let quota = null;
  let threadId = null;
  let lastText = '';
  let stderr = '';
  const redact = (s) => (hiddenRedactor ? hiddenRedactor.redactString(s) : s);
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      out.write(redact(line) + '\n');
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (isCodex) {
        if (msg?.type === 'thread.started' && msg.thread_id) threadId = msg.thread_id;
        if (msg?.type === 'item.completed' && msg.item?.type === 'agent_message' && typeof msg.item.text === 'string') {
          lastText = msg.item.text;
        }
        if (msg?.type === 'turn.completed') {
          const u = msg.usage || {};
          result = {
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: lastText,
            usage: {
              input_tokens: Number(u.input_tokens) || 0,
              output_tokens: Number(u.output_tokens) || 0,
              cache_read_input_tokens: Number(u.cached_input_tokens) || 0,
              cache_creation_input_tokens: 0,
            },
          };
        }
        if (msg?.type === 'turn.failed' || msg?.type === 'error') {
          const errText = msg.error?.message || msg.message || JSON.stringify(msg);
          result = { subtype: 'error', is_error: true, result: errText };
          if (/usage limit|rate limit|quota/i.test(errText)) {
            quota = { type: 'codex', resets_at: null, reason: errText };
          }
        }
      } else {
        if (msg?.type === 'result') result = msg;
        if (msg?.type === 'rate_limit_event' && msg.rate_limit_info?.status === 'rejected') {
          quota = { type: msg.rate_limit_info.rateLimitType ?? null, resets_at: msg.rate_limit_info.resetsAt ? new Date(msg.rate_limit_info.resetsAt * 1000).toISOString() : null, reason: msg.rate_limit_info.overageDisabledReason ?? null };
        }
      }
    }
  });
  child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
  let exited = null;
  child.on('exit', (code, signal) => (exited = { code, signal }));
  let killed = false;
  let stoppedBy = null;
  let finishSeenAt = null;
  while (!exited) {
    await sleep(1000);
    if (!killed && Date.now() > killAtMs) {
      killed = true;
      stoppedBy = 'deadline';
      child.kill('SIGTERM');
    }
    const why = killed ? null : stopCheck();
    if (why) {
      killed = true;
      stoppedBy = why;
      child.kill('SIGTERM');
    }
    if (fs.existsSync(finishFile)) {
      finishSeenAt ??= Date.now();
      if (Date.now() - finishSeenAt > 60000 && !killed) {
        killed = true;
        child.kill('SIGTERM');
      }
    }
  }
  if (buf) out.write(redact(buf));
  out.end();
  return { exit: exited.code, signal: exited.signal, killed, stoppedBy, result, quota, threadId, stderr: stderr.slice(-2000) };
}
