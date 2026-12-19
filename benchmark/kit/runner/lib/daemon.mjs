// Talks to tammad, the daemon that Tamma Desktop bundles and that does all of the app's work.
//
// The Desktop window is a client of this daemon: every button in it ends up as one of the calls
// made here (the app's `daemon_call` commands map one-to-one onto daemon methods). The runner
// uses the daemon from a released build with its own fresh data folder, so it never touches the
// data folder of a Tamma Desktop the person may have open.
//
// Wire format (crates/tammad/src/ipc/codec.rs): a 4-byte big-endian length, one kind byte
// (0x01 = JSON), then a JSON-RPC 2.0 payload. The first call must be `daemon.hello`.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scrubBenchSecrets } from './app.mjs';
import { collectProtectedPaths, wrapCommandWithOsSandbox } from './isolation.mjs';
import { sleep } from './util.mjs';

const MAX_FRAME = 1024 * 1024;

export class RpcError extends Error {
  constructor(method, error) {
    super(`${method}: ${error?.message || 'error'}${error?.data?.code ? ` [${error.data.code}]` : ''}`);
    this.method = method;
    this.code = error?.data?.code ?? error?.code ?? null;
    this.rpc = error;
  }
}

export class DaemonClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.onNotification = null;
    this.closed = false;
    socket.on('data', (chunk) => this._onData(chunk));
    const fail = (why) => {
      this.closed = true;
      for (const { reject, method } of this.pending.values()) reject(new Error(`${method}: connection ${why}`));
      this.pending.clear();
    };
    socket.on('close', () => fail('closed'));
    socket.on('error', (e) => fail(`error: ${e.message}`));
  }

  /**
   * A plain local client (no Desktop session). Since v0.1.22 the kit never holds a Desktop
   * session: in a data folder of unattended origin the daemon lets a plain, non-agent client
   * make the setup calls in the shape Desktop sends (while setup is open), answer tool
   * approvals and workflow tasks, and start a benchmark run with its Jev settings.
   */
  static async connect(home, { name = 'tamma-benchmark', version = '1', timeoutMs = 15000 } = {}) {
    const endpoint = path.join(home, 'daemon.sock');
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const socket = await new Promise((resolve, reject) => {
          const s = net.connect(endpoint);
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
        const client = new DaemonClient(socket);
        client.hello = await client.call('daemon.hello', {
          protocol: { major: 1, minor: 0 },
          client: { name, version },
          encodings: ['json'],
          features: [],
        });
        return client;
      } catch (e) {
        lastError = e;
        await sleep(200);
      }
    }
    throw new Error(`could not connect to tammad at ${endpoint}: ${lastError?.message}`);
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (this.buffer.length < 4 + length) return;
      const kind = this.buffer[4];
      const payload = this.buffer.subarray(5, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      if (kind !== 0x01) continue;
      let message;
      try {
        message = JSON.parse(payload.toString('utf8'));
      } catch {
        continue;
      }
      if (message.id !== undefined && message.id !== null && this.pending.has(message.id)) {
        const { resolve, reject, method, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        if (message.error) reject(new RpcError(method, message.error));
        else resolve(message.result);
      } else if (message.method && this.onNotification) {
        this.onNotification(message);
      }
    }
  }

  call(method, params = {}, { timeoutMs = 60000 } = {}) {
    if (this.closed) return Promise.reject(new Error(`${method}: connection is closed`));
    const id = this.nextId++;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8');
    if (body.length + 1 > MAX_FRAME) return Promise.reject(new Error(`${method}: request is larger than 1 MiB`));
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length + 1, 0);
    header[4] = 0x01;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.socket.write(Buffer.concat([header, body]));
    });
  }

  /** Like call, but returns { ok, result } or { ok: false, error } instead of throwing. */
  async tryCall(method, params = {}, opts) {
    try {
      return { ok: true, result: await this.call(method, params, opts) };
    } catch (e) {
      return { ok: false, error: e.message, code: e.code ?? null };
    }
  }

  close() {
    this.closed = true;
    this.socket.destroy();
  }
}

