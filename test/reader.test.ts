import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { writeHeapSnapshot as writeV8HeapSnapshot } from 'node:v8';
import { readHeapSnapshot, writeHeapSnapshot } from '../src/index';
import { SnapshotParser } from '../src/reader';
import type { HeapSnapshotData } from '../src/types';

const NUMBER_KEYS = ['nodes', 'edges', 'samples', 'locations', 'trace_function_infos'] as const;
const TRICKY_STRINGS = ['quote " backslash \\ tab \t newline \n', 'héllo wörld', 'emoji 🧪 and 中文', '\u0001 control'];

const dir = mkdtempSync(join(tmpdir(), 'snip3-reader-'));
after(() => rmSync(dir, { recursive: true, force: true }));
Object.assign(globalThis, { snip3TrickyStrings: TRICKY_STRINGS });
const file = writeV8HeapSnapshot(join(dir, 'self.heapsnapshot'));
const expected = JSON.parse(readFileSync(file, 'utf8')) as Required<HeapSnapshotData>;

function assertSameAsExpected(actual: HeapSnapshotData): void {
  assert.deepEqual(actual.snapshot, expected.snapshot);
  for (const key of NUMBER_KEYS) {
    const values = Array.from(actual[key] ?? []);
    assert.equal(values.length, expected[key].length, key);
    assert.ok(values.every((value, index) => value === expected[key][index]), `${key} values match`);
  }
  assert.deepEqual(actual.trace_tree, expected.trace_tree);
  assert.deepEqual(actual.strings, expected.strings);
}

test('reads a snapshot exactly like JSON.parse', async () => {
  assertSameAsExpected(await readHeapSnapshot(file));
});

test('handles any chunk boundary', () => {
  const bytes = readFileSync(file);
  for (const size of [7, 4099]) {
    const parser = new SnapshotParser();
    for (let at = 0; at < bytes.length; at += size) parser.feed(bytes.subarray(at, at + size));
    assertSameAsExpected(parser.finish());
  }
});

test('keeps only the keys it is asked for', async () => {
  const data = await readHeapSnapshot(file, { keys: ['snapshot', 'nodes'] });
  assert.deepEqual(Object.keys(data).sort(), ['nodes', 'snapshot']);
  assert.equal(data.nodes?.length, expected.nodes.length);
});

test('writes what it reads', async () => {
  const copy = join(dir, 'copy.heapsnapshot');
  await writeHeapSnapshot(copy, await readHeapSnapshot(file));
  assertSameAsExpected(JSON.parse(readFileSync(copy, 'utf8')) as HeapSnapshotData);
});

test('rejects files that are not complete heap snapshots', async () => {
  const bad = join(dir, 'bad.heapsnapshot');
  writeFileSync(bad, readFileSync(file).subarray(0, 5000));
  await assert.rejects(readHeapSnapshot(bad), /ended early/);
  writeFileSync(bad, '[1,2,3]');
  await assert.rejects(readHeapSnapshot(bad), /not a heap snapshot/);
});
