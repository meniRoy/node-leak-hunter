import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inspectPid, LocalTarget, RemoteTarget, resolveInspectorUrl, type InspectorTarget } from './inspector';
import { diff } from './snip3';
import type { CaptureOptions, CaptureResult, Step } from './types';

const DEFAULT_WAIT_MS = 60_000;
const GC_ROUNDS = 2;
const SNAPSHOT_FILES = ['snapshot-1.heapsnapshot', 'snapshot-2.heapsnapshot', 'snapshot-3.heapsnapshot'];

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export async function takeSnapshot(target: InspectorTarget, file: string, gcRounds = GC_ROUNDS): Promise<string> {
  for (let round = 0; round < gcRounds; round++) await target.post('HeapProfiler.collectGarbage');
  const out = createWriteStream(file);
  const stopListening = target.onSnapshotChunk((chunk) => out.write(chunk));
  try {
    await target.post('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } finally {
    stopListening();
  }
  await new Promise<void>((done, fail) => out.end((error?: Error | null) => (error ? fail(error) : done())));
  return file;
}

function runCommand(command: string, label: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(command, { shell: true, stdio: 'inherit' });
    child.on('error', fail);
    child.on('exit', (code, signal) => {
      if (code === 0) done();
      else fail(new Error(`${label} command failed (${signal ?? `exit code ${code}`}): ${command}`));
    });
  });
}

async function runStep(step: Step, label: string): Promise<void> {
  if (typeof step === 'function') await step();
  else await runCommand(step, label);
}

async function waitForEnter(message: string): Promise<void> {
  if (!process.stdin.isTTY) throw new Error('no --trigger given and no terminal to wait in: pass --trigger "<command>"');
  process.stderr.write(message);
  await new Promise<void>((done) => {
    process.stdin.resume();
    process.stdin.once('data', () => {
      process.stdin.pause();
      done();
    });
  });
}

async function connect(options: CaptureOptions): Promise<InspectorTarget> {
  if (options.self) return LocalTarget.connect();
  if (options.pid) return RemoteTarget.connect(await inspectPid(options.pid, options.port));
  if (options.inspect !== undefined) return RemoteTarget.connect(await resolveInspectorUrl(options.inspect));
  throw new Error('say which process to hunt in: inspect (port or URL), pid, or self');
}

function snapshotDirectory(dir: string | undefined): string {
  const path = resolve(dir ?? `snip3-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(path, { recursive: true });
  return path;
}

async function takeThreeSnapshots(target: InspectorTarget, files: string[], options: CaptureOptions): Promise<void> {
  const log = options.log ?? (() => {});
  await target.post('HeapProfiler.enable');
  if (options.warmup) {
    log('Warm-up: running the code once, so start-up allocations are done');
    await runStep(options.warmup, 'warm-up');
  }
  log('GC + snapshot 1 (baseline)');
  await takeSnapshot(target, files[0]);
  await triggerSuspectCode(options);
  log('GC + snapshot 2');
  await takeSnapshot(target, files[1]);
  const wait = options.wait ?? DEFAULT_WAIT_MS;
  log(`Waiting ${Math.round(wait / 1000)} s for temporary data to be released`);
  await sleep(wait);
  log('GC + snapshot 3');
  await takeSnapshot(target, files[2]);
}

async function triggerSuspectCode(options: CaptureOptions): Promise<void> {
  if (!options.trigger) {
    await waitForEnter('Now use the app: run the code you suspect (send requests, run jobs...). Press Enter when done. ');
    return;
  }
  options.log?.('Triggering the suspect code');
  await runStep(options.trigger, 'trigger');
}

export async function capture(options: CaptureOptions): Promise<CaptureResult> {
  const dir = snapshotDirectory(options.dir);
  const files = SNAPSHOT_FILES.map((name) => join(dir, name));
  const target = await connect(options);
  try {
    await takeThreeSnapshots(target, files, options);
  } finally {
    await target.close();
  }
  options.log?.('Comparing: allocated between snapshot 1 and 2, still alive in snapshot 3');
  const result = await diff(files[0], files[1], files[2], {
    output: options.output,
    outDir: options.outDir ?? dir,
    top: options.top,
    paths: options.paths,
  });
  return { ...result, dir };
}
