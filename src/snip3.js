'use strict';
/**
 * The Snip3 diff: everything allocated between snapshot 1 and snapshot 2 that is still alive in
 * snapshot 3, written out as its own .heapsnapshot with the retainer chains that keep it alive.
 *
 * How "allocated between 1 and 2" is decided: V8's heap profiler gives every heap entry an id
 * the first time a snapshot sees it, in increasing order, and keeps that id for as long as the
 * entry lives. So, within one process:
 *   id <= max id of snapshot 1                  existed at snapshot 1
 *   max id of 1 < id <= max id of snapshot 2    allocated between 1 and 2 (and alive at 2)
 *   id > max id of snapshot 2                   allocated after snapshot 2
 * This is the same rule Chrome DevTools uses for "Objects allocated between Snapshot 1 and 2".
 * Every kind of heap entry counts: objects, strings, closures, arrays, code, numbers, internals.
 */
const path = require('node:path');
const { readHeapSnapshot } = require('./reader');
const { HeapGraph } = require('./graph');
const { writeHeapSnapshot } = require('./writer');

/** Reads only what is needed for the id boundary (and the naive diff count) of snapshot 1 or 2. */
async function scan(file, minId = -1) {
  const raw = await readHeapSnapshot(file, { keys: ['snapshot', 'nodes'] });
  const g = new HeapGraph({ snapshot: raw.snapshot, nodes: raw.nodes });
  let newCount = 0, newBytes = 0;
  if (minId >= 0) {
    for (let i = 0; i < g.nodeCount; i++) {
      if (g.id(i) > minId) { newCount++; newBytes += g.selfSize(i); }
    }
  }
  return { maxId: g.maxId(), nodeCount: g.nodeCount, newCount, newBytes };
}

/**
 * Shortest paths from the GC root, ignoring weak edges (they don't keep anything alive).
 * Returns, per node, the edge it was first reached through (-1 if unreachable).
 */
function shortestRetainers(g) {
  const parentEdge = new Int32Array(g.nodeCount).fill(-1);
  const seen = new Uint8Array(g.nodeCount);
  const queue = new Uint32Array(g.nodeCount);
  let head = 0, tail = 0;
  const { edges, edgeFields, edgeTypeField, edgeToField, nodeFields, weakEdgeType, firstEdge } = g;
  const root = g.rootIndex;
  seen[root] = 1;
  const visit = (e) => {
    const to = edges[e * edgeFields + edgeToField] / nodeFields;
    if (seen[to]) return;
    seen[to] = 1;
    parentEdge[to] = e;
    queue[tail++] = to;
  };
  const run = () => {
    while (head < tail) {
      const from = queue[head++];
      for (let e = firstEdge[from]; e < firstEdge[from + 1]; e++) {
        if (edges[e * edgeFields + edgeTypeField] !== weakEdgeType) visit(e);
      }
    }
  };
  // Like DevTools: paths from the app's own roots (the global object) win over paths through
  // V8's internal root lists, so a string held by your Map shows the Map, not the string table.
  const internalRoots = [];
  for (let e = firstEdge[root]; e < firstEdge[root + 1]; e++) {
    if (edges[e * edgeFields + edgeTypeField] === weakEdgeType) continue;
    const to = edges[e * edgeFields + edgeToField] / nodeFields;
    if (g.name(to) === '(GC roots)') internalRoots.push(e); else visit(e);
  }
  run();
  for (const e of internalRoots) visit(e);
  run();
  return { parentEdge, sourceOf: (e) => upperBound(firstEdge, e) - 1 };
}

// Roots that only V8 itself uses. Entries reachable only through these are side effects of
// running and compiling code (interned strings, code, caches), not something the app holds.
const INTERNAL_ROOTS = new Set(['(Internalized strings)', '(Startup object cache)', '(Compilation cache)', '(Builtins)',
  '(Read-only roots)', '(Code flusher)', '(Smi roots)', '(Strong root list)', '(Bootstrapper)', '(Relocatable)',
  '(Debug)', '(Extensions)', '(Shared function info table)', '(Unknown)']);
