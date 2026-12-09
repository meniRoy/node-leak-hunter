/**
 * The three-snapshot comparison, automated.
 *
 *   npm run analyze -- s1.heapsnapshot s2.heapsnapshot s3.heapsnapshot
 *
 * Works on snapshots from any Node.js app, as long as all three come from the same process
 * (V8 keeps an object's snapshot id stable for the life of the process).
 *
 *   new      = objects in snapshot 2 that were not in snapshot 1   (the naive diff)
 *   suspects = new objects that are still alive in snapshot 3       (noise removed)
 */
import { readFileSync } from 'node:fs';

interface HeapSnapshotFile {
  snapshot: { meta: { node_fields: string[]; node_types: [string[], ...unknown[]] } };
  nodes: number[];
  strings: string[];
}

interface ParsedSnapshot {
  ids: Set<number>;
  /** id -> [group label, self size] */
  info: Map<number, [string, number]>;
}

// Node types that are V8 internals rather than your objects.
const INTERNAL_TYPES = new Set(['hidden', 'code', 'synthetic', 'object shape']);
const STRING_TYPES = new Set(['string', 'concatenated string', 'sliced string']);

function groupLabel(type: string, name: string): string {
  if (STRING_TYPES.has(type)) return '(string)';
  if (type === 'object') return name.startsWith('system / ') ? `(${name.slice(9)})` : name;
  if (type === 'closure') return `(closure) ${name || 'anonymous'}`;
  if (type === 'array') return '(array)';
  return `(${type})`;
}

function parse(file: string, keepInfo: boolean): ParsedSnapshot {
  const data = JSON.parse(readFileSync(file, 'utf8')) as HeapSnapshotFile;
  const fields = data.snapshot.meta.node_fields;
  const types = data.snapshot.meta.node_types[0];
  const stride = fields.length;
  const typeAt = fields.indexOf('type');
  const nameAt = fields.indexOf('name');
  const idAt = fields.indexOf('id');
  const sizeAt = fields.indexOf('self_size');

  const ids = new Set<number>();
  const info = new Map<number, [string, number]>();
  for (let i = 0; i < data.nodes.length; i += stride) {
    const type = types[data.nodes[i + typeAt]];
    if (INTERNAL_TYPES.has(type)) continue;
    const id = data.nodes[i + idAt];
    ids.add(id);
    if (keepInfo) info.set(id, [groupLabel(type, data.strings[data.nodes[i + nameAt]]), data.nodes[i + sizeAt]]);
  }
  return { ids, info };
}

export interface Group {
  label: string;
  count: number;
  bytes: number;
}

export interface Analysis {
  newCount: number;
  newBytes: number;
  suspectCount: number;
  suspectBytes: number;
  suspects: Group[];
  /** All new objects, grouped the same way: what the naive two-snapshot diff shows you. */
  naive: Group[];
}

function addTo(groups: Map<string, Group>, label: string, size: number): void {
  const group = groups.get(label) ?? { label, count: 0, bytes: 0 };
  group.count++;
  group.bytes += size;
  groups.set(label, group);
}

const bySize = (groups: Map<string, Group>) => [...groups.values()].sort((a, b) => b.bytes - a.bytes);

export function analyze(file1: string, file2: string, file3: string): Analysis {
  const s1 = parse(file1, false).ids;
  const s2 = parse(file2, true);
  const s3 = parse(file3, false).ids;

  const naive = new Map<string, Group>();
  const suspects = new Map<string, Group>();
  for (const [id, [label, size]] of s2.info) {
    if (s1.has(id)) continue;
    addTo(naive, label, size);
    if (s3.has(id)) addTo(suspects, label, size);
  }
  const sum = (groups: Map<string, Group>, key: 'count' | 'bytes') =>
    [...groups.values()].reduce((n, g) => n + g[key], 0);
  return {
    newCount: sum(naive, 'count'),
    newBytes: sum(naive, 'bytes'),
    suspectCount: sum(suspects, 'count'),
    suspectBytes: sum(suspects, 'bytes'),
    suspects: bySize(suspects),
    naive: bySize(naive),
  };
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(0)} KB`;

function printGroups(title: string, groups: Group[], top: number): void {
  console.log(title);
  console.log('    count       size  constructor');
  for (const g of groups.slice(0, top)) {
    console.log(`  ${String(g.count).padStart(7)}  ${kb(g.bytes).padStart(9)}  ${g.label}`);
  }
  console.log();
}

export function printAnalysis(result: Analysis, top = 8): void {
  printGroups(
    `Naive diff, snapshot 2 minus snapshot 1: ${result.newCount} new objects, ${kb(result.newBytes)}`,
    result.naive,
    top,
  );
  printGroups(
    `Three-snapshot diff, also still alive in snapshot 3: ${result.suspectCount} objects, ${kb(result.suspectBytes)}`,
    result.suspects,
    top,
  );
}

if (require.main === module) {
  const files = process.argv.slice(2);
  if (files.length !== 3) {
    console.error('usage: npm run analyze -- <snapshot1> <snapshot2> <snapshot3>');
    process.exit(1);
  }
  printAnalysis(analyze(files[0], files[1], files[2]));
}
