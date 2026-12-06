import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeHeapSnapshot } from 'node:v8';

const GC_PASSES_TO_RELEASE_CHAINED_GARBAGE = 3;

export function forceGc(): boolean {
  const gc = globalThis.gc;
  if (!gc) return false;
  for (let pass = 0; pass < GC_PASSES_TO_RELEASE_CHAINED_GARBAGE; pass++) gc();
  return true;
}

export function heapUsedBytes(): number {
  return process.memoryUsage().heapUsed;
}

export function takeHeapSnapshot(dir: string, label: string): string {
  mkdirSync(dir, { recursive: true });
  forceGc();
  return writeHeapSnapshot(join(dir, `${label}.heapsnapshot`));
}
