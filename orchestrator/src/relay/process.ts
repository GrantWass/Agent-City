import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

// Native CLIs use newline-delimited JSON; never pass prompts through a shell.
export type WireMessage = Record<string, any>;
export class JsonProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private stderr = '';
  private ended = false;
  private closed = false;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private serial = 0;
  constructor(command: string, args: string[], cwd: string, private onMessage: (message: WireMessage) => void, private onExit: (error: Error) => void) {
    this.child = spawn(command, args, { cwd, stdio: 'pipe', detached: process.platform !== 'win32', env: { ...process.env } });
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + String(chunk)).slice(-4000); });
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', line => {
      if (!line.trim()) return;
      let message: WireMessage;
      try { message = JSON.parse(line); } catch { this.fail(new Error(`${command} returned invalid protocol data`)); this.child.kill(); return; }
      const id = message.type === 'control_response' ? message.response?.request_id : message.method ? undefined : message.id;
      const request = this.pending.get(String(id));
      if (request) {
        this.pending.delete(String(id)); clearTimeout(request.timer);
        const error = message.error || (message.response?.subtype === 'error' && message.response.error);
        if (error) request.reject(new Error(typeof error === 'string' ? error : error.message || JSON.stringify(error)));
        else request.resolve(message.type === 'control_response' ? message.response.response : message.result);
      } else this.onMessage(message);
    });
    this.child.on('error', error => this.fail(error));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('close', (code, signal) => { this.closed = true; this.fail(new Error(`${command} exited (${signal || code})${this.stderr ? `: ${this.stderr}` : ''}`)); });
  }
  private fail(error: Error) {
    if (this.ended) return;
    this.ended = true;
    this.kill('SIGKILL');
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear(); this.onExit(error);
  }
  write(message: WireMessage) {
    if (this.ended) throw new Error('Agent process is no longer connected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  request(method: string, params: WireMessage = {}, claude = false): Promise<any> {
    const id = String(++this.serial);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Agent request timed out: ${method}`)); }, 60_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write(claude ? { type: 'control_request', request_id: id, request: { subtype: method, ...params } } : { id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  private kill(signal: NodeJS.Signals) {
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, signal);
      else this.child.kill(signal);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  async close() {
    if (this.closed) { this.kill('SIGKILL'); return; }
    const closed = new Promise<void>(resolve => this.child.once('close', () => resolve()));
    this.kill('SIGTERM');
    const timer = setTimeout(() => this.kill('SIGKILL'), 2000);
    await closed; clearTimeout(timer); this.kill('SIGKILL');
  }
}

export function completion() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  // Initialization may fail before the caller starts awaiting the turn.
  void promise.catch(() => {});
  return { promise, resolve, reject, cancelled: false };
}
