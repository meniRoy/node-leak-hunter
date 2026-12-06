import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { HeapGraph } from '../src/graph';
import type { DiffResult, HeapSnapshotData, LeakGroup } from '../src/types';

export interface Fixture {
  inspectUrl: string;
  inspectPort: number;
  baseUrl: string;
  stop(): Promise<void>;
}

const STARTUP_TIMEOUT_MS = 10_000;

export function startFixture(): Promise<Fixture> {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', join(__dirname, 'fixtures', 'leaky-server.js')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let inspectUrl = '';
    let port = '';
    const timer = setTimeout(() => reject(new Error('fixture did not start')), STARTUP_TIMEOUT_MS);
    const resolveWhenReady = (): void => {
      if (!inspectUrl || !port) return;
      clearTimeout(timer);
      resolve({
        inspectUrl,
        inspectPort: Number(new URL(inspectUrl).port),
        baseUrl: `http://127.0.0.1:${port}`,
        stop: () => new Promise((done) => {
          child.once('exit', () => done());
          child.kill();
        }),
      });
    };
    child.stderr.on('data', (chunk: Buffer) => {
      const match = /Debugger listening on (ws:\/\/\S+)/.exec(chunk.toString());
      if (match) inspectUrl = match[1];
      resolveWhenReady();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      const match = /listening (\d+)/.exec(chunk.toString());
      if (match) port = match[1];
      resolveWhenReady();
    });
    child.once('exit', (code) => reject(new Error(`fixture exited with ${code}`)));
  });
}

export function temporaryDirectory(context: TestContext, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `snip3-${name}-`));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function request(url: string, times: number): Promise<void> {
  for (let index = 0; index < times; index++) await (await fetch(url)).text();
}

export function appGroup(result: DiffResult, label: string): LeakGroup | undefined {
  return result.leaked.groups.find((group) => group.label === label && !group.internal);
}

function fieldOf(fields: string[], name: string): number {
  return fields.indexOf(name);
}

export function assertValidSnapshot(data: HeapSnapshotData): void {
  const meta = data.snapshot.meta;
  const nodes = data.nodes ?? [];
  const edges = data.edges ?? [];
  const strings = data.strings ?? [];
  const nodeFieldCount = meta.node_fields.length;
  const edgeFieldCount = meta.edge_fields.length;
  assert.equal(nodes.length, data.snapshot.node_count * nodeFieldCount, 'node_count matches nodes');
  assert.equal(edges.length, data.snapshot.edge_count * edgeFieldCount, 'edge_count matches edges');
  const edgeCountField = fieldOf(meta.node_fields, 'edge_count');
  const nameField = fieldOf(meta.node_fields, 'name');
  let declaredEdges = 0;
  for (let at = 0; at < nodes.length; at += nodeFieldCount) {
    declaredEdges += nodes[at + edgeCountField];
    assert.ok(nodes[at + nameField] < strings.length, 'node name is a valid string index');
  }
  assert.equal(declaredEdges * edgeFieldCount, edges.length, 'edge counts add up');
  const typeField = fieldOf(meta.edge_fields, 'type');
  const nameOrIndexField = fieldOf(meta.edge_fields, 'name_or_index');
  const toField = fieldOf(meta.edge_fields, 'to_node');
  const edgeTypes = meta.edge_types[typeField] as string[];
  for (let at = 0; at < edges.length; at += edgeFieldCount) {
    const target = edges[at + toField];
    assert.ok(target % nodeFieldCount === 0 && target < nodes.length, 'edge points at a node');
    const type = edgeTypes[edges[at + typeField]];
    if (type !== 'element' && type !== 'hidden') assert.ok(edges[at + nameOrIndexField] < strings.length, 'edge name is a valid string index');
  }
  const nodeTypes = meta.node_types[fieldOf(meta.node_fields, 'type')] as string[];
  assert.equal(nodeTypes[nodes[fieldOf(meta.node_fields, 'type')]], 'synthetic', 'first node is the root');
}

export function assertEverythingReachable(graph: HeapGraph): void {
  const seen = new Uint8Array(graph.nodeCount);
  const stack = [graph.rootIndex];
  seen[graph.rootIndex] = 1;
  while (stack.length > 0) {
    const { from, to } = graph.edgesOf(stack.pop()!);
    for (let edge = from; edge < to; edge++) {
      const target = graph.edgeTarget(edge);
      if (seen[target]) continue;
      seen[target] = 1;
      stack.push(target);
    }
  }
  for (let node = 0; node < graph.nodeCount; node++) assert.ok(seen[node], `node ${node} (${graph.label(node)}) is reachable`);
}

export function countByLabel(graph: HeapGraph, label: string): number {
  let count = 0;
  for (let node = 0; node < graph.nodeCount; node++) if (graph.label(node) === label) count++;
  return count;
}

export function countInIdRange(graph: HeapGraph, above: number, upTo: number): number {
  let count = 0;
  for (let node = 0; node < graph.nodeCount; node++) {
    const id = graph.id(node);
    if (id > above && id <= upTo) count++;
  }
  return count;
}
