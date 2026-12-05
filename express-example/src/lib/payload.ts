import { randomBytes, randomUUID } from 'node:crypto';

/** Size of the data each demo request "carries": a parsed body, a user record, a rendered report. */
export const PAYLOAD_KB = 20;

/** A string of roughly `kb` kilobytes, allocated on the V8 heap so it shows up in heapUsed and heap snapshots. */
export function makePayload(kb: number = PAYLOAD_KB): string {
  return randomBytes(Math.ceil((kb * 1024 * 3) / 4)).toString('base64');
}

export function newId(): string {
  return randomUUID();
}
