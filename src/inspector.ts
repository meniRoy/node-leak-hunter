import { Session } from 'node:inspector/promises';

export interface InspectorTarget {
  post(method: string, params?: object): Promise<unknown>;
  onSnapshotChunk(listener: (chunk: string) => void): () => void;
  close(): Promise<void>;
}

interface PendingCall {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

interface ProtocolMessage {
  id?: number;
  method?: string;
  params?: { chunk?: string };
  result?: unknown;
  error?: { message: string; code: number };
}

const CHUNK_EVENT = 'HeapProfiler.addHeapSnapshotChunk';
const DEFAULT_INSPECTOR_PORT = 9229;
const PID_ATTEMPTS = 50;
const PID_RETRY_MS = 100;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class RemoteTarget implements InspectorTarget {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly chunkListeners = new Set<(chunk: string) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => this.receive(JSON.parse(String(event.data)) as ProtocolMessage));
    socket.addEventListener('close', () => this.failPendingCalls());
  }

  static async connect(url: string): Promise<RemoteTarget> {
    if (typeof WebSocket !== 'function') throw new Error('this Node.js version has no built-in WebSocket; use Node.js 22 or newer');
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`could not connect to the inspector at ${url}`)), { once: true });
    });
    return new RemoteTarget(socket);
  }

  post(method: string, params: object = {}): Promise<unknown> {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  onSnapshotChunk(listener: (chunk: string) => void): () => void {
    this.chunkListeners.add(listener);
    return () => this.chunkListeners.delete(listener);
  }

  async close(): Promise<void> {
    this.socket.close();
  }

  private receive(message: ProtocolMessage): void {
    if (message.id !== undefined && this.pending.has(message.id)) this.settle(message.id, message);
    else if (message.method === CHUNK_EVENT && message.params?.chunk !== undefined) this.emitChunk(message.params.chunk);
  }

  private settle(id: number, message: ProtocolMessage): void {
    const call = this.pending.get(id)!;
    this.pending.delete(id);
    if (message.error) call.reject(new Error(`${message.error.message} (${message.error.code})`));
    else call.resolve(message.result);
  }

  private emitChunk(chunk: string): void {
    for (const listener of this.chunkListeners) listener(chunk);
  }

  private failPendingCalls(): void {
    for (const call of this.pending.values()) call.reject(new Error('the inspector connection closed (did the process exit?)'));
    this.pending.clear();
  }
}

export class LocalTarget implements InspectorTarget {
  private constructor(private readonly session: Session) {}

  static async connect(): Promise<LocalTarget> {
    const session = new Session();
    session.connect();
    return new LocalTarget(session);
  }

  post(method: string, params?: object): Promise<unknown> {
    return (this.session.post as (method: string, params?: object) => Promise<unknown>).call(this.session, method, params);
  }

  onSnapshotChunk(listener: (chunk: string) => void): () => void {
    const handler = (message: { params: { chunk: string } }): void => listener(message.params.chunk);
    this.session.on(CHUNK_EVENT, handler);
    return () => this.session.off(CHUNK_EVENT, handler);
  }

  async close(): Promise<void> {
    this.session.disconnect();
  }
}

function inspectorBaseUrl(target: string): string {
  if (/^https?:\/\//.test(target)) return target.replace(/\/+$/, '');
  if (/^\d+$/.test(target)) return `http://127.0.0.1:${target}`;
  return `http://${target}`;
}

export async function resolveInspectorUrl(target: string | number): Promise<string> {
  const text = String(target);
  if (/^wss?:\/\//.test(text)) return text;
  const base = inspectorBaseUrl(text);
  const targets = await listTargets(base);
  const debuggable = targets.find((entry) => entry.webSocketDebuggerUrl);
  if (!debuggable?.webSocketDebuggerUrl) throw new Error(`the inspector at ${base} has no debuggable target`);
  return debuggable.webSocketDebuggerUrl;
}

async function listTargets(base: string): Promise<{ webSocketDebuggerUrl?: string }[]> {
  try {
    const response = await fetch(`${base}/json/list`);
    return (await response.json()) as { webSocketDebuggerUrl?: string }[];
  } catch {
    throw new Error(`no Node.js inspector at ${base}. Start the process with --inspect (or --inspect=<port>), or use --pid.`);
  }
}

function openInspectorOf(pid: number): void {
  (process as unknown as { _debugProcess(pid: number): void })._debugProcess(pid);
}

export async function inspectPid(pid: number, port = DEFAULT_INSPECTOR_PORT): Promise<string> {
  openInspectorOf(pid);
  for (let attempt = 0; attempt < PID_ATTEMPTS; attempt++) {
    try {
      return await resolveInspectorUrl(port);
    } catch {
      await sleep(PID_RETRY_MS);
    }
  }
  throw new Error(`process ${pid} did not open its inspector on port ${port}`);
}