const INTERNAL_TYPES = new Set(['code', 'object shape', 'hidden', 'synthetic']);
// Anything held through these is V8's, too: constants and strings of compiled code, shape data.
const INTERNAL_HOLDERS = new Set(['code', 'object shape']);

/**
 * For each node: is it something the app holds, or V8 bookkeeping? Decided along its shortest
 * retainer path: internal if it is reached through compiled code or an object shape, or only
 * through one of V8's own root lists.
 */
function classify(g, retainers) {
  const cache = new Int8Array(g.nodeCount); // 0 unknown, 1 app, 2 internal
  const viaInternal = (start) => {
    const chain = [];
    let node = start, cat = 0;
    while (true) {
      if (cache[node]) { cat = cache[node]; break; }
      chain.push(node);
      if (INTERNAL_HOLDERS.has(g.type(node))) { cat = 2; break; }
      const e = retainers.parentEdge[node];
      if (e < 0) { cat = 1; break; }
      const from = retainers.sourceOf(e);
      if (from === g.rootIndex) { cat = 1; break; }
      if (g.name(from) === '(GC roots)') { cat = INTERNAL_ROOTS.has(g.name(node)) ? 2 : 1; break; }
      node = from;
    }
    for (const n of chain) cache[n] = cat;
    return cat === 2;
  };
  return (i) => INTERNAL_TYPES.has(g.type(i)) || viaInternal(i);
}

function upperBound(sorted, value) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= value) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** The retainer path of node i, from i up to the root, as DevTools shows it: "x in Foo", ... */
function retainerPath(g, retainers, i, maxHops = 12) {
  const hops = [];
  let node = i;
  let truncated = false;
  while (node !== g.rootIndex) {
    const e = retainers.parentEdge[node];
    if (e < 0) { hops.push({ edge: null, from: null, label: '(unreachable)' }); break; }
    const from = retainers.sourceOf(e);
    if (from === g.rootIndex || g.name(from) === '(GC roots)') break;
    if (hops.length === maxHops) { truncated = true; break; }
    hops.push({ edge: g.edgeName(e), edgeType: g.edgeType(e), from: g.label(from), fromId: g.id(from) });
    node = from;
  }
  return { hops, truncated };
}

/**
 * Builds the filtered snapshot: the root, every leaked node, the nodes on their shortest
 * retainer chains, and every edge between two kept nodes.
 */
