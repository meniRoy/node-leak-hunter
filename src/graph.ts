import type { HeapSnapshotData, SnapshotMeta } from './types';

const STRING_TYPES = new Set(['string', 'concatenated string', 'sliced string']);
const NO_EDGES = new Uint32Array(0);

function fieldIndex(fields: string[], name: string, description: string): number {
  const index = fields.indexOf(name);
  if (index < 0) throw new Error(`unsupported heap snapshot format: no ${description} field`);
  return index;
}

function upperBound(sorted: ArrayLike<number>, value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class HeapGraph {
  readonly meta: SnapshotMeta;
  readonly nodes: ArrayLike<number>;
  readonly edges: ArrayLike<number>;
  readonly strings: string[];
  readonly nodeFieldCount: number;
  readonly edgeFieldCount: number;
  readonly nodeCount: number;
  readonly rootIndex: number;
  readonly typeField: number;
  readonly nameField: number;
  readonly idField: number;
  readonly sizeField: number;
  readonly edgeCountField: number;
  readonly edgeTypeField: number;
  readonly edgeNameField: number;
  readonly edgeToField: number;
  readonly nodeTypes: string[];
  readonly edgeTypes: string[];
  readonly weakEdgeType: number;
  readonly elementEdgeType: number;
  readonly hiddenEdgeType: number;
  readonly firstEdge: Uint32Array;

  constructor(readonly data: HeapSnapshotData) {
    if (!data.nodes) throw new Error('heap snapshot has no nodes');
    const meta = data.snapshot.meta;
    this.meta = meta;
    this.nodes = data.nodes;
    this.edges = data.edges ?? [];
    this.strings = data.strings ?? [];
    this.nodeFieldCount = meta.node_fields.length;
    this.edgeFieldCount = meta.edge_fields.length;
    this.nodeCount = this.nodes.length / this.nodeFieldCount;
    this.rootIndex = (data.snapshot.root_index ?? 0) / this.nodeFieldCount;
    this.typeField = fieldIndex(meta.node_fields, 'type', 'type');
    this.nameField = fieldIndex(meta.node_fields, 'name', 'name');
    this.idField = fieldIndex(meta.node_fields, 'id', 'id');
    this.sizeField = fieldIndex(meta.node_fields, 'self_size', 'self_size');
    this.edgeCountField = fieldIndex(meta.node_fields, 'edge_count', 'edge_count');
    this.edgeTypeField = fieldIndex(meta.edge_fields, 'type', 'edge type');
    this.edgeNameField = fieldIndex(meta.edge_fields, 'name_or_index', 'edge name_or_index');
    this.edgeToField = fieldIndex(meta.edge_fields, 'to_node', 'edge to_node');
    this.nodeTypes = meta.node_types[this.typeField] as string[];
    this.edgeTypes = meta.edge_types[this.edgeTypeField] as string[];
    this.weakEdgeType = this.edgeTypes.indexOf('weak');
    this.elementEdgeType = this.edgeTypes.indexOf('element');
    this.hiddenEdgeType = this.edgeTypes.indexOf('hidden');
    this.firstEdge = data.edges ? this.indexEdgesByNode() : NO_EDGES;
  }

  type(node: number): string {
    return this.nodeTypes[this.nodeField(node, this.typeField)];
  }

  name(node: number): string {
    return this.strings[this.nodeField(node, this.nameField)] ?? '';
  }

  id(node: number): number {
    return this.nodeField(node, this.idField);
  }

  selfSize(node: number): number {
    return this.nodeField(node, this.sizeField);
  }

  nodeField(node: number, field: number): number {
    return this.nodes[node * this.nodeFieldCount + field];
  }

  edgeField(edge: number, field: number): number {
    return this.edges[edge * this.edgeFieldCount + field];
  }

  edgeTypeIndex(edge: number): number {
    return this.edgeField(edge, this.edgeTypeField);
  }

  edgeType(edge: number): string {
    return this.edgeTypes[this.edgeTypeIndex(edge)];
  }

  isWeak(edge: number): boolean {
    return this.edgeTypeIndex(edge) === this.weakEdgeType;
  }

  hasIndexName(edge: number): boolean {
    const type = this.edgeTypeIndex(edge);
    return type === this.elementEdgeType || type === this.hiddenEdgeType;
  }

  edgeTarget(edge: number): number {
    return this.edgeField(edge, this.edgeToField) / this.nodeFieldCount;
  }

  edgeSource(edge: number): number {
    return upperBound(this.firstEdge, edge) - 1;
  }

  edgeName(edge: number): string {
    const nameOrIndex = this.edgeField(edge, this.edgeNameField);
    return this.hasIndexName(edge) ? `[${nameOrIndex}]` : String(this.strings[nameOrIndex]);
  }

  edgesOf(node: number): { from: number; to: number } {
    return { from: this.firstEdge[node], to: this.firstEdge[node + 1] };
  }

  maxId(): number {
    let max = 0;
    for (let at = this.idField; at < this.nodes.length; at += this.nodeFieldCount) {
      if (this.nodes[at] > max) max = this.nodes[at];
    }
    return max;
  }

  label(node: number): string {
    const type = this.type(node);
    const name = this.name(node);
    if (STRING_TYPES.has(type)) return '(string)';
    if (type === 'object' || type === 'native') return objectLabel(name);
    if (type === 'closure') return `(closure) ${name || 'anonymous'}`;
    if (type === 'synthetic') return name || '(synthetic)';
    return TYPE_LABELS[type] ?? `(${type})`;
  }

  private indexEdgesByNode(): Uint32Array {
    const firstEdge = new Uint32Array(this.nodeCount + 1);
    let edge = 0;
    for (let node = 0; node < this.nodeCount; node++) {
      firstEdge[node] = edge;
      edge += this.nodeField(node, this.edgeCountField);
    }
    firstEdge[this.nodeCount] = edge;
    const edgesInFile = this.edges.length / this.edgeFieldCount;
    if (edge !== edgesInFile) {
      throw new Error(`heap snapshot is inconsistent: nodes declare ${edge} edges, but the file has ${edgesInFile}`);
    }
    return firstEdge;
  }
}

const TYPE_LABELS: Record<string, string> = {
  array: '(array)',
  hidden: '(system)',
  code: '(compiled code)',
  number: '(number)',
  'heap number': '(number)',
};

function objectLabel(name: string): string {
  if (name.startsWith('system / ')) return `(${name.slice('system / '.length)})`;
  return name.replace(/\s*\/\s*$/, '') || '(object)';
}
