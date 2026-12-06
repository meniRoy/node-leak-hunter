import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const NOISE_KEPT = 100;
const NOISE_INTERVAL_MS = 10;

class LeakedRequest {
  readonly body: string;

  constructor(readonly id: number) {
    this.body = `request ${id} `.repeat(20);
  }
}

class TemporaryWork {
  readonly buffer: number[];

  constructor(readonly id: number) {
    this.buffer = new Array<number>(50).fill(id);
  }
}

class NoiseRecord {
  readonly text: string;

  constructor(readonly id: number) {
    this.text = `noise ${id}`;
  }
}

const configChanges = new EventEmitter();
configChanges.setMaxListeners(0);

const recentNoise: NoiseRecord[] = [];
let nextNoiseId = 0;
setInterval(() => {
  recentNoise.push(new NoiseRecord(nextNoiseId++));
  if (recentNoise.length > NOISE_KEPT) recentNoise.shift();
}, NOISE_INTERVAL_MS);

let nextRequestId = 0;

function handleOneRequest(leaks: boolean): void {
  const work = new TemporaryWork(nextRequestId);
  const context = new LeakedRequest(nextRequestId++);
  const onChange = (): number => context.id + work.id;
  configChanges.on('change', onChange);
  if (!leaks) configChanges.off('change', onChange);
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const times = Number(url.searchParams.get('n') ?? 1);
  for (let index = 0; index < times; index++) handleOneRequest(url.pathname === '/leak');
  response.end('ok');
});

server.listen(0, '127.0.0.1', () => console.log(`listening ${(server.address() as AddressInfo).port}`));
