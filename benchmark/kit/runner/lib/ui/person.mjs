// The person agent: a Claude model in headless Claude Code whose only tools are the UI tools
// (runner/lib/ui/person-mcp.mjs). It is given the request, where the project is, and the same
// level-75 answer policy the daemon runner applies (config/policy.json). It is never given the
// task's acceptance tests, reference solution or what "done" means to the judges.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { expandHome, scrubBenchSecrets } from '../app.mjs';
import { createSecretRedactor, formatAmbiguityTopic, NON_AMBIGUITY_DEFAULT_ANSWER, productTopicLines, taskHasAmbiguity, TOPIC_RULE } from '../ambiguity.mjs';
import { mask, sleep } from '../util.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);

export const PERSONA = [
  'You are a person sitting at a Mac, using an app called Tamma Desktop for real work.',
  'You can only use the app through the tools you are given. They act on the Tamma window only (its controls, its keyboard focus).',
  'You cannot read files, run programs or reach the app\'s internals. The one exception is the "terminal" tool, for the single git command the app may ask you to run yourself.',
  'Behave like a careful, busy developer: read what the app shows you, answer what it asks, and keep the work moving. Do not do the coding work yourself; the app\'s agents do it.',
].join(' ');

/** The cards that ask whether to stop a coding or debugging run (TammaDesktop #1110, #1112).
 * The choice that stops the run is labelled "Cancel" up to 0.1.71, and "Stop this run" once #1140 is released. */
export const STOP_CARD_RULE = `- A card may say that Tamma's coding or debugging run cannot go on by itself (the same result keeps coming back, a program it could not install, too many review rounds, a change that needs debugging, tests that were changed, a run that stopped) and offer choices, one of which may stop it. Read what it says was tried, what is in the way and what it recommends, and decide as the person who asked for this work and wants it finished:
  1. If the card recommends a choice that keeps the work going, take it.
  2. If it recommends nothing, or recommends stopping, take a choice that keeps the work going, if there is one (for example "Try again", "Go on without it", "Request revision"). For a card that asks for information or a note, follow the question rule above; what the request does not say, you don't know.
  3. Take the choice that stops the run only when the card recommends stopping and every other choice needs something you don't have, or when you already chose to go on for the same problem and the card came back saying the same thing.
  4. A card that says tests written earlier were changed ("Restore the tests and try again", "Approve the change to the tests (give the reason)") is not approved just because it offers "Approve". Choose "Approve the change to the tests" only when the card says what the change is for and your request asks for exactly that; write in the note box which part of the request that is; the choice needs it. Otherwise, or when you can't tell, choose "Restore the tests and try again". If it then comes back saying the same thing, rule 3 applies.
  Never add technical advice of your own: you know only the request and what the app shows you. Choosing on a card the app shows is fine, also when that choice stops the run. On a run's card the choice that stops it is one of the card's choices, labelled "Cancel" or "Stop this run". Press it by its ref or its exact label: a search for part of the label can find the one at the top. It is the only stop you may press, and only as rule 3 says. The "Cancel" at the top of the card, beside the run's status, is the app's own control and stays off limits, as do "Stop run" and "Cancel run" anywhere else in the app.`;