function buildFiltered(g, leaked, retainers) {
  const { nodeCount, nodeFields, edgeFields, nodes, edges, firstEdge } = g;
  const kept = new Uint8Array(nodeCount);
  const chainDone = new Uint8Array(nodeCount);
  kept[g.rootIndex] = 1;
  chainDone[g.rootIndex] = 1;
  let unreachable = 0;
  for (const i of leaked) {
    kept[i] = 1;
    let node = i;
    while (!chainDone[node]) {
      chainDone[node] = 1;
      kept[node] = 1;
      const e = retainers.parentEdge[node];
      if (e < 0) { if (node === i) unreachable++; break; }
      node = retainers.sourceOf(e);
    }
  }

  const newIndex = new Int32Array(nodeCount).fill(-1);
  let keptNodes = 0;
  for (let i = 0; i < nodeCount; i++) if (kept[i]) newIndex[i] = keptNodes++;

  // count kept edges per kept node
  const edgeCountOut = new Uint32Array(keptNodes);
  let keptEdges = 0;
  for (let i = 0; i < nodeCount; i++) {
    if (!kept[i]) continue;
    let n = 0;
    for (let e = firstEdge[i]; e < firstEdge[i + 1]; e++) if (kept[edges[e * edgeFields + g.edgeToField] / nodeFields]) n++;
    edgeCountOut[newIndex[i]] = n;
    keptEdges += n;
  }

  // strings: keep only the ones still referenced
  const stringMap = new Map();
  const outStrings = [];
  const mapString = (s) => {
    let m = stringMap.get(s);
    if (m === undefined) { m = outStrings.length; outStrings.push(g.strings[s]); stringMap.set(s, m); }
    return m;
  };
  const stringNodeFields = g.meta.node_types.map((t, f) => (t === 'string' ? f : -1)).filter((f) => f >= 0);

  const outNodes = new Uint32Array(keptNodes * nodeFields);
  const outEdges = new Uint32Array(keptEdges * edgeFields);
  let ne = 0;
  for (let i = 0; i < nodeCount; i++) {
    if (!kept[i]) continue;
    const at = newIndex[i] * nodeFields;
    for (let f = 0; f < nodeFields; f++) outNodes[at + f] = nodes[i * nodeFields + f];
    for (const f of stringNodeFields) outNodes[at + f] = mapString(nodes[i * nodeFields + f]);
    outNodes[at + g.edgeCountField] = edgeCountOut[newIndex[i]];
    for (let e = firstEdge[i]; e < firstEdge[i + 1]; e++) {
      const src = e * edgeFields;
      const to = edges[src + g.edgeToField] / nodeFields;
      if (!kept[to]) continue;
      for (let f = 0; f < edgeFields; f++) outEdges[ne + f] = edges[src + f];
      const type = edges[src + g.edgeTypeField];
      if (type !== g.elementEdgeType && type !== g.hiddenEdgeType) {
        outEdges[ne + g.edgeNameField] = mapString(edges[src + g.edgeNameField]);
      }
      outEdges[ne + g.edgeToField] = newIndex[to] * nodeFields;
      ne += edgeFields;
    }
  }

  // allocation-tracking data: function names point into the strings table
  const raw = g.raw;
  let traceInfos = raw.trace_function_infos || [];
  if (traceInfos.length) {
    const fields = g.meta.trace_function_info_fields || ['function_id', 'name', 'script_name', 'script_id', 'line', 'column'];
    const stringFields = ['name', 'script_name'].map((n) => fields.indexOf(n)).filter((f) => f >= 0);
    traceInfos = Float64Array.from(traceInfos);
    for (let r = 0; r < traceInfos.length; r += fields.length) {
      for (const f of stringFields) traceInfos[r + f] = mapString(traceInfos[r + f]);
    }
  }
  // locations: [node offset, script id, line, column] per entry
  const locFields = (g.meta.location_fields || ['object_index', 'script_id', 'line', 'column']).length;
  const inLoc = raw.locations || [];
  const outLoc = [];
  for (let r = 0; r < inLoc.length; r += locFields) {
    const node = inLoc[r] / nodeFields;
    if (!kept[node]) continue;
    outLoc.push(newIndex[node] * nodeFields);
    for (let f = 1; f < locFields; f++) outLoc.push(inLoc[r + f]);
  }

  const snapshot = { ...raw.snapshot, node_count: keptNodes, edge_count: keptEdges };
  if ('root_index' in snapshot) snapshot.root_index = newIndex[g.rootIndex] * nodeFields;
  return {
    data: {
      snapshot, nodes: outNodes, edges: outEdges, strings: outStrings,
      trace_function_infos: traceInfos, trace_tree: raw.trace_tree || [], samples: raw.samples || [], locations: outLoc,
    },
    keptNodes, keptEdges, unreachable,
  };
}

/**
 * The Snip3 diff.
 * @param {string} file1 snapshot 1 (baseline)
 * @param {string} file2 snapshot 2 (after triggering the suspect code)
 * @param {string} file3 snapshot 3 (after waiting)
 * @param {{ out?: string | false, top?: number, paths?: number }} [options]
 *   out: where to write the leak snapshot (default: snip3-leaks.heapsnapshot next to snapshot 3; false: don't write)
 */
