'use strict';
/** Turns a diff result into the text report the CLI prints. */

const n = (v) => v.toLocaleString('en-US');

function bytes(v) {
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function table(groups) {
  const rows = ['      count   self size  constructor'];
  for (const g of groups) rows.push(`  ${n(g.count).padStart(9)}  ${bytes(g.selfBytes).padStart(10)}  ${g.label}`);
  return rows.join('\n');
}

/** @param {any} result from diff() or capture() */
function formatReport(result) {
  const lines = [];
  const top = result.top ?? 15;
  const { naive, leaked } = result;
  lines.push('Snip3: allocated between snapshot 1 and 2, still alive in snapshot 3');
  lines.push('');
  result.snapshots.forEach((s, i) => lines.push(`  snapshot ${i + 1}  ${s.file}  (${n(s.nodes)} entries)`));
  lines.push('');
  lines.push(`  New since snapshot 1 (what a two-snapshot diff shows):  ${n(naive.count).padStart(9)} entries  ${bytes(naive.bytes).padStart(9)}`);
  lines.push(`  ...and still alive in snapshot 3 (the leak suspects):    ${n(leaked.count).padStart(9)} entries  ${bytes(leaked.bytes).padStart(9)}`);
  lines.push('');
  const app = leaked.groups.filter((g) => !g.internal);
  const internal = leaked.groups.filter((g) => g.internal);
  if (leaked.count === 0) {
    lines.push('Nothing allocated between snapshot 1 and 2 survived until snapshot 3: no leak in the code you triggered.');
    lines.push('If memory still grows, trigger the code more times between 1 and 2, or trigger a different code path.');
  } else {
    if (app.length) {
      lines.push(`Held by your app: ${n(leaked.app.count)} entries, ${bytes(leaked.app.bytes)}, grouped by constructor:`);
      lines.push('');
      lines.push(table(app.slice(0, top)));
      if (app.length > top) lines.push(`  ... and ${app.length - top} more groups (--top to show more, --json for all)`);
      lines.push('');
    } else {
      lines.push('Nothing the app holds survived: only V8 internals (below). That is not a leak in your code.');
      lines.push('');
    }
    if (internal.length) {
      lines.push(`Held only by V8 itself: ${n(leaked.internal.count)} entries, ${bytes(leaked.internal.bytes)} (compiled code, interned strings, object shapes).`);
      lines.push('Usually a side effect of running new code, not a leak. Largest:');
      lines.push(table(internal.slice(0, 3)));
      lines.push('');
    }
    const withPaths = app.filter((g) => g.example);
    if (withPaths.length) {
      lines.push('Why they are still alive: the shortest retainer path of one example per group,');
      lines.push('from the object up to the GC root (the same chain DevTools shows under Retainers):');
      for (const g of withPaths) {
        lines.push('');
        lines.push(`  ${g.label}`);
        for (const hop of g.example.retainers.hops) {
          lines.push(hop.from === null ? `    ${hop.label}` : `    <- ${hop.edge} in ${hop.from}`);
        }
        if (g.example.retainers.truncated) lines.push('    <- ...');
      }
      lines.push('');
    }
    if (app.length) {
      lines.push('Look for a count that matches how many times you ran the code (100 requests -> 100 objects),');
      lines.push('then follow its retainer path to the Map, array, listener or timer that holds it.');
    }
  }
  for (const w of result.warnings || []) lines.push(`\nWarning: ${w}`);
  if (result.output) {
    const o = result.output;
    lines.push('');
    lines.push(`Wrote ${o.file}`);
    lines.push(`  ${n(leaked.count)} suspects + ${n(o.retainerNodes)} entries on their retainer paths${o.unreachable ? ` (${n(o.unreachable)} suspects are unreachable)` : ''}.`);
    lines.push('  Open it in Chrome DevTools: Memory tab > Load profile. Retainers shows why each one is alive.');
  }
  return lines.join('\n');
}

module.exports = { formatReport, bytes };
