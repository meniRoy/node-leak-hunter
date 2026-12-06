export interface SnapshotMeta {
  node_fields: string[];
  node_types: (string[] | string)[];
  edge_fields: string[];
  edge_types: (string[] | string)[];
  trace_function_info_fields?: string[];
  location_fields?: string[];
  [key: string]: unknown;
}

export interface SnapshotHeader {
  meta: SnapshotMeta;
  node_count: number;
  edge_count: number;
  root_index?: number;
  [key: string]: unknown;
}

export interface HeapSnapshotData {
  snapshot: SnapshotHeader;
  nodes?: ArrayLike<number>;
  edges?: ArrayLike<number>;
  trace_function_infos?: ArrayLike<number>;
  trace_tree?: unknown;
  samples?: ArrayLike<number>;
  locations?: ArrayLike<number>;
  strings?: string[];
}

export interface RetainerHop {
  edge: string | null;
  edgeType?: string;
  from: string | null;
  fromId?: number;
  label?: string;
}

export interface RetainerPath {
  hops: RetainerHop[];
  truncated: boolean;
}

export interface LeakGroup {
  label: string;
  internal: boolean;
  count: number;
  selfBytes: number;
  example?: { id: number; retainers: RetainerPath };
}

export interface CountAndBytes {
  count: number;
  bytes: number;
}

export interface WrittenSnapshot {
  file: string;
  entries: number;
  leakedEntries: number;
  addedEntries: number;
  edges: number;
  unreachable: number;
}

export type OutputChoice = 'both' | 'leaks' | 'retainers' | 'none';

export interface DiffOptions {
  output?: OutputChoice;
  outDir?: string;
  top?: number;
  paths?: number;
}

export interface DiffResult {
  snapshots: { file: string; maxId: number; nodes: number }[];
  idRange: { above: number; upTo: number };
  naive: CountAndBytes;
  leaked: CountAndBytes & { app: CountAndBytes; internal: CountAndBytes; groups: LeakGroup[] };
  top: number;
  warnings: string[];
  outputs: { leaks?: WrittenSnapshot; retainers?: WrittenSnapshot };
}

export type Step = string | (() => unknown);

export interface CaptureOptions extends DiffOptions {
  inspect?: string | number;
  pid?: number;
  port?: number;
  self?: boolean;
  warmup?: Step;
  trigger?: Step;
  wait?: number;
  dir?: string;
  log?: (message: string) => void;
}

export type CaptureResult = DiffResult & { dir: string };
