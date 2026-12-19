// Which `tamma` commands the CLI person may run, and how each is run. Pure functions (tested by
// the --check). The person may do what a person at a terminal does with Tamma; refused are only
// the things the UI person is also told not to do (stop the work, change the setup or sign-ins),
// the things this session cannot have (the Desktop window, an interactive terminal UI, a
// stream that never ends), and pointing the tool at another data folder.
import os from 'node:os';

const SETUP_SUBS = new Set(['init', 'signin', 'enroll', 'decisions-key', 'decisions-consent', 'automation-level', 'ranking', 'tutorial', 'brain-configure', 'engine', 'workflow-consent', 'jev-reasoning']);

/** The command words (positional arguments, in order), skipping flags and their values where known. */
function words(args) {
  const out = [];
  for (const a of args) if (!a.startsWith('-')) out.push(a);
  return out;
}

/**
 * Returns { ok: true, argv, timeoutS, help } or { ok: false, why }.
 * argv is what is passed to the tamma binary (with --home, --json and --no-bootstrap added).
 */
export function vetCommand(rawArgs, { home, timeoutS = 300, threadsWaitExtraS = 30, maxTimeoutS = 900 } = {}) {
  if (!Array.isArray(rawArgs) || rawArgs.length === 0 || rawArgs.some((a) => typeof a !== 'string')) return { ok: false, why: 'Give the command as a non-empty list of words, e.g. ["status"].' };
  // A leading "tamma" is the program itself.
  let args = rawArgs[0] === 'tamma' ? rawArgs.slice(1) : rawArgs.slice();
  // No shell: "~/x" would reach the tool as is, so it is expanded here, as a shell would.
  args = args.map((a) => (a === '~' ? os.homedir() : a.startsWith('~/') ? os.homedir() + a.slice(1) : a));
  if (args.some((a) => a === '--home' || a.startsWith('--home='))) return { ok: false, why: 'The data folder is fixed for this session; leave out --home (the tool adds it).' };
  const help = args.includes('--help') || args.includes('-h') || args[0] === 'help' || args.includes('--version') || args.includes('-V');
  const w = words(args);
  const [cmd, sub, sub2] = w;
  if (!help && !cmd) return { ok: false, why: 'No command given. Try ["--help"].' };
  if (!help) {
    const refuse = (why) => ({ ok: false, why });
    if (cmd === 'start') return refuse('`tamma start` opens an interactive terminal UI (or a never-ending service stream); neither can be used in this session. Use the other commands.');
    if (cmd === 'attach' && !args.includes('--no-tui')) return refuse('`tamma attach` opens an interactive terminal UI, which cannot be used in this session (`--no-tui` only checks the attachment).');
    if (cmd === 'desktop' || cmd === 'handoff') return refuse('There is no Tamma Desktop window in this session.');
    if (cmd === 'stop' || (cmd === 'ai' && sub === 'run' && sub2 === 'cancel')) return refuse('Stopping the work is not allowed (the same rule as "Stop run" in the app).');
    if (cmd === 'daemon' && ['stop', 'restart', 'run'].includes(sub)) return refuse("Tamma's background service must keep running for this session.");
    if (cmd === 'unattended' && SETUP_SUBS.has(sub)) return refuse('The setup is done for this session (accounts, models, automation level); do not change it.');
    if (cmd === 'ai' && ['login', 'logout', 'enable', 'disable', 'device'].includes(sub)) return refuse('Do not change Tamma AI sign-in or mode.');
    if (cmd === 'accounts' && sub === 'login') return refuse('Do not sign in to accounts; they are set up.');
    if (cmd === 'dial' && sub !== undefined) return refuse('Do not change the automation level.');
    if (cmd === 'config' && sub === 'set') return refuse('Do not change the configuration.');
    if (['import', 'pair', 'mcp', 'hooks', 'secrets', 'export-decisions'].includes(cmd)) return refuse(`\`tamma ${cmd}\` is outside this task.`);
    if (cmd === 'devices' && sub && sub !== 'list') return refuse('Do not change paired devices.');
    if (cmd === 'logs' && (args.includes('-f') || args.includes('--follow'))) return refuse('`logs --follow` never ends here; read the log again later with --after-seq <last seq>.');
  }
  let t = timeoutS;
  if (cmd === 'threads' && sub === 'wait') {
    const i = args.indexOf('--timeout');
    const ms = i >= 0 ? Number(args[i + 1]) : 120000;
    t = Math.min(maxTimeoutS, Math.max(10, (Number.isFinite(ms) ? ms : 120000) / 1000 + threadsWaitExtraS));
  }
  const argv = [...(help ? [] : ['--json']), '--no-bootstrap', '--home', home, ...args];
  return { ok: true, argv, timeoutS: t, help, words: [cmd, sub, sub2].filter(Boolean) };
}

/** Is this command one that acts (changes something), rather than one that only reads? */
export function isActing(w) {
  const [cmd, sub, sub2] = w;
  if (cmd === 'project' && sub === 'add') return true;
  if (cmd === 'run') return true;
  if (cmd === 'inbox' && ['approve', 'reject', 'respond'].includes(sub)) return true;
  if (cmd === 'threads' && ['send', 'steer', 'delegate'].includes(sub)) return true;
  if (cmd === 'unattended' && (sub === 'approve-start' || (sub === 'approvals' && sub2 === 'answer'))) return true;
  if (cmd === 'lawh' && sub === 'answer') return true;
  if (cmd === 'ai' && sub === 'run' && ['start', 'respond', 'cancel'].includes(sub2)) return true;
  if (cmd === 'daemon' && sub === 'start') return true;
  return false;
}
