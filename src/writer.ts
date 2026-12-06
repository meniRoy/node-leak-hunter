import { createWriteStream, type WriteStream } from 'node:fs';
import type { HeapSnapshotData, SnapshotMeta } from './types';

const CHUNK_SIZE = 1 << 16;
const NUMBER_ARRAY_KEYS = ['nodes', 'edges', 'trace_function_infos', 'samples', 'locations'] as const;
type NumberArrayKey = (typeof NUMBER_ARRAY_KEYS)[number];
const KEY_ORDER = ['nodes', 'edges', 'trace_function_infos', 'trace_tree', 'samples', 'locations', 'strings'] as const;
const DEFAULT_TRACE_FUNCTION_FIELD_COUNT = 6;
const DEFAULT_LOCATION_FIELD_COUNT = 4;
const SAMPLE_FIELD_COUNT = 2;

function valuesPerLine(key: NumberArrayKey, meta: SnapshotMeta): number {
  switch (key) {
    case 'nodes':
      return meta.node_fields.length;
    case 'edges':
      return meta.edge_fields.length;
    case 'trace_function_infos':
      return meta.trace_function_info_fields?.length ?? DEFAULT_TRACE_FUNCTION_FIELD_COUNT;
    case 'locations':
      return meta.location_fields?.length ?? DEFAULT_LOCATION_FIELD_COUNT;
    case 'samples':
      return SAMPLE_FIELD_COUNT;
  }
}

class BufferedWriter {
  private pending = '';
  private readonly finished: Promise<void>;

  constructor(private readonly stream: WriteStream) {
    this.finished = new Promise((resolve, reject) => {
      stream.on('finish', resolve);
      stream.on('error', reject);
    });
  }

  async write(text: string): Promise<void> {
    this.pending += text;
    if (this.pending.length < CHUNK_SIZE) return;
    const accepted = this.stream.write(this.pending);
    this.pending = '';
    if (!accepted) await new Promise<void>((resolve) => this.stream.once('drain', () => resolve()));
  }

  async close(): Promise<void> {
    this.stream.end(this.pending);
    await this.finished;
  }
}

async function writeNumbers(out: BufferedWriter, values: ArrayLike<number>, perLine: number): Promise<void> {
  await out.write('[');
  let line = '';
  for (let index = 0; index < values.length; index++) {
    line += separatorBefore(index, perLine) + values[index];
    if (line.length > CHUNK_SIZE) {
      await out.write(line);
      line = '';
    }
  }
  await out.write(`${line}]`);
}

function separatorBefore(index: number, perLine: number): string {
  if (index === 0) return '';
  return index % perLine === 0 ? ',\n' : ',';
}

async function writeStrings(out: BufferedWriter, strings: string[]): Promise<void> {
  await out.write('[');
  for (let index = 0; index < strings.length; index++) {
    await out.write((index === 0 ? '' : ',\n') + JSON.stringify(strings[index]));
  }
  await out.write(']');
}

async function writeKey(out: BufferedWriter, data: HeapSnapshotData, key: (typeof KEY_ORDER)[number]): Promise<void> {
  await out.write(`,\n"${key}":`);
  if (key === 'strings') return writeStrings(out, data.strings ?? []);
  if (key === 'trace_tree') return out.write(JSON.stringify(data.trace_tree ?? []));
  return writeNumbers(out, data[key] ?? [], valuesPerLine(key, data.snapshot.meta));
}

export async function writeHeapSnapshot(file: string, data: HeapSnapshotData): Promise<void> {
  const out = new BufferedWriter(createWriteStream(file));
  await out.write(`{"snapshot":${JSON.stringify(data.snapshot)}`);
  for (const key of KEY_ORDER) await writeKey(out, data, key);
  await out.write('}\n');
  await out.close();
}
