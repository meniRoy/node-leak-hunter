import type { HeapGraph } from './graph';
import type { Retainers } from './retainers';
import type { HeapSnapshotData, SnapshotHeader } from './types';

const DEFAULT_TRACE_FUNCTION_FIELDS = ['function_id', 'name', 'script_name', 'script_id', 'line', 'column'];
const DEFAULT_LOCATION_FIELDS = ['object_index', 'script_id', 'line', 'column'];
const TRACE_FUNCTION_STRING_FIELDS = ['name', 'script_name'];

export interface Subgraph {
  keep: Uint8Array;
  extraRootTargets: number[];
  unreachable: number;
}

export interface BuiltSnapshot {
  data: HeapSnapshotData;
  entries: number;
  edges: number;
}

export function withRetainerChains(graph: HeapGraph, leaked: number[], retainers: Retainers): Subgraph {
  const keep = new Uint8Array(graph.nodeCount);
  keep[graph.rootIndex] = 1;
  let unreachable = 0;
  for (const node of leaked) {
    if (!retainers.isReachable(node)) unreachable++;
    keepChainUpToKeptHolder(keep, retainers, node);
  }
  return { keep, extraRootTargets: [], unreachable };
}

function keepChainUpToKeptHolder(keep: Uint8Array, retainers: Retainers, start: number): void {
  let node = start;
  while (!keep[node]) {
    keep[node] = 1;
    if (!retainers.isReachable(node)) return;
    node = retainers.holderOf(node);
  }
}

export function leakedEntriesOnly(graph: HeapGraph, leaked: number[], retainers: Retainers): Subgraph {
  const keep = new Uint8Array(graph.nodeCount);
  keep[graph.rootIndex] = 1;
  for (const node of leaked) keep[node] = 1;
  const extraRootTargets = leaked.filter((node) => !hasKeptHolder(keep, retainers, node));
  const unreachable = leaked.filter((node) => !retainers.isReachable(node)).length;
  return { keep, extraRootTargets, unreachable };
}

function hasKeptHolder(keep: Uint8Array, retainers: Retainers, node: number): boolean {
  if (!retainers.isReachable(node)) return false;
  const holder = retainers.holderOf(node);
  return keep[holder] === 1 && holder !== node;
}

class StringTable {
  readonly strings: string[] = [];
  private readonly newIndexOf = new Map<number, number>();

  constructor(private readonly source: string[]) {}

  remap(oldIndex: number): number {
    let index = this.newIndexOf.get(oldIndex);
    if (index === undefined) {
      index = this.strings.length;
      this.strings.push(this.source[oldIndex]);
      this.newIndexOf.set(oldIndex, index);
    }
    return index;
  }
}

class SubgraphWriter {
  private readonly newIndex: Int32Array;
  private readonly keptNodeCount: number;
  private readonly strings: StringTable;
  private readonly stringNodeFields: number[];

  constructor(
    private readonly graph: HeapGraph,
    private readonly subgraph: Subgraph,
  ) {
    this.newIndex = new Int32Array(graph.nodeCount).fill(-1);
    this.keptNodeCount = this.numberKeptNodes();
    this.strings = new StringTable(graph.strings);
    this.stringNodeFields = this.fieldsOfType('string');
  }

  build(): BuiltSnapshot {
    const edgeCounts = this.countKeptEdges();
    const totalEdges = edgeCounts.reduce((sum, count) => sum + count, 0);
    const nodes = new Uint32Array(this.keptNodeCount * this.graph.nodeFieldCount);
    const edges = new Uint32Array(totalEdges * this.graph.edgeFieldCount);
    let edgeOffset = 0;
    for (let node = 0; node < this.graph.nodeCount; node++) {
      if (!this.isKept(node)) continue;
      this.copyNode(node, nodes, edgeCounts[this.newIndex[node]]);
      edgeOffset = this.copyEdges(node, edges, edgeOffset);
    }
    const data: HeapSnapshotData = {
      snapshot: this.header(totalEdges),
      nodes,
      edges,
      trace_function_infos: this.traceFunctionInfos(),
      trace_tree: this.graph.data.trace_tree ?? [],
      samples: this.graph.data.samples ?? [],
      locations: this.locations(),
      strings: this.strings.strings,
    };
    return { data, entries: this.keptNodeCount, edges: totalEdges };
  }

  private isKept(node: number): boolean {
    return this.subgraph.keep[node] === 1;
  }

  private numberKeptNodes(): number {
    let count = 0;
    for (let node = 0; node < this.graph.nodeCount; node++) {
      if (this.isKept(node)) this.newIndex[node] = count++;
    }
    return count;
  }

  private fieldsOfType(type: string): number[] {
    const fields: number[] = [];
    this.graph.meta.node_types.forEach((fieldType, field) => {
      if (fieldType === type) fields.push(field);
    });
    return fields;
  }

