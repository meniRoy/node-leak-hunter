import type { DiffResult, LeakGroup, WrittenSnapshot } from './types';

const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;
const TABLE_HEADER = '      count   self size  constructor';
const V8_GROUPS_SHOWN = 3;

const formatCount = (value: number): string => value.toLocaleString('en-US');

export function formatBytes(value: number): string {
  if (value < KB) return `${value} B`;
  if (value < MB) return `${(value / KB).toFixed(1)} KB`;
  if (value < GB) return `${(value / MB).toFixed(1)} MB`;
  return `${(value / GB).toFixed(2)} GB`;
}

function table(groups: LeakGroup[]): string[] {
  return [TABLE_HEADER, ...groups.map((group) => `  ${formatCount(group.count).padStart(9)}  ${formatBytes(group.selfBytes).padStart(10)}  ${group.label}`)];
}

function totalLine(text: string, count: number, bytes: number): string {
  return `  ${text}${formatCount(count).padStart(9)} entries  ${formatBytes(bytes).padStart(9)}`;
}

function header(result: DiffResult): string[] {
  return [
    'Snip3: allocated between snapshot 1 and 2, still alive in snapshot 3',
    '',
    ...result.snapshots.map((snapshot, index) => `  snapshot ${index + 1}  ${snapshot.file}  (${formatCount(snapshot.nodes)} entries)`),
    '',
    totalLine('New since snapshot 1 (what a two-snapshot diff shows):  ', result.naive.count, result.naive.bytes),
    totalLine('...and still alive in snapshot 3 (the leak suspects):    ', result.leaked.count, result.leaked.bytes),
    '',
  ];
}

function nothingLeaked(): string[] {
  return [
    'Nothing allocated between snapshot 1 and 2 survived until snapshot 3: no leak in the code you triggered.',
    'If memory still grows, trigger the code more times between 1 and 2, or trigger a different code path.',
  ];
}

function appSection(result: DiffResult, app: LeakGroup[]): string[] {
  if (app.length === 0) return ['Nothing the app holds survived: only V8 internals (below). That is not a leak in your code.', ''];
  const lines = [`Held by your app: ${formatCount(result.leaked.app.count)} entries, ${formatBytes(result.leaked.app.bytes)}, grouped by constructor:`, ''];
  lines.push(...table(app.slice(0, result.top)));
  if (app.length > result.top) lines.push(`  ... and ${app.length - result.top} more groups (--top to show more, --json for all)`);
  lines.push('');
  return lines;
}

function v8Section(result: DiffResult, internal: LeakGroup[]): string[] {
  if (internal.length === 0) return [];
  return [
    `Held only by V8 itself: ${formatCount(result.leaked.internal.count)} entries, ${formatBytes(result.leaked.internal.bytes)} (compiled code, interned strings, object shapes).`,
    'Usually a side effect of running new code, not a leak. Largest:',
    ...table(internal.slice(0, V8_GROUPS_SHOWN)),
    '',
  ];
}

function pathLines(group: LeakGroup): string[] {
  if (!group.example) return [];
  const { hops, truncated } = group.example.retainers;
  const lines = ['', `  ${group.label}`];
  for (const hop of hops) lines.push(hop.from === null ? `    ${hop.label}` : `    <- ${hop.edge} in ${hop.from}`);
  if (truncated) lines.push('    <- ...');
  return lines;
}

function pathsSection(app: LeakGroup[]): string[] {
  const withPaths = app.filter((group) => group.example);
  if (withPaths.length === 0) return [];
  return [
    'Why they are still alive: the shortest retainer path of one example per group,',
    'from the object up to the GC root (the same chain DevTools shows under Retainers):',
    ...withPaths.flatMap(pathLines),
    '',
  ];
}

function hint(app: LeakGroup[]): string[] {
  if (app.length === 0) return [];
  return [
    'Look for a count that matches how many times you ran the code (100 requests -> 100 objects),',
    'then follow its retainer path to the Map, array, listener or timer that holds it.',
  ];
}

function unreachableNote(written: WrittenSnapshot): string {
  return written.unreachable ? ` (${formatCount(written.unreachable)} suspects are unreachable)` : '';
}

function outputsSection(result: DiffResult): string[] {
  const { leaks, retainers } = result.outputs;
  if (!leaks && !retainers) return [];
  const lines = ['', 'Open in Chrome DevTools: Memory tab > Load profile.'];
  if (leaks) {
    lines.push(`  ${leaks.file}`);
    lines.push(`    only the ${formatCount(leaks.leakedEntries)} suspects: the Summary shows exactly what leaked${unreachableNote(leaks)}`);
  }
  if (retainers) {
    lines.push(`  ${retainers.file}`);
    lines.push(`    the suspects + ${formatCount(retainers.addedEntries)} entries on their retainer paths: Retainers shows why each one is alive`);
  }
  return lines;
}

export function formatReport(result: DiffResult): string {
  const app = result.leaked.groups.filter((group) => !group.internal);
  const internal = result.leaked.groups.filter((group) => group.internal);
  const body = result.leaked.count === 0
    ? nothingLeaked()
    : [...appSection(result, app), ...v8Section(result, internal), ...pathsSection(app), ...hint(app)];
  const warnings = result.warnings.map((warning) => `\nWarning: ${warning}`);
  return [...header(result), ...body, ...warnings, ...outputsSection(result)].join('\n');
}
