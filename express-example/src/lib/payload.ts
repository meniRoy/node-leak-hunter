import { randomBytes, randomUUID } from 'node:crypto';

export const PAYLOAD_KB = 20;

const BASE64_CHARS_PER_BYTE = 4 / 3;

export function makePayload(kb: number = PAYLOAD_KB): string {
  const randomByteCount = Math.ceil((kb * 1024) / BASE64_CHARS_PER_BYTE);
  return randomBytes(randomByteCount).toString('base64');
}

export function newId(): string {
  return randomUUID();
}