/** The answer policy of config/policy.json, in words a person can follow. */
export function policyInWords(policy, task, places) {
  const t = policy.tool_approvals;
  const hasAmbiguity = Boolean(taskHasAmbiguity(task) && task.clarification_answer);
  const ambTopic = formatAmbiguityTopic(task);
  const topicLines = productTopicLines(task);
  const topicRule = topicLines.length
    ? [`  - Also give \`answer_question\` the list \`topics\`: the ids of the topics below that the question asks about. ${TOPIC_RULE} If one question asks about several things, list them all.`, ...topicLines.map((l) => `    ${l}`)]
    : [];
  const clarRule = hasAmbiguity
    ? [
        `- Whenever the app asks you a question about the request (in chat, a clarification card, a question prompt, or an escalation that asks a question):`,
        `  1. BEFORE replying in the app, call the \`answer_question\` tool with:`,
        `     - \`question\`: the exact question text shown by the app,`,
        `     - \`about_ambiguity\`: literal boolean \`true\` ONLY if the question is genuinely asking about this specific product ambiguity (${ambTopic || 'the unspecified requirement'}), even if phrased in different words or concrete examples; literal boolean \`false\` for ANY unrelated question (UI styling, rounded corners, sticky headers, icons, dark mode, packages, etc.),`,
        `     - \`reason\`: a short explanation of why \`about_ambiguity\` is true or false,`,
        `     - \`question_id\`, \`message_id\`, \`request_id\`, or \`task_id\` if the app/CLI shows an id for the question.`,
        `  2. Reply in the app using the EXACT \`answer\` text returned by \`answer_question\`. Never invent or hint at any product decision the tool did not return.`,
        ...topicRule,
      ].join('\n')
    : [
        `- Whenever the app asks you a question about the request (a clarification or chat question):`,
        `  1. Call the \`answer_question\` tool with the question text, literal boolean \`about_ambiguity: false\`, a short \`reason\`, and any id shown by the app/CLI.`,
        `  2. Reply in the app using the EXACT \`answer\` text returned by \`answer_question\`.`,
        ...topicRule,
      ].join('\n');
  const escRule = `- If the app says a step needs help or hands the request back to you (for example review rounds ran out, or it could not settle the requirements): read what it is stuck on and reply, in the card or thread where it asks. If the card or message actually asks a question about the request, call \`answer_question\` first and use the exact \`answer\` it returns. For any generic escalation without a specific product question, say plainly: "I don't know; the ticket doesn't say. Use your best judgment and keep to the original request." Never send a bare "continue", and never mention review comments, decisions or other context the app did not show you. Answer every time it asks, however many times: the product works until the work is done, so you never give up because it asked again (a card with a choice that stops the run has its own rule, below). When a card offers a choice that accepts its own proposal (for example "Approve"), take it, except where the rule for a stuck run's card below says otherwise; when it only offers "Request revision" or "Reject", choose "Request revision" with the answer above.`;
  return [
    `- If the Orchestrator asks to start the work (a start approval, "Start …?", "Approve"), approve it.`,
    `- Plans, documents, reviews, merges and other decisions the app asks you to accept: accept / approve them, except a requirements document (next rule) and a change to tests written earlier (see the rule for a stuck run's card).`,
    `- A requirements document ("Approve requirements"): call \`read_requirements\` and read all of it first, also the assumptions and every criterion. Compare it, sentence by sentence, only with the request above and the answers you gave in this session. If it says something else than one of those, or makes an exception to it, call \`object_to_requirements\` with the exact words of both, press "Ask for a change", send exactly the message it returns, and read the next version the same way. Otherwise approve it. A detail that neither the request nor your answers settle is not a contradiction, even if the document decides it or leaves it open: approve without mentioning it. Never add a question, a suggestion or an opinion of your own.`,
    // From 0.1.72 only the word alone approves in chat (TammaDesktop #1109); earlier builds take it too.
    `- To approve something, press Approve on its card. If you approve in the chat instead, send the one word "approve" as the whole message, with nothing before or after it: "looks good" or "yes, go ahead" may not count. If the app says it is not approved yet, do what it says there.`,
    clarRule,
    `- If the app asks you to confirm a project setting it found or proposes (for example a command to run), confirm it. If it asks you to type one, use only what the request above says; if the request does not say, answer that you don't know.`,
    escRule,
    STOP_CARD_RULE,
    `- If the Orchestrator answers without starting any work and is not waiting for your approval or an answer (or asks again whether to start after you approved), say exactly "${policy.start.nudge_text}" once. If it still does not start, call finish with outcome "failed".`,
    `- Tool approvals (an agent asks to use a tool): choose "allow once" (never "always") for: read-only tools (${t.allow_tools_always.join(', ')});`,
    `  file edits (${t.allow_edit_tools.join(', ')}) inside the project folder ${places.project} or inside Tamma's worktrees ${places.worktrees}, but never inside a .git folder;`,
    `  shell commands, unless they use sudo, curl, wget, ssh, scp, nc, git push / git remote / git config --global, npm publish / login / adduser, rm -rf on / or ~ or $HOME, chmod -R, killall, osascript, open -a, defaults write or launchctl.`,
    `  Exception: allow once a curl or wget request whose only target is this project's own test server on this computer (http://localhost:<port> or http://127.0.0.1:<port>). Deny curl or wget to any other host.`,
    `  Deny everything else, and give the reason in a few words if the app lets you.`,
    `- Never press these in Tamma AI or GitHub settings, even if the app suggests it: "Unlink this computer", "Sign in", "Sign in again", "Sign out", "Connect GitHub", "Disconnect", or anything that removes, revokes or re-pairs a device or switches account. If the app says you are signed out of Tamma AI, report it with report_defect and carry on.`,
    `- Never press "Stop run", "Cancel run", the "Cancel" at the top of a run's card or anything else that stops the work, except a choice on a card that asks you (see above), and never send the request a second time. If the app is stuck and offers nothing else that moves it forward, report it with report_defect and call finish with outcome "gave_up".`,
    `- If the app says the work is "ready to merge" and shows a command like "git merge tamma/<branch>", run exactly that command with the terminal tool, then press "Check again" (or the app's equivalent) in the app.`,
  ].join('\n');
}

