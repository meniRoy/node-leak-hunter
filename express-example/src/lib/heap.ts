import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeHeapSnapshot } from 'node:v8';

/**
 * Runs a full garbage collection, if Node was started with --expose-gc.
 * Several passes, because objects freed in one pass can release others in the next (weak refs, finalizers).
 */
export function forceGc(): boolean {
  const gc = globalThis.gc;
  if (!gc) return false;
  for (let i = 0; i < 3; i++) gc();
  return true;
}

export function heapUsedBytes(): number {
  return process.memoryUsage().heapUsed;
}

/** Collects garbage, then writes a .heapsnapshot file you can open in Chrome DevTools (Memory tab). */
export function takeHeapSnapshot(dir: string, label: string): string {
  mkdirSync(dir, { recursive: true });
  forceGc();
  return writeHeapSnapshot(join(dir, `${label}.heapsnapshot`));
}
