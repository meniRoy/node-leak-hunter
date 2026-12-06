'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { capture, readHeapSnapshot } = require('../src');
const { HeapGraph } = require('../src/graph');
const { startFixture, assertValidSnapshot, appGroup } = require('./helpers');

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `snip3-${name}-`));
const hit = async (url, times) => {
  for (let i = 0; i < times; i++) await (await fetch(url)).text();
};

test('finds exactly the leaked objects of a running process, and writes a valid snapshot of them', async () => {
  const app = await startFixture();
  try {
    await hit(`${app.baseUrl}/leak?n=1`, 3); // warm up: compile the code paths first
    await hit(`${app.baseUrl}/ok?n=1`, 3);
    const dir = tmp('leak');
    const result = await capture({
      inspect: app.inspectPort,
      warmup: () => hit(`${app.baseUrl}/ok?n=50`, 2),
      trigger: async () => {
        await hit(`${app.baseUrl}/leak?n=10`, 15); // 150 leaked requests
        await hit(`${app.baseUrl}/ok?n=10`, 15); // and 150 that clean up after themselves
      },
      wait: 2500,
      dir,
      paths: 20,
    });

    // the leak: exactly 150 of each, one per leaked request
    assert.equal(appGroup(result, 'LeakedRequest')?.count, 150);
    assert.equal(appGroup(result, 'TemporaryWork')?.count, 150);
    assert.equal(appGroup(result, '(closure) onChange')?.count, 150);
    // background noise from the trigger window is gone by snapshot 3
    assert.equal(appGroup(result, 'NoiseRecord'), undefined, 'noise is filtered out');
    assert.ok(result.naive.count > result.leaked.count, 'the naive diff is bigger than the Snip3 diff');

    // the retainer path names the emitter that holds the leak
    const example = appGroup(result, 'LeakedRequest').example;
    assert.ok(example, 'has a retainer path');
    const path_ = example.retainers.hops.map((h) => `${h.edge} in ${h.from}`).join(' <- ');
    assert.match(path_, /_events in EventEmitter/);
    assert.match(path_, /configChanges in/);

    // the output file: valid, every suspect is in it, and every suspect is reachable from the root
    const raw = await readHeapSnapshot(result.output.file);
    assertValidSnapshot(raw);
    const g = new HeapGraph(raw);
    const { above, upTo } = result.idRange;
    let suspects = 0, leakedRequests = 0;
    for (let i = 0; i < g.nodeCount; i++) {
      const id = g.id(i);
      if (id > above && id <= upTo) suspects++;
      if (g.label(i) === 'LeakedRequest') leakedRequests++;
    }
    assert.equal(suspects, result.leaked.count, 'every suspect, nothing else from the window');
    assert.equal(leakedRequests, 150);
    assert.equal(result.output.unreachable, 0);
    // reachability in the written graph
    const seen = new Uint8Array(g.nodeCount);
    const queue = [g.rootIndex];
    seen[g.rootIndex] = 1;
    while (queue.length) {
      const n = queue.pop();
      for (let e = g.firstEdge[n]; e < g.firstEdge[n + 1]; e++) {
        const to = g.edgeTarget(e);
        if (!seen[to]) { seen[to] = 1; queue.push(to); }
      }
    }
    for (let i = 0; i < g.nodeCount; i++) assert.ok(seen[i], `node ${i} (${g.label(i)}) is reachable`);
  } finally {
    await app.stop();
  }
});

test('reports nothing from the app when the code does not leak', async () => {
  const app = await startFixture();
  try {
    await hit(`${app.baseUrl}/ok?n=1`, 3);
    const result = await capture({
      inspect: app.inspectUrl,
      warmup: () => hit(`${app.baseUrl}/ok?n=50`, 2),
      trigger: () => hit(`${app.baseUrl}/ok?n=10`, 15),
      wait: 2500,
      dir: tmp('fixed'),
      out: false,
    });
    for (const label of ['LeakedRequest', 'TemporaryWork', '(closure) onChange', 'NoiseRecord']) {
      assert.equal(appGroup(result, label), undefined, `${label} is not reported`);
    }
    assert.equal(result.output, null);
  } finally {
    await app.stop();
  }
});

test('works in-process too', async () => {
  class InProcessLeak {}
  const kept = [];
  const result = await capture({
    self: true,
    trigger: () => { for (let i = 0; i < 40; i++) kept.push(new InProcessLeak()); },
    wait: 200,
    dir: tmp('self'),
    out: false,
  });
  assert.equal(appGroup(result, 'InProcessLeak')?.count, 40);
});