/**
 * Start tammad with its own data folder and wait until it answers.
 * Confines tammad (and every tool/shell it spawns) inside the OS sandbox (macOS `sandbox-exec` or
 * Linux `bwrap`) denying read & write on the kit dir, frozen task dirs, and artifact/results dirs.
 * Refuses to start if OS sandboxing is unavailable.
 * `home` must not already be in use. Returns { child, home, pidInfo, sandbox }.
 */
export async function startDaemon({ tammadBin, home, logFile, extraArgs = [], env = null, allowExisting = false, sandbox = {} }) {
  if (!fs.existsSync(tammadBin)) throw new Error(`tammad not found at ${tammadBin} (see SETUP.md, "The app build")`);
  // macOS limits a socket path to 104 bytes, and the socket lives inside the data folder.
  const sock = path.join(home, 'daemon.sock');
  if (Buffer.byteLength(sock) > 100) throw new Error(`data folder path is too long for a socket: ${sock}`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!allowExisting && (fs.existsSync(sock) || fs.existsSync(path.join(home, 'tamma.db')))) {
    throw new Error(`data folder ${home} is not fresh`);
  }
  const daemonArgs = ['run', '--home', home, ...extraArgs];
  let spawnBin = tammadBin;
  let spawnArgs = daemonArgs;
  let sandboxMeta = null;
  if (sandbox !== false) {
    const protectedDirs = Array.isArray(sandbox?.protectedDirs)
      ? sandbox.protectedDirs
      : collectProtectedPaths(sandbox && typeof sandbox === 'object' ? sandbox : {});
    const wrapped = wrapCommandWithOsSandbox(tammadBin, daemonArgs, { protectedDirs });
    spawnBin = wrapped.bin;
    spawnArgs = wrapped.args;
    sandboxMeta = { engine: wrapped.engine, denied_paths: wrapped.deniedPaths };
  }
  const out = fs.openSync(logFile, 'a');
  // No --user-session-stdin (v0.1.22): a daemon started with a Desktop session ends unattended
  // mode for good, and the kit no longer needs one.
  const child = spawn(spawnBin, spawnArgs, {
    stdio: ['ignore', out, out],
    // `env`, when given, is the complete environment (see app.mjs cleanEnv). Nothing is inherited.
    env: scrubBenchSecrets(env ?? { ...process.env, TAMMA_HOME: home }),
    detached: false,
  });
  let exited = null;
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`tammad exited at start (${JSON.stringify(exited)}); see ${logFile}`);
    if (fs.existsSync(sock)) break;
    await sleep(150);
  }
  if (!fs.existsSync(sock)) throw new Error(`tammad did not open its socket in 20s; see ${logFile}`);
  let pidInfo = null;
  try {
    pidInfo = JSON.parse(fs.readFileSync(path.join(home, 'daemon.pid'), 'utf8'));
  } catch {
    // the pid file is informational
  }
  return { child, home, pidInfo, sandbox: sandboxMeta, isRunning: () => exited === null };
}

export async function stopDaemon(daemon, client) {
  try {
    if (client && !client.closed) await client.call('daemon.shutdown', {}, { timeoutMs: 10000 }).catch(() => {});
  } finally {
    client?.close();
  }
  const deadline = Date.now() + 10000;
  while (daemon.isRunning() && Date.now() < deadline) await sleep(150);
  if (daemon.isRunning()) daemon.child.kill('SIGTERM');
}

/** Read the whole committed event log, in order. */
export async function replayAll(client, { afterSeq = 0, types, tags } = {}) {
  const events = [];
  let cursor = afterSeq;
  for (;;) {
    const params = { after_seq: cursor, limit: 128 };
    if (types) params.types = types;
    if (tags) params.tags = tags;
    const page = await client.call('events.replay', params);
    events.push(...(page.events || []));
    if (!page.has_more) break;
    if (page.next_after_seq === cursor) break;
    cursor = page.next_after_seq;
  }
  return events;
}
