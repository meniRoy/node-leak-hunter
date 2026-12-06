'use strict';
/**
 * Writes a heap snapshot in V8's .heapsnapshot format, streaming, so big outputs never become
 * one giant string.
 */
const fs = require('node:fs');

const KEY_ORDER = ['nodes', 'edges', 'trace_function_infos', 'trace_tree', 'samples', 'locations', 'strings'];
const CHUNK = 1 << 16;

/**
 * @param {string} file
 * @param {{ snapshot: object, nodes: ArrayLike<number>, edges: ArrayLike<number>, strings: string[],
 *           trace_function_infos?: ArrayLike<number>, trace_tree?: unknown, samples?: ArrayLike<number>,
 *           locations?: ArrayLike<number> }} data
 */
async function writeHeapSnapshot(file, data) {
  const out = fs.createWriteStream(file);
  const done = new Promise((resolve, reject) => {
    out.on('finish', resolve);
    out.on('error', reject);
  });
  let buffer = '';
  const write = async (text) => {
    buffer += text;
    if (buffer.length >= CHUNK) {
      const ok = out.write(buffer);
      buffer = '';
      if (!ok) await new Promise((resolve) => out.once('drain', resolve));
    }
  };

  await write(`{"snapshot":${JSON.stringify(data.snapshot)}`);
  const meta = data.snapshot.meta;
  for (const key of KEY_ORDER) {
    const value = key === 'trace_tree' ? data.trace_tree ?? [] : data[key] ?? [];
    await write(`,\n"${key}":`);
    if (key === 'strings') {
      await write('[');
      for (let i = 0; i < value.length; i++) await write((i ? ',\n' : '') + JSON.stringify(value[i]));
      await write(']');
    } else if (key === 'trace_tree') {
      await write(JSON.stringify(value));
    } else {
      // one record per line, like V8 writes it
      const perLine = key === 'nodes' ? meta.node_fields.length : key === 'edges' ? meta.edge_fields.length
        : key === 'trace_function_infos' ? meta.trace_function_info_fields?.length || 6
        : key === 'locations' ? meta.location_fields?.length || 4 : 2;
      await write('[');
      let line = '';
      for (let i = 0; i < value.length; i++) {
        line += (i === 0 ? '' : i % perLine === 0 ? ',\n' : ',') + value[i];
        if (line.length > CHUNK) { await write(line); line = ''; }
      }
      await write(line + ']');
    }
  }
  await write('}\n');
  out.end(buffer);
  await done;
}

module.exports = { writeHeapSnapshot };
