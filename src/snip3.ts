import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HeapGraph } from './graph';
import { readHeapSnapshot } from './reader';
import { describeRetainerPath, findShortestRetainers, HolderClassifier, type Retainers } from './retainers';
import { buildSnapshot, leakedEntriesOnly, withRetainerChains, type Subgraph } from './subgraph';
import type { CountAndBytes, DiffOptions, DiffResult, LeakGroup, OutputChoice, WrittenSnapshot } from './types';
import { writeHeapSnapshot } from './writer';

export const LEAKS_FILE = 'snip3-leaks.heapsnapshot';
export const RETAINERS_FILE = 'snip3-retainers.heapsnapshot';
const DEFAULT_TOP = 15;
const DEFAULT_PATHS = 5;

interface Boundary {
  maxId: number;
  nodeCount: number;
  newer: CountAndBytes;
}

interface Group {
  label: string;
  internal: boolean;
  count: number;
  selfBytes: number;
  sample: number;
}

interface Analysis {
  graph: HeapGraph;
  retainers: Retainers;
  leaked: number[];
  groups: Group[];
  totals: { all: CountAndBytes; app: CountAndBytes; internal: CountAndBytes };
}

async function readBoundary(file: string, newerThan = Infinity): Promise<Boundary> {
  const graph = new HeapGraph(await readHeapSnapshot(file, { keys: ['snapshot', 'nodes'] }));
  const newer = { count: 0, bytes: 0 };
  for (let node = 0; node < graph.nodeCount; node++) {
    if (graph.id(node) > newerThan) addTo(newer, graph.selfSize(node));
  }
  return { maxId: graph.maxId(), nodeCount: graph.nodeCount, newer };
}

function addTo(total: CountAndBytes, bytes: number): void {
  total.count++;
  total.bytes += bytes;
}

function checkOrder(first: Boundary, second: Boundary): void {
  if (second.maxId <= first.maxId) {
    throw new Error('snapshot 2 has no entries newer than snapshot 1. Check the order of the files, and that both come from the same process.');
  }
}

function orderWarnings(second: Boundary, third: HeapGraph): string[] {
  if (third.maxId() >= second.maxId) return [];
  return ['snapshot 3 has no entries newer than snapshot 2. Check that the files are in the right order (1, 2, 3).'];
}

function checkSameProcess(graph: HeapGraph, first: Boundary): void {
  if (graph.nodeCount === 0) return;
  for (let node = 0; node < graph.nodeCount; node++) {
    if (graph.id(node) <= first.maxId && graph.type(node) === 'object') return;
  }
  throw new Error('snapshot 3 has no objects in common with snapshot 1: they come from different processes. Take all three from the same running process.');
}

function analyze(graph: HeapGraph, above: number, upTo: number): Analysis {
  const retainers = findShortestRetainers(graph);
  const classifier = new HolderClassifier(graph, retainers);
  const leaked: number[] = [];
  const groups = new Map<string, Group>();
  const totals = { all: { count: 0, bytes: 0 }, app: { count: 0, bytes: 0 }, internal: { count: 0, bytes: 0 } };
  for (let node = 0; node < graph.nodeCount; node++) {
    const id = graph.id(node);
    if (id <= above || id > upTo) continue;
    leaked.push(node);
    const internal = classifier.isHeldOnlyByV8(node);
    const size = graph.selfSize(node);
    addTo(totals.all, size);
    addTo(internal ? totals.internal : totals.app, size);
    addToGroup(groups, graph, node, internal);
  }
  return { graph, retainers, leaked, groups: [...groups.values()].sort(byAppThenCount), totals };
}

function addToGroup(groups: Map<string, Group>, graph: HeapGraph, node: number, internal: boolean): void {
  const label = graph.label(node);
  const key = `${internal ? 'v8' : 'app'}:${label}`;
  let group = groups.get(key);
  if (!group) {
    group = { label, internal, count: 0, selfBytes: 0, sample: node };
    groups.set(key, group);
  }
  const size = graph.selfSize(node);
  group.count++;
  group.selfBytes += size;
  if (size > graph.selfSize(group.sample)) group.sample = node;
}

function byAppThenCount(a: Group, b: Group): number {
  return Number(a.internal) - Number(b.internal) || b.count - a.count || b.selfBytes - a.selfBytes;
}

function describeGroups(analysis: Analysis, examples: number): LeakGroup[] {
  let examplesLeft = examples;
  return analysis.groups.map((group) => {
    const described: LeakGroup = { label: group.label, internal: group.internal, count: group.count, selfBytes: group.selfBytes };
    if (!group.internal && examplesLeft > 0) {
      examplesLeft--;
      described.example = {
        id: analysis.graph.id(group.sample),
        retainers: describeRetainerPath(analysis.graph, analysis.retainers, group.sample),
      };
    }
    return described;
  });
}

function wants(choice: OutputChoice, file: 'leaks' | 'retainers'): boolean {
  return choice === 'both' || choice === file;
}

async function writeSubgraph(analysis: Analysis, subgraph: Subgraph, file: string): Promise<WrittenSnapshot> {
  const built = buildSnapshot(analysis.graph, subgraph);
  await writeHeapSnapshot(file, built.data);
  const leakedEntries = analysis.leaked.length;
  return {
    file,
    entries: built.entries,
    leakedEntries,
    addedEntries: built.entries - leakedEntries,
    edges: built.edges,
    unreachable: subgraph.unreachable,
  };
}

async function writeOutputs(analysis: Analysis, choice: OutputChoice, outDir: string): Promise<DiffResult['outputs']> {
  const { graph, leaked, retainers } = analysis;
  const outputs: DiffResult['outputs'] = {};
  if (choice === 'none') return outputs;
  mkdirSync(outDir, { recursive: true });
  if (wants(choice, 'leaks')) {
    outputs.leaks = await writeSubgraph(analysis, leakedEntriesOnly(graph, leaked, retainers), join(outDir, LEAKS_FILE));
  }
  if (wants(choice, 'retainers')) {
    outputs.retainers = await writeSubgraph(analysis, withRetainerChains(graph, leaked, retainers), join(outDir, RETAINERS_FILE));
  }
  return outputs;
}

export async function diff(file1: string, file2: string, file3: string, options: DiffOptions = {}): Promise<DiffResult> {
  const first = await readBoundary(file1);
  const second = await readBoundary(file2, first.maxId);
  checkOrder(first, second);
  const graph = new HeapGraph(await readHeapSnapshot(file3));
  const warnings = orderWarnings(second, graph);
  checkSameProcess(graph, first);

  const analysis = analyze(graph, first.maxId, second.maxId);
  const outDir = resolve(options.outDir ?? dirname(file3));
  return {
    snapshots: [
      { file: resolve(file1), maxId: first.maxId, nodes: first.nodeCount },
      { file: resolve(file2), maxId: second.maxId, nodes: second.nodeCount },
      { file: resolve(file3), maxId: graph.maxId(), nodes: graph.nodeCount },
    ],
    idRange: { above: first.maxId, upTo: second.maxId },
    naive: second.newer,
    leaked: {
      ...analysis.totals.all,
      app: analysis.totals.app,
      internal: analysis.totals.internal,
      groups: describeGroups(analysis, options.paths ?? DEFAULT_PATHS),
    },
    top: options.top ?? DEFAULT_TOP,
    warnings,
    outputs: await writeOutputs(analysis, options.output ?? 'both', outDir),
  };
}
