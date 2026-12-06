/** node-leak-hunter: find Node.js memory leaks with three heap snapshots (the Snip3 method). */

export interface RetainerHop {
  /** Edge name: a property, [index], or closure variable */
  edge: string | null;
  edgeType?: string;
  /** The holder's group label, or null when the path ends without reaching a root */
  from: string | null;
  fromId?: number;
  label?: string;
}

export interface LeakGroup {
  /** Constructor name, or (string), (closure) name, (array), (compiled code), ... */
  label: string;
  /** true when only V8 itself holds these (compiled code, interned strings, object shapes) */
  internal: boolean;
  count: number;
  selfBytes: number;
  /** One example's shortest retainer path, from the object up to the GC roots */
  example?: { id: number; retainers: { hops: RetainerHop[]; truncated: boolean } };
}

export interface DiffResult {
  snapshots: { file: string; maxId: number; nodes: number }[];
  /** Entries with id in (above, upTo] were allocated between snapshot 1 and 2 */
  idRange: { above: number; upTo: number };
  /** Everything new in snapshot 2: what a two-snapshot comparison shows */
  naive: { count: number; bytes: number };
  /** New in snapshot 2 and still alive in snapshot 3 */
  leaked: {
    count: number;
    bytes: number;
    app: { count: number; bytes: number };
    internal: { count: number; bytes: number };
    groups: LeakGroup[];
  };
  top: number;
  warnings: string[];
  /** The written leak snapshot, or null with out: false */
  output: null | { file: string; nodes: number; retainerNodes: number; edges: number; unreachable: number };
}

export interface DiffOptions {
  /** Where to write the leak snapshot; false to skip. Default: snip3-leaks.heapsnapshot next to snapshot 3 */
  out?: string | false;
  /** How many groups the text report lists (default 15) */
  top?: number;
  /** How many groups get an example retainer path (default 5) */
  paths?: number;
}

export function diff(snapshot1: string, snapshot2: string, snapshot3: string, options?: DiffOptions): Promise<DiffResult>;

type Step = string | (() => unknown);

export interface CaptureOptions extends DiffOptions {
  /** Inspector port, "host:port", http URL or ws:// URL of the process to hunt in */
  inspect?: string | number;
  /** Process id: turns on its inspector (port 9229, or `port`) */
  pid?: number;
  port?: number;
  /** Hunt in the current process (snapshots include the caller's own objects) */
  self?: boolean;
  /** Runs once before snapshot 1: a shell command or a function */
  warmup?: Step;
  /** Runs the suspect code between snapshot 1 and 2: a shell command or a function. Omit to wait for Enter. */
  trigger?: Step;
  /** Milliseconds between snapshot 2 and 3 (default 60000) */
  wait?: number;
  /** Where the snapshots go (default ./snip3-<time>) */
  dir?: string;
  log?: (message: string) => void;
}

export function capture(options: CaptureOptions): Promise<DiffResult & { dir: string }>;

export function formatReport(result: DiffResult): string;

export function readHeapSnapshot(file: string, options?: { keys?: string[]; chunkSize?: number }): Promise<any>;
export function writeHeapSnapshot(file: string, data: any): Promise<void>;
export function takeSnapshot(target: unknown, file: string, gcRounds?: number): Promise<string>;
