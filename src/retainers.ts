import type { HeapGraph } from './graph';
import type { RetainerPath } from './types';

const GC_ROOTS = '(GC roots)';
const UNREACHABLE = -1;
const DEFAULT_MAX_HOPS = 12;

const V8_ROOT_LISTS = new Set([
  '(Internalized strings)',
  '(Startup object cache)',
  '(Compilation cache)',
  '(Builtins)',
  '(Read-only roots)',
  '(Code flusher)',
  '(Smi roots)',
  '(Strong root list)',
  '(Bootstrapper)',
  '(Relocatable)',
  '(Debug)',
  '(Extensions)',
  '(Shared function info table)',
  '(Unknown)',
]);
const V8_ONLY_TYPES = new Set(['code', 'object shape', 'hidden', 'synthetic']);
const V8_HOLDER_TYPES = new Set(['code', 'object shape']);

export class Retainers {
  constructor(
    private readonly graph: HeapGraph,
    readonly parentEdge: Int32Array,
  ) {}

  isReachable(node: number): boolean {
    return this.parentEdge[node] !== UNREACHABLE;
  }

  holderOf(node: number): number {
    return this.graph.edgeSource(this.parentEdge[node]);
  }
}

class BreadthFirstSearch {
  readonly parentEdge: Int32Array;
  private readonly visited: Uint8Array;
  private readonly queue: Uint32Array;
  private head = 0;
  private tail = 0;

  constructor(private readonly graph: HeapGraph) {
    this.parentEdge = new Int32Array(graph.nodeCount).fill(UNREACHABLE);
    this.visited = new Uint8Array(graph.nodeCount);
    this.queue = new Uint32Array(graph.nodeCount);
    this.visited[graph.rootIndex] = 1;
  }

  follow(edge: number): void {
    const target = this.graph.edgeTarget(edge);
    if (this.visited[target]) return;
    this.visited[target] = 1;
    this.parentEdge[target] = edge;
    this.queue[this.tail++] = target;
  }

  run(): void {
    while (this.head < this.tail) this.followStrongEdgesOf(this.queue[this.head++]);
  }

  private followStrongEdgesOf(node: number): void {
    const { from, to } = this.graph.edgesOf(node);
    for (let edge = from; edge < to; edge++) {
      if (!this.graph.isWeak(edge)) this.follow(edge);
    }
  }
}

function splitRootEdges(graph: HeapGraph): { appRoots: number[]; v8Roots: number[] } {
  const appRoots: number[] = [];
  const v8Roots: number[] = [];
  const { from, to } = graph.edgesOf(graph.rootIndex);
  for (let edge = from; edge < to; edge++) {
    if (graph.isWeak(edge)) continue;
    if (graph.name(graph.edgeTarget(edge)) === GC_ROOTS) v8Roots.push(edge);
    else appRoots.push(edge);
  }
  return { appRoots, v8Roots };
}

export function findShortestRetainers(graph: HeapGraph): Retainers {
  const search = new BreadthFirstSearch(graph);
  const { appRoots, v8Roots } = splitRootEdges(graph);
  for (const edge of appRoots) search.follow(edge);
  search.run();
  for (const edge of v8Roots) search.follow(edge);
  search.run();
  return new Retainers(graph, search.parentEdge);
}

const enum Holder {
  Unknown,
  App,
  V8,
}

export class HolderClassifier {
  private readonly known: Int8Array;

  constructor(
    private readonly graph: HeapGraph,
    private readonly retainers: Retainers,
  ) {
    this.known = new Int8Array(graph.nodeCount);
  }

  isHeldOnlyByV8(node: number): boolean {
    return V8_ONLY_TYPES.has(this.graph.type(node)) || this.holderAlongPath(node) === Holder.V8;
  }

  private holderAlongPath(start: number): Holder {
    const visited: number[] = [];
    let node = start;
    let holder = this.known[node] as Holder;
    while (holder === Holder.Unknown) {
      visited.push(node);
      holder = this.decide(node);
      if (holder !== Holder.Unknown) break;
      node = this.retainers.holderOf(node);
      holder = this.known[node] as Holder;
    }
    for (const seen of visited) this.known[seen] = holder;
    return holder;
  }

  private decide(node: number): Holder {
    if (V8_HOLDER_TYPES.has(this.graph.type(node))) return Holder.V8;
    if (!this.retainers.isReachable(node)) return Holder.App;
    const holder = this.retainers.holderOf(node);
    if (holder === this.graph.rootIndex) return Holder.App;
    if (this.graph.name(holder) === GC_ROOTS) return V8_ROOT_LISTS.has(this.graph.name(node)) ? Holder.V8 : Holder.App;
    return Holder.Unknown;
  }
}

function isRootOrGcRoots(graph: HeapGraph, node: number): boolean {
  return node === graph.rootIndex || graph.name(node) === GC_ROOTS;
}

export function describeRetainerPath(
  graph: HeapGraph,
  retainers: Retainers,
  start: number,
  maxHops = DEFAULT_MAX_HOPS,
): RetainerPath {
  const hops: RetainerPath['hops'] = [];
  let node = start;
  while (node !== graph.rootIndex) {
    if (!retainers.isReachable(node)) {
      hops.push({ edge: null, from: null, label: '(unreachable)' });
      break;
    }
    const holder = retainers.holderOf(node);
    if (isRootOrGcRoots(graph, holder)) break;
    if (hops.length === maxHops) return { hops, truncated: true };
    const edge = retainers.parentEdge[node];
    hops.push({ edge: graph.edgeName(edge), edgeType: graph.edgeType(edge), from: graph.label(holder), fromId: graph.id(holder) });
    node = holder;
  }
  return { hops, truncated: false };
}