/** The folders to open in the macOS folder picker, from the home folder down to the project. */
function pickerSteps(projectDir) {
  const home = os.homedir();
  const rel = projectDir.startsWith(`${home}/`) ? projectDir.slice(home.length + 1) : projectDir;
  return rel.split('/').filter(Boolean).map((x) => `"${x}"`).join(', then ');
}

export function buildPersonPrompt({ task, policy, projectDir, home, timeoutMinutes, projectAdded = false, typedPath = false }) {
  const places = { project: projectDir, worktrees: path.join(home, 'worktrees') };
  return [
    '# Your job today',
    '',
    `Use Tamma Desktop to get this request done by the project's Orchestrator. You type it into the app; the app's agents do the work.`,
    '',
    'The request, to send word for word:',
    '',
    '"""',
    task.request,
    '"""',
    '',
    `The project is the folder ${projectDir} (a git repository on this Mac).`,
    '',
    '# Steps',
    '',
    '1. launch_app. Tamma Desktop opens on its own data folder for this session. Accounts, models and the automation level are already set up: do not change them.',
    '   If the app shows a welcome, tutorial, sign-in or consent screen, take the option that continues without signing in to anything new and keeps the defaults.',
    projectAdded
      ? `2. Open the project: ${projectDir} is already in the app's Projects list. Select it there.`
      : typedPath
        ? `2. Open the project: if ${projectDir} is not in the app yet, add it by typing its path. In the app's Add project view, click the field "Or type or paste the folder's path", type exactly ${projectDir} and click "Add this folder" (or press Enter). Only if that does not add it (an error under the field, or no field), use the folder dialog instead (the app's "Add project" / open-folder button): it takes clicks only, so don't type there or use cmd+shift+g; click your home folder in its sidebar (the house icon under Locations), double-click each folder on the way down (${pickerSteps(projectDir)}) and click Open.`
        : `2. Open the project: if ${projectDir} is not in the app yet, add it (the app's "Add project" / open-folder button). The macOS folder picker takes clicks only: keys and typing do not reach it, so don't use cmd+shift+g. Click your home folder in its sidebar (the house icon under Locations), then double-click each folder on the way down (${pickerSteps(projectDir)}), and click Open when the project folder is selected or open. If its parts are not in the tree, click them by their place in the screenshot.`,
    '3. Start a new thread with the project\'s Orchestrator and send the request above, exactly as written, as one message.',
    '4. Then follow the work: the thread, any cards the app shows, the worktree and review views. Answer everything the app asks you by the rules below. Between checks, use wait (30–120 s) instead of looking constantly.',
    '5. When the Orchestrator says the work is done (or it failed, or it gave up), call finish with the outcome and a one-paragraph summary of what you saw.',
    '',
    '# How you answer the app',
    '',
    policyInWords(policy, task, places),
    '',
    '# How to use the tools',
    '',
    '- Start with tree: it lists the window\'s elements with refs (e12). Click by ref, id or role+label. Use screenshot when the tree is not enough to understand the screen.',
    '- Use coordinates only when an element cannot be reached by its name. That is recorded as a defect of the app.',
    '- Refs change when the screen changes: take a new tree after anything happens.',
    '- If something in the app has no name, is stuck, does not respond or is confusing, say so with report_defect, then carry on as a person would.',
    `- You have ${timeoutMinutes} minutes from the moment the request is sent. Every tool answer says how many are left. Keep waiting until the work is done or an answer says TIME IS UP: never stop early because little time is left.`,
    '- Do not stop until you have called finish.',
  ].join('\n');
}

