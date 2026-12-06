import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture, readHeapSnapshot, type DiffResult } from '../src/index';
import { HeapGraph } from '../src/graph';
import {
  appGroup,
  assertEverythingReachable,
  assertValidSnapshot,
  countByLabel,
  countInIdRange,
  request,
  startFixture,
  temporaryDirectory,
} from './helpers';

const LEAKED_REQUESTS = 150;

async function loadGraph(file: string): Promise<HeapGraph> {
  const data = await readHeapSnapshot(file);
  assertValidSnapshot(data);
  return new HeapGraph(data);
}

function retainerPathText(result: DiffResult, label: string): string {
  const example = appGroup(result, label)?.example;
  assert.ok(example, `${label} has a retainer path`);
  return example.retainers.hops.map((hop) => `${hop.edge} in ${hop.from}`).join(' <- ');
}

test('finds exactly the leaked objects of a running process and writes both snapshots', async (context) => {
  const app = await startFixture();
  context.after(() => app.stop());
  await request(`${app.baseUrl}/leak?n=1`, 3);
  await request(`${app.baseUrl}/ok?n=1`, 3);

  const result = await capture({
    inspect: app.inspectPort,
    warmup: () => request(`${app.baseUrl}/ok?n=50`, 2),
    trigger: async () => {
      await request(`${app.baseUrl}/leak?n=10`, 15);
      await request(`${app.baseUrl}/ok?n=10`, 15);
    },
    wait: 2500,
    dir: temporaryDirectory(context, 'leak'),
    paths: 20,
  });

  assert.equal(appGroup(result, 'LeakedRequest')?.count, LEAKED_REQUESTS);
  assert.equal(appGroup(result, 'TemporaryWork')?.count, LEAKED_REQUESTS);
  assert.equal(appGroup(result, '(closure) onChange')?.count, LEAKED_REQUESTS);
  assert.equal(appGroup(result, 'NoiseRecord'), undefined, 'noise is filtered out');
  assert.ok(result.naive.count > result.leaked.count, 'the naive diff is bigger than the Snip3 diff');
  assert.match(retainerPathText(result, 'LeakedRequest'), /_events in EventEmitter/);
  assert.match(retainerPathText(result, 'LeakedRequest'), /configChanges in/);

  const { leaks, retainers } = result.outputs;
  assert.ok(leaks && retainers, 'both files are written by default');
  const { above, upTo } = result.idRange;

  const leaksGraph = await loadGraph(leaks.file);
  assert.equal(leaksGraph.nodeCount, result.leaked.count + 1, 'the suspects and the root, nothing else');
  assert.equal(countInIdRange(leaksGraph, above, upTo), result.leaked.count);
  assert.equal(countByLabel(leaksGraph, 'LeakedRequest'), LEAKED_REQUESTS);
  assert.equal(leaks.addedEntries, 1);
  assertEverythingReachable(leaksGraph);

  const retainersGraph = await loadGraph(retainers.file);
  assert.equal(countInIdRange(retainersGraph, above, upTo), result.leaked.count, 'every suspect, nothing else from the window');
  assert.equal(countByLabel(retainersGraph, 'LeakedRequest'), LEAKED_REQUESTS);
  assert.equal(retainersGraph.nodeCount, result.leaked.count + retainers.addedEntries);
  assert.ok(retainers.addedEntries > 1, 'retainer chains add entries');
  assert.equal(retainers.unreachable, 0);
  assertEverythingReachable(retainersGraph);
});

test('reports nothing from the app when the code does not leak', async (context) => {
  const app = await startFixture();
  context.after(() => app.stop());
  await request(`${app.baseUrl}/ok?n=1`, 3);
  const result = await capture({
    inspect: app.inspectUrl,
    warmup: () => request(`${app.baseUrl}/ok?n=50`, 2),
    trigger: () => request(`${app.baseUrl}/ok?n=10`, 15),
    wait: 2500,
    dir: temporaryDirectory(context, 'fixed'),
    output: 'none',
  });
  for (const label of ['LeakedRequest', 'TemporaryWork', '(closure) onChange', 'NoiseRecord']) {
    assert.equal(appGroup(result, label), undefined, `${label} is not reported`);
  }
  assert.deepEqual(result.outputs, {});
});

test('works in-process too', async (context) => {
  class InProcessLeak {}
  const kept: InProcessLeak[] = [];
  const result = await capture({
    self: true,
    trigger: () => {
      for (let index = 0; index < 40; index++) kept.push(new InProcessLeak());
    },
    wait: 200,
    dir: temporaryDirectory(context, 'self'),
    output: 'none',
  });
  assert.equal(appGroup(result, 'InProcessLeak')?.count, 40);
});