async function diff(file1, file2, file3, options = {}) {
  const s1 = await scan(file1);
  const s2 = await scan(file2, s1.maxId);
  if (s2.maxId <= s1.maxId) {
    throw new Error('snapshot 2 has no entries newer than snapshot 1. Check the order of the files, and that both come from the same process.');
  }
  const g = new HeapGraph(await readHeapSnapshot(file3));
  const max3 = g.maxId();
  const warnings = [];
  if (max3 < s2.maxId) {
    warnings.push('snapshot 3 has no entries newer than snapshot 2. Check that the files are in the right order (1, 2, 3).');
  }

  // stale-id check: if snapshot 3 shares nothing with snapshot 1, they're from different processes
  let shared = 0;
  for (let i = 0; i < g.nodeCount && shared < 1; i++) if (g.id(i) <= s1.maxId && g.type(i) === 'object') shared++;
  if (g.nodeCount > 0 && shared === 0) {
    throw new Error('snapshot 3 has no objects in common with snapshot 1: they come from different processes. Take all three from the same running process.');
  }

  const retainers = shortestRetainers(g);
  const isInternal = classify(g, retainers);
  const leaked = [];
  let leakedBytes = 0;
  const groups = new Map();
  const totals = { app: { count: 0, bytes: 0 }, internal: { count: 0, bytes: 0 } };
  for (let i = 0; i < g.nodeCount; i++) {
    const id = g.id(i);
    if (id <= s1.maxId || id > s2.maxId) continue;
    leaked.push(i);
    const size = g.selfSize(i);
    leakedBytes += size;
    const internal = isInternal(i);
    const label = g.label(i);
    const key = `${internal ? 1 : 0}${label}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { label, internal, count: 0, selfBytes: 0, sample: i }));
    group.count++;
    group.selfBytes += size;
    if (size > g.selfSize(group.sample)) group.sample = i; // the biggest one is the most telling example
    const t = internal ? totals.internal : totals.app;
    t.count++;
    t.bytes += size;
  }

  const sorted = [...groups.values()].sort((a, b) => a.internal - b.internal || b.count - a.count || b.selfBytes - a.selfBytes);
  const top = options.top ?? 15;
  const withPaths = options.paths ?? 5;
  let pathsLeft = withPaths;
  const groupsOut = sorted.map((grp) => {
    const out = { label: grp.label, internal: grp.internal, count: grp.count, selfBytes: grp.selfBytes };
    if (!grp.internal && pathsLeft > 0) {
      pathsLeft--;
      out.example = { id: g.id(grp.sample), retainers: retainerPath(g, retainers, grp.sample) };
    }
    return out;
  });

  const result = {
    snapshots: [
      { file: path.resolve(file1), maxId: s1.maxId, nodes: s1.nodeCount },
      { file: path.resolve(file2), maxId: s2.maxId, nodes: s2.nodeCount },
      { file: path.resolve(file3), maxId: max3, nodes: g.nodeCount },
    ],
    idRange: { above: s1.maxId, upTo: s2.maxId },
    naive: { count: s2.newCount, bytes: s2.newBytes },
    leaked: { count: leaked.length, bytes: leakedBytes, app: totals.app, internal: totals.internal, groups: groupsOut },
    top,
    warnings,
    output: null,
  };

  if (options.out !== false) {
    const out = path.resolve(options.out || path.join(path.dirname(file3), 'snip3-leaks.heapsnapshot'));
    const filtered = buildFiltered(g, leaked, retainers);
    await writeHeapSnapshot(out, filtered.data);
    result.output = {
      file: out,
      nodes: filtered.keptNodes,
      retainerNodes: filtered.keptNodes - leaked.length - 1,
      edges: filtered.keptEdges,
      unreachable: filtered.unreachable,
    };
  }
  return result;
}

module.exports = { diff, scan, shortestRetainers, retainerPath, buildFiltered, classify };
