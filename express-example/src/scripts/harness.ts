import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

export interface RunningServer {
  baseUrl: string;
  stop(): Promise<void>;
}

let nextPort = 4100 + Math.floor(Math.random() * 500);

/** Starts dist/server.js in its own process with --expose-gc, and waits until it is listening. */
export function startServer(env: Record<string, string> = {}): Promise<RunningServer> {
  const port = nextPort++;
  const serverJs = join(__dirname, '..', 'server.js');
  const child: ChildProcess = spawn(process.execPath, ['--expose-gc', serverJs], {
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('server did not start within 10 s')), 10_000);
    child.once('exit', (code) => reject(new Error(`server exited early with code ${code}`)));
    child.stdout!.on('data', (chunk: Buffer) => {
      if (!chunk.toString().includes('listening on')) return;
      clearTimeout(timeout);
      resolve({
        baseUrl: `http://localhost:${port}`,
        stop: () =>
          new Promise((done) => {
            child.removeAllListeners('exit');
            child.once('exit', () => done());
            child.kill();
          }),
      });
    });
    // Drain stderr so the child never blocks on a full pipe (it prints MaxListenersExceededWarning).
    child.stderr!.resume();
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

export async function serverSnapshot(baseUrl: string, label: string): Promise<string> {
  const res = await fetch(`${baseUrl}/debug/snapshot?label=${encodeURIComponent(label)}`, { method: 'POST' });
  const body = (await res.json()) as { file: string };
  return body.file;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