  private countKeptEdges(): number[] {
    const counts = new Array<number>(this.keptNodeCount).fill(0);
    for (let node = 0; node < this.graph.nodeCount; node++) {
      if (this.isKept(node)) counts[this.newIndex[node]] = this.keptEdgesFrom(node) + this.extraEdgesFrom(node);
    }
    return counts;
  }

  private keptEdgesFrom(node: number): number {
    const { from, to } = this.graph.edgesOf(node);
    let count = 0;
    for (let edge = from; edge < to; edge++) if (this.isKept(this.graph.edgeTarget(edge))) count++;
    return count;
  }

  private extraEdgesFrom(node: number): number {
    return node === this.graph.rootIndex ? this.subgraph.extraRootTargets.length : 0;
  }

  private copyNode(node: number, nodes: Uint32Array, edgeCount: number): void {
    const fieldCount = this.graph.nodeFieldCount;
    const at = this.newIndex[node] * fieldCount;
    for (let field = 0; field < fieldCount; field++) nodes[at + field] = this.graph.nodeField(node, field);
    for (const field of this.stringNodeFields) nodes[at + field] = this.strings.remap(this.graph.nodeField(node, field));
    nodes[at + this.graph.edgeCountField] = edgeCount;
  }

  private copyEdges(node: number, edges: Uint32Array, startOffset: number): number {
    const { from, to } = this.graph.edgesOf(node);
    let offset = startOffset;
    let keptCount = 0;
    for (let edge = from; edge < to; edge++) {
      if (!this.isKept(this.graph.edgeTarget(edge))) continue;
      this.copyEdge(edge, edges, offset);
      offset += this.graph.edgeFieldCount;
      keptCount++;
    }
    if (node === this.graph.rootIndex) offset = this.addExtraRootEdges(edges, offset, keptCount);
    return offset;
  }

  private copyEdge(edge: number, edges: Uint32Array, offset: number): void {
    const graph = this.graph;
    for (let field = 0; field < graph.edgeFieldCount; field++) edges[offset + field] = graph.edgeField(edge, field);
    if (!graph.hasIndexName(edge)) edges[offset + graph.edgeNameField] = this.strings.remap(graph.edgeField(edge, graph.edgeNameField));
    edges[offset + graph.edgeToField] = this.newOffsetOf(graph.edgeTarget(edge));
  }

  private addExtraRootEdges(edges: Uint32Array, startOffset: number, firstIndex: number): number {
    const graph = this.graph;
    let offset = startOffset;
    this.subgraph.extraRootTargets.forEach((target, position) => {
      edges[offset + graph.edgeTypeField] = graph.elementEdgeType;
      edges[offset + graph.edgeNameField] = firstIndex + position + 1;
      edges[offset + graph.edgeToField] = this.newOffsetOf(target);
      offset += graph.edgeFieldCount;
    });
    return offset;
  }

  private newOffsetOf(node: number): number {
    return this.newIndex[node] * this.graph.nodeFieldCount;
  }

  private header(totalEdges: number): SnapshotHeader {
    const header: SnapshotHeader = { ...this.graph.data.snapshot, node_count: this.keptNodeCount, edge_count: totalEdges };
    if ('root_index' in header) header.root_index = this.newOffsetOf(this.graph.rootIndex);
    return header;
  }

  private traceFunctionInfos(): ArrayLike<number> {
    const source = this.graph.data.trace_function_infos ?? [];
    if (source.length === 0) return [];
    const fields = this.graph.meta.trace_function_info_fields ?? DEFAULT_TRACE_FUNCTION_FIELDS;
    const stringFields = TRACE_FUNCTION_STRING_FIELDS.map((name) => fields.indexOf(name)).filter((field) => field >= 0);
    const infos = Float64Array.from(source);
    for (let record = 0; record < infos.length; record += fields.length) {
      for (const field of stringFields) infos[record + field] = this.strings.remap(infos[record + field]);
    }
    return infos;
  }

  private locations(): number[] {
    const source = this.graph.data.locations ?? [];
    const fieldCount = (this.graph.meta.location_fields ?? DEFAULT_LOCATION_FIELDS).length;
    const result: number[] = [];
    for (let record = 0; record < source.length; record += fieldCount) {
      const node = source[record] / this.graph.nodeFieldCount;
      if (!this.isKept(node)) continue;
      result.push(this.newOffsetOf(node));
      for (let field = 1; field < fieldCount; field++) result.push(source[record + field]);
    }
    return result;
  }
}

export function buildSnapshot(graph: HeapGraph, subgraph: Subgraph): BuiltSnapshot {
  return new SubgraphWriter(graph, subgraph).build();
}
