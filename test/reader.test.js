'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const v8 = require('node:v8');
const { readHeapSnapshot, writeHeapSnapshot } = require('../src');
const { SnapshotParser } = require('../src/reader');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snip3-reader-'));
// strings that need escaping, non-ASCII and emoji, so they cross chunk boundaries in every way
globalThis.__tricky = ['quote " backslash \ tab \t newline \n', 'héllo wörld', 'emoji 🧪 and 中文', '\u0001 control'];
const file = v8.writeHeapSnapshot(path.join(dir, 'self.heapsnapshot'));
const expected = JSON.parse(fs.readFileSync(file, 'utf8'));

function same(actual) {
  assert.deepEqual(actual.snapshot, expected.snapshot);
  for (const key of ['nodes', 'edges', 'samples', 'locations', 'trace_function_infos']) {
    assert.equal(actual[key].length, expected[key].length, key);
    assert.ok(Array.from(actual[key]).every((v, i) => v === expected[key][i]), `${key} values match`);
  }
  assert.deepEqual(actual.trace_tree, expected.trace_tree);
  assert.deepEqual(actual.strings, expected.strings);
}

test('reads a snapshot exactly like JSON.parse', async () => {
  same(await readHeapSnapshot(file));
});

test('handles any chunk boundary', () => {
  const bytes = fs.readFileSync(file);
  for (const size of [7, 4099]) {
    const parser = new SnapshotParser();
    for (let i = 0; i < bytes.length; i += size) parser.feed(bytes.subarray(i, i + size));
    same(parser.finish());
  }
});

test('keeps only the keys it is asked for', async () => {
  const raw = await readHeapSnapshot(file, { keys: ['snapshot', 'nodes'] });
  assert.deepEqual(Object.keys(raw).sort(), ['nodes', 'snapshot']);
  assert.equal(raw.nodes.length, expected.nodes.length);
});

test('writes what it reads', async () => {
  const out = path.join(dir, 'copy.heapsnapshot');
  await writeHeapSnapshot(out, await readHeapSnapshot(file));
  same(JSON.parse(fs.readFileSync(out, 'utf8')));
});

test('rejects files that are not complete heap snapshots', async () => {
  const bad = path.join(dir, 'bad.heapsnapshot');
  fs.writeFileSync(bad, fs.readFileSync(file).subarray(0, 5000));
  await assert.rejects(readHeapSnapshot(bad), /ended early/);
  fs.writeFileSync(bad, '[1,2,3]');
  await assert.rejects(readHeapSnapshot(bad), /not a heap snapshot/);
});
