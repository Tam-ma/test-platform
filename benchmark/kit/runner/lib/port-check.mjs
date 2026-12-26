// Self-test before a plain Claude Code run: can a command inside its sandbox open a local port and
// reach it? The project's own HTTP tests need that. Without it the agent works around the sandbox,
// and both its time and its result stop being comparable.
//
// It starts the real CLI with the run's real sandbox settings. A small server on this machine stands
// in for the AI and asks for one command, so no AI is used and no account is touched.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PROBE = `import http from 'node:http';
const out = [];
for (const host of [undefined, '127.0.0.1']) {
  await new Promise((done) => {
    const s = http.createServer((q, a) => a.end('hi'));
    s.on('error', (e) => { out.push((host ?? 'any') + ':' + e.code); done(); });
    s.listen(0, host, async () => {
      try { out.push((host ?? 'any') + ':' + (await (await fetch('http://127.0.0.1:' + s.address().port)).text())); }
      catch (e) { out.push((host ?? 'any') + ':' + (e.cause?.code ?? e.message)); }
      s.close(done); s.closeAllConnections();
    });
  });
}
console.log('PORT-CHECK ' + out.join(' '));
`;

/** One streamed reply of the stand-in: a Bash call, or closing text once the command has run. */
function reply(res, block, delta, stop) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: 'msg_port_check', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: block });
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
}

const resultText = (body) => (body.messages ?? [])
  .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  .filter((b) => b.type === 'tool_result')
  .map((b) => (typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text ?? '').join('\n')))
  .join('\n');

/** What the probe printed, judged: both ways of opening a port have to work. */
export function readPortCheck(output) {
  const line = /PORT-CHECK (.*)/.exec(String(output ?? ''))?.[1]?.trim() ?? null;
  if (!line) return { ok: false, reason: `the check command did not run: ${String(output ?? '').trim().slice(0, 200) || 'no output'}` };
  const ok = line === 'any:hi 127.0.0.1:hi';
  return { ok, reason: ok ? null : `a command in the sandbox cannot open a local port (${line})`, seen: line };
}

/** Resolves to { ok, reason, seen, ms }. Never throws. */
export async function checkLocalPort({ cli = 'claude', settingsFile, timeoutMs = 45000 }) {
  const started = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-port-check-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'probe.mjs'), PROBE);
  let output = null;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* not a message */ }
      if (!/\/v1\/messages(\?|$)/.test(req.url) || !body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"input_tokens":1}');
      }
      const seen = resultText(body);
      if (seen) output = seen;
      if (seen || !(body.tools ?? []).some((t) => t.name === 'Bash')) return reply(res, { type: 'text', text: '' }, { type: 'text_delta', text: 'done' }, 'end_turn');
      return reply(res, { type: 'tool_use', id: 'toolu_port_check', name: 'Bash', input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'node probe.mjs', description: 'Open a local port' }) }, 'tool_use');
    });
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    // Its own empty account folder and a made-up token: the owner's login is never read or sent.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? os.tmpdir(), LANG: process.env.LANG ?? 'en_US.UTF-8', CLAUDE_CONFIG_DIR: path.join(dir, 'account'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_AUTH_TOKEN: 'port-check', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    const said = await new Promise((resolve) => {
      const child = spawn(cli, ['-p', 'port check', '--model', 'claude-haiku-5-5', '--settings', settingsFile, '--allowedTools', 'Bash'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.stdout.on('data', (c) => { text += c; });
      child.stderr.on('data', (c) => { text += c; });
      child.on('error', (e) => { clearTimeout(timer); resolve(String(e.message)); });
      child.on('close', () => { clearTimeout(timer); resolve(text); });
    });
    return { ...readPortCheck(output ?? said), ms: Date.now() - started };
  } catch (e) {
    return { ok: false, reason: `the port check could not run: ${e.message}`, ms: Date.now() - started };
  } finally {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
