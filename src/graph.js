'use strict';
/**
 * A loaded heap snapshot as a graph: field lookups, edge ranges per node, labels.
 */

const STRING_TYPES = new Set(['string', 'concatenated string', 'sliced string']);

class HeapGraph {
  /** @param {any} raw the object returned by readHeapSnapshot */
  constructor(raw) {
    const meta = raw.snapshot.meta;
    this.raw = raw;
    this.meta = meta;
    this.nodes = raw.nodes;
    this.edges = raw.edges;
    this.strings = raw.strings || [];
    this.nodeFields = meta.node_fields.length;
    this.edgeFields = meta.edge_fields.length;
    this.nodeCount = this.nodes.length / this.nodeFields;
    this.rootIndex = (raw.snapshot.root_index || 0) / this.nodeFields;

    const nf = (name) => meta.node_fields.indexOf(name);
    const ef = (name) => meta.edge_fields.indexOf(name);
    this.typeField = nf('type');
    this.nameField = nf('name');
    this.idField = nf('id');
    this.sizeField = nf('self_size');
    this.edgeCountField = nf('edge_count');
    this.edgeTypeField = ef('type');
    this.edgeNameField = ef('name_or_index');
    this.edgeToField = ef('to_node');
    for (const [label, at] of [['type', this.typeField], ['name', this.nameField], ['id', this.idField],
      ['self_size', this.sizeField], ['edge_count', this.edgeCountField], ['edge type', this.edgeTypeField],
      ['edge name_or_index', this.edgeNameField], ['edge to_node', this.edgeToField]]) {
      if (at < 0) throw new Error(`unsupported heap snapshot format: no ${label} field`);
    }
    this.nodeTypes = meta.node_types[this.typeField];
    this.edgeTypes = meta.edge_types[this.edgeTypeField];
    this.weakEdgeType = this.edgeTypes.indexOf('weak');
    this.elementEdgeType = this.edgeTypes.indexOf('element');
    this.hiddenEdgeType = this.edgeTypes.indexOf('hidden');

    if (this.edges) {
      // firstEdge[i] .. firstEdge[i + 1] are node i's outgoing edges (as edge numbers, not array offsets)
      const firstEdge = new Uint32Array(this.nodeCount + 1);
      let e = 0;
      for (let i = 0; i < this.nodeCount; i++) {
        firstEdge[i] = e;
        e += this.nodes[i * this.nodeFields + this.edgeCountField];
      }
      firstEdge[this.nodeCount] = e;
      if (e * this.edgeFields !== this.edges.length) {
        throw new Error(`heap snapshot is inconsistent: nodes declare ${e} edges, but the file has ${this.edges.length / this.edgeFields}`);
      }
      this.firstEdge = firstEdge;
    }
  }

  type(i) { return this.nodeTypes[this.nodes[i * this.nodeFields + this.typeField]]; }
  name(i) { return this.strings[this.nodes[i * this.nodeFields + this.nameField]]; }
  id(i) { return this.nodes[i * this.nodeFields + this.idField]; }
  selfSize(i) { return this.nodes[i * this.nodeFields + this.sizeField]; }

  edgeType(e) { return this.edgeTypes[this.edges[e * this.edgeFields + this.edgeTypeField]]; }
  edgeTarget(e) { return this.edges[e * this.edgeFields + this.edgeToField] / this.nodeFields; }
  edgeName(e) {
    const t = this.edges[e * this.edgeFields + this.edgeTypeField];
    const v = this.edges[e * this.edgeFields + this.edgeNameField];
    if (t === this.elementEdgeType || t === this.hiddenEdgeType) return `[${v}]`;
    return String(this.strings[v]);
  }

  /** The highest object id in the snapshot. V8 hands out ids in increasing order. */
  maxId() {
    let max = 0;
    for (let i = this.idField; i < this.nodes.length; i += this.nodeFields) if (this.nodes[i] > max) max = this.nodes[i];
    return max;
  }

  /** The group name DevTools-style summaries use: the constructor for objects, (string), (array), ... */
  label(i) {
    const type = this.type(i);
    const name = this.name(i) || '';
    if (STRING_TYPES.has(type)) return '(string)';
    if (type === 'object' || type === 'native') {
      if (name.startsWith('system / ')) return `(${name.slice(9)})`;
      return name.replace(/\s*\/\s*$/, '') || '(object)';
    }
    if (type === 'closure') return `(closure) ${name || 'anonymous'}`;
    if (type === 'array') return '(array)';
    if (type === 'hidden') return '(system)';
    if (type === 'code') return '(compiled code)';
    if (type === 'number' || type === 'heap number') return '(number)';
    if (type === 'synthetic') return name || '(synthetic)';
    return `(${type})`;
  }
}

module.exports = { HeapGraph };
