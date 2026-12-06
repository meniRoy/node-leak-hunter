import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

export interface RunningServer {
  baseUrl: string;
  /** The server's inspector WebSocket URL, when started with { inspect: true }. */
  inspectUrl?: string;
  stop(): Promise<void>;
}

let nextPort = 4100 + Math.floor(Math.random() * 500);

/**
 * Starts dist/server.js in its own process with --expose-gc, and waits until it is listening.
 * With inspect: true it also opens the inspector on a free port, so tools can attach to it.
 */
export function startServer(env: Record<string, string> = {}, options: { inspect?: boolean } = {}): Promise<RunningServer> {
  const port = nextPort++;
  const serverJs = join(__dirname, '..', 'server.js');
  const flags = ['--expose-gc', ...(options.inspect ? ['--inspect=127.0.0.1:0'] : [])];
  const child: ChildProcess = spawn(process.execPath, [...flags, serverJs], {
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('server did not start within 10 s')), 10_000);
    child.once('exit', (code) => reject(new Error(`server exited early with code ${code}`)));
    let listening = false;
    let inspectUrl: string | undefined;
    // stderr carries the inspector URL and warnings (MaxListenersExceededWarning); always drain it
    child.stderr!.on('data', (chunk: Buffer) => {
      const m = /Debugger listening on (ws:\/\/\S+)/.exec(chunk.toString());
      if (m) { inspectUrl = m[1]; ready(); }
    });
    child.stdout!.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('listening on')) { listening = true; ready(); }
    });
    function ready() {
      if (!listening || (options.inspect && !inspectUrl)) return;
      clearTimeout(timeout);
      resolve({
        baseUrl: `http://localhost:${port}`,
        inspectUrl,
        stop: () =>
          new Promise((done) => {
            child.removeAllListeners('exit');
            child.once('exit', () => done());
            child.kill();
          }),
      });
    }
  });
}

/**
 * Sends `count` GET requests to `path`, `concurrency` at a time, optionally pausing `delayMs` after each.
 * Each request gets a unique ?user= value.
 */
export async function hit(baseUrl: string, path: string, count: number, concurrency = 10, delayMs = 0): Promise<void> {
  let sent = 0;
  const worker = async () => {
    while (sent < count) {
      const n = sent++;
      const res = await fetch(`${baseUrl}${path}?user=user-${n}-${Math.random().toString(36).slice(2)}`);
      if (!res.ok) throw new Error(`${path} returned ${res.status}`);
      await res.arrayBuffer();
      if (delayMs > 0) await sleep(delayMs);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
}

/** Heap used by the server after a forced full GC. */
export async function serverHeapUsed(baseUrl: string): Promise<number> {
  const res = await fetch(`${baseUrl}/debug/memory`);
  const body = (await res.json()) as { heapUsedBytes: number; gcRan: boolean };
  if (!body.gcRan) throw new Error('server was not started with --expose-gc');
  return body.heapUsedBytes;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
