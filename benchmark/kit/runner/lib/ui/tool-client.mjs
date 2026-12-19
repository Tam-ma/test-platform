// Client for the XCUITest tool server (ui-driver/UITests/ToolServer.swift): one JSON object per
// line over 127.0.0.1:<port>, one request at a time (calls are queued).
import net from 'node:net';
import { sleep } from '../util.mjs';

export class ToolClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.closed = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      let nl;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      }
    });
    const fail = (why) => {
      this.closed = true;
      for (const p of this.pending.values()) p.resolve({ ok: false, error: `tool server connection ${why}` });
      this.pending.clear();
    };
    socket.on('close', () => fail('closed'));
    socket.on('error', (e) => fail(`error: ${e.message}`));
  }

  static async connect(port, { timeoutMs = 30000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        const s = await new Promise((resolve, reject) => {
          const c = net.connect({ host: '127.0.0.1', port });
          c.once('connect', () => resolve(c));
          c.once('error', reject);
        });
        return new ToolClient(s);
      } catch (e) {
        last = e;
        await sleep(300);
      }
    }
    throw new Error(`could not connect to the UI tool server on 127.0.0.1:${port}: ${last?.message}`);
  }

  /** Send one command. Resolves to { ok, result?, error? }; never rejects. */
  call(cmd, args = {}, { timeoutMs = 120000 } = {}) {
    const run = () =>
      new Promise((resolve) => {
        if (this.closed) return resolve({ ok: false, error: 'tool server connection is closed' });
        const id = this.nextId++;
        const timer = setTimeout(() => {
          this.pending.delete(id);
          resolve({ ok: false, error: `${cmd}: no answer from the tool server after ${Math.round(timeoutMs / 1000)}s` });
        }, timeoutMs);
        this.pending.set(id, { resolve, timer });
        this.socket.write(JSON.stringify({ id, cmd, args }) + '\n');
      });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  close() {
    this.closed = true;
    this.socket.destroy();
  }
}