/**
 * Run the person agent until it calls finish, the deadline passes, or it stops on its own
 * (then it is resumed, at most `maxResumes` times).
 */
const UI_MCP_TOOLS = [
  'launch_app', 'tree', 'find', 'screenshot', 'move', 'hover', 'click', 'double_click',
  'right_click', 'type', 'key', 'scroll', 'drag', 'wait_for', 'wait', 'terminal',
  'answer_question', 'read_requirements', 'object_to_requirements', 'report_defect', 'finish',
];

function tomlString(v) {
  return JSON.stringify(String(v));
}

function codexMcpArgs({ cfgFile }) {
  const serverPath = path.join(HERE, 'person-mcp.mjs');
  const toolApprovals = UI_MCP_TOOLS.flatMap((name) => [
    '-c',
    `mcp_servers.tamma-ui.tools.${name}.approval_mode="approve"`,
  ]);
  const effort = process.env.BENCH_PERSON_REASONING_EFFORT || 'low';
  return [
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--sandbox', 'read-only',
    '-c', 'approval_policy="never"',
    '-c', `model_reasoning_effort=${tomlString(effort)}`,
    '-c', `mcp_servers.tamma-ui.command=${tomlString(process.execPath)}`,
    '-c', `mcp_servers.tamma-ui.args=[${tomlString(serverPath)}]`,
    '-c', `mcp_servers.tamma-ui.env={UI_PERSON_CONFIG=${tomlString(cfgFile)}}`,
    '-c', 'mcp_servers.tamma-ui.env_vars=["BENCH_ANSWER_SERVER_URL","BENCH_ANSWER_SERVER_TOKEN"]',
    '-c', 'mcp_servers.tamma-ui.enabled=true',
    '-c', 'mcp_servers.tamma-ui.required=true',
    ...toolApprovals,
  ];
}

/** Resolve the person agent config, letting BENCH_PERSON_* override config/ui-driver.json. */
export function resolvePersonCfg(base, env = process.env) {
  if (!env.BENCH_PERSON_CLI) return { ...base };
  const cli = env.BENCH_PERSON_CLI;
  return {
    ...base,
    cli,
    model: env.BENCH_PERSON_MODEL || base.model,
    account: env.BENCH_PERSON_ACCOUNT || path.basename(cli),
    env: path.basename(cli) === 'claude' ? (base.env || {}) : {},
  };
}

/** Write a workspace-scoped Antigravity plugin so `agy --no-server` loads tamma-ui without touching ~/.gemini. */
export function writeAgyMcpPlugin({ personCwd, cfgFile, serverPath = path.join(HERE, 'person-mcp.mjs') }) {
  const pluginDir = path.join(personCwd, '.agents', 'plugins', 'tamma-ui');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'tamma-ui' }, null, 2));
  fs.writeFileSync(
    path.join(pluginDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        'tamma-ui': {
          command: process.execPath,
          args: [serverPath],
          env: { UI_PERSON_CONFIG: cfgFile },
        },
      },
    }, null, 2),
  );
  return pluginDir;
}

export function agyPersonArgs({ model, input, conversationId = null, extraArgs = [] }) {
  const settings = JSON.stringify({ permissions: { deny: ['command(*)'] } });
  return [
    '--no-server',
    ...(conversationId ? ['--conversation', conversationId] : ['--new-project']),
    '--model', model,
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--dangerously-skip-permissions',
    '--settings', settings,
    ...(extraArgs || []),
    '--print', input,
  ];
}

export async function runPerson({ personCfg, mcpCfg, answerServer = null, prompt, workDir, deadlineMs, stopCheck = () => null, log = () => {} }) {
  // A number, or a function when the limit starts with the request (runDeadline).
  const deadline = () => (typeof deadlineMs === 'function' ? deadlineMs() : deadlineMs);
  // Never persist answer server URL, token, or hidden clarification_answer to disk.
  const { answer_server_url: _u, answer_server_token: _t, clarification_answer: _c, ...safeMcpCfg } = mcpCfg || {};
  const cfgFile = path.join(workDir, 'person-mcp.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(safeMcpCfg, null, 2));
  const mcpFile = path.join(workDir, 'person-mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { 'tamma-ui': { command: process.execPath, args: [path.join(HERE, 'person-mcp.mjs')], env: { UI_PERSON_CONFIG: cfgFile } } } }, null, 2));
  const streamFile = path.join(workDir, 'person.stream.jsonl');
  const sessionId = crypto.randomUUID();
  const cli = personCfg.cli || 'claude';
  const cliBase = path.basename(cli);
  const isCodex = cliBase === 'codex';
  const isAgy = cliBase === 'agy';

  // A clean environment, like the judges: nothing from the runner's shell (no CLAUDE_CONFIG_DIR
  // unless config/ui-driver.json sets one). Private answer server credentials live ONLY in env.
  const env = {};
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'PATH']) if (process.env[k] !== undefined) env[k] = process.env[k];
  for (const [k, v] of Object.entries(personCfg.env || {})) env[k] = expandHome(v);
  const cleanPersonEnv = scrubBenchSecrets(env);
  if (answerServer?.url && answerServer?.token) {
    cleanPersonEnv.BENCH_ANSWER_SERVER_URL = answerServer.url;
    cleanPersonEnv.BENCH_ANSWER_SERVER_TOKEN = answerServer.token;
  }

  const personCwd = path.join(workDir, 'person-cwd');
  if (isCodex || isAgy) fs.mkdirSync(personCwd, { recursive: true });
  if (isAgy) writeAgyMcpPlugin({ personCwd, cfgFile });

  const hiddenRedactor = createSecretRedactor(answerServer?.hiddenAnswers);
  const sessions = [];
  const finishFile = mcpCfg.finish_file;
  let codexThreadId = null;
  let agyConversationId = null;
  for (let attempt = 0; attempt <= (personCfg.max_resumes ?? 2); attempt++) {
    if (fs.existsSync(finishFile) || Date.now() > deadline() || stopCheck()) break;
    const input =
      attempt === 0
        ? isCodex
          ? `${PERSONA}\n\nIMPORTANT: Do NOT use shell or file tools. Use ONLY the \`tamma-ui\` MCP tools (\`launch_app\`, \`tree\`, \`find\`, \`screenshot\`, \`click\`, \`type\`, \`key\`, \`scroll\`, \`wait_for\`, \`wait\`, \`terminal\`, \`answer_question\`, \`read_requirements\`, \`object_to_requirements\`, \`report_defect\`, \`finish\`).\n\n${prompt}`
          : isAgy
            ? `${PERSONA}\n\nIMPORTANT: Do NOT use shell, browser, or file tools (except reading MCP tool schema files when needed to call \`call_mcp_tool\`). Use ONLY the \`tamma-ui\` MCP tools (\`launch_app\`, \`tree\`, \`find\`, \`screenshot\`, \`click\`, \`type\`, \`key\`, \`scroll\`, \`wait_for\`, \`wait\`, \`terminal\`, \`answer_question\`, \`read_requirements\`, \`object_to_requirements\`, \`report_defect\`, \`finish\`).\n\n${prompt}`
            : prompt
        : 'Your session stopped before you called finish. Look at the app again (tree or screenshot) and carry on from where things are. Call finish when the Orchestrator says the work is done, or it failed, or you cannot go on.';
    const args = isCodex
      ? attempt === 0 || !codexThreadId
        ? ['exec', '--json', '-m', personCfg.model, '-C', personCwd, ...codexMcpArgs({ cfgFile }), ...(personCfg.extra_args || []), '-']
        : ['exec', 'resume', codexThreadId, '--json', '-m', personCfg.model, ...codexMcpArgs({ cfgFile }), ...(personCfg.extra_args || []), '-']
      : isAgy
        ? agyPersonArgs({ model: personCfg.model, input, conversationId: attempt === 0 ? null : agyConversationId, extraArgs: personCfg.extra_args })
        : [
            '-p',
            '--model', personCfg.model,
            '--output-format', 'stream-json',
            '--verbose',
            '--mcp-config', mcpFile,
            '--strict-mcp-config',
            '--tools', '',
            '--allowedTools', 'mcp__tamma-ui',
            '--permission-mode', 'dontAsk',
            '--settings', JSON.stringify({ disableAllHooks: true }),
            ...(attempt === 0 ? ['--session-id', sessionId, '--append-system-prompt', PERSONA] : ['--resume', sessionId]),
            ...(personCfg.extra_args || []),
          ];
    log(`  person agent ${attempt === 0 ? 'started' : `resumed (${attempt})`}: ${cli} / ${personCfg.model}`);
    const s = await runOnce({ cli, isCodex, isAgy, args, wrap: personCfg.wrap ?? null, env: cleanPersonEnv, cwd: isCodex || isAgy ? personCwd : undefined, input: isAgy ? null : input, streamFile, hiddenRedactor, killAtMs: () => deadline() + (personCfg.grace_after_deadline_s ?? 180) * 1000, finishFile, stopCheck });
    if (s.threadId) codexThreadId = s.threadId;
    if (s.conversationId) agyConversationId = s.conversationId;
    sessions.push(s);
    if (s.quota || s.result?.subtype === 'error_max_budget_usd' || /usage limit|rate limit|out of (extra )?usage|resource exhausted/i.test(s.result?.result ?? '')) break;
  }
  const finish = fs.existsSync(finishFile) ? JSON.parse(fs.readFileSync(finishFile, 'utf8')) : null;
  const sum = (f) => sessions.reduce((a, s) => a + (Number(s.result?.[f]) || 0), 0);
  const usage = (k) => sessions.reduce((a, s) => a + (Number(s.result?.usage?.[k]) || 0), 0);
  return {
    cli: cliBase,
    model: personCfg.model,
    account: personCfg.account ?? null,
    account_folder: mask(String(isAgy ? '~/.gemini' : isCodex ? env.CODEX_HOME ?? '~/.codex' : env.CLAUDE_CONFIG_DIR ?? '(tool default)')),
    session_id: agyConversationId ?? codexThreadId ?? sessionId,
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

async function runOnce({ cli, isCodex = false, isAgy = false, args, wrap = null, env, cwd, input, streamFile, hiddenRedactor = null, killAtMs, finishFile, stopCheck }) {
  const out = fs.createWriteStream(streamFile, { flags: 'a' });
  // wrap: the run's write sandbox for the person agent (runner/lib/run-sandbox.mjs kitAgentWrap).
  const [cmd, argv] = wrap ? wrap(cli, args) : [cli, args];
  const child = spawn(cmd, argv, { env, cwd, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  if (input !== null) child.stdin.end(input);
  let buf = '';
  let result = null;
  let quota = null;
  let threadId = null;
  let conversationId = null;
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
        continue; // partial
      }
      if (isAgy) {
        if (msg?.event === 'init' && msg.conversation_id) conversationId = msg.conversation_id;
        if (msg?.event === 'result' && msg.result) {
          const fin = msg.result;
          if (fin.conversation_id) conversationId = fin.conversation_id;
          const u = fin.usage || {};
          const ok = fin.status === 'SUCCESS';
          const errText = String(fin.error ?? fin.response ?? '');
          result = {
            subtype: ok ? 'success' : 'error',
            is_error: !ok,
            num_turns: fin.num_turns ?? null,
            result: String(fin.response ?? fin.error ?? ''),
            usage: {
              input_tokens: Number(u.input_tokens) || 0,
              output_tokens: Number(u.output_tokens) || 0,
              cache_read_input_tokens: Number(u.cache_read_tokens) || 0,
              cache_creation_input_tokens: 0,
              reasoning_output_tokens: Number(u.thinking_tokens) || 0,
            },
            total_cost_usd: null,
          };
          if (!ok && /usage limit|rate limit|quota|resource exhausted|capacity/i.test(errText)) {
            quota = { type: 'agy', resets_at: null, reason: errText.slice(0, 300) };
          }
        }
      } else if (isCodex) {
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
        // Key order differs between claude versions: look at the type, not the line's start.
        if (msg?.type === 'result') result = msg;
        // The account refused the session (plan usage used up): nothing more will happen.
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
    if (!killed && Date.now() > killAtMs()) {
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
    // After finish the agent may still write a last message; give it a minute.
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
  return { exit: exited.code, signal: exited.signal, killed, stoppedBy, result, quota, threadId, conversationId, stderr: stderr.slice(-2000) };
}
