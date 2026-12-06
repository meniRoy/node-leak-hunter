'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');

/** Starts the fixture server with the inspector on a free port. */
function startFixture() {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', path.join(__dirname, 'fixtures', 'leaky-server.js')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let inspectUrl, port;
    const timer = setTimeout(() => reject(new Error('fixture did not start')), 10_000);
    const ready = () => {
      if (!inspectUrl || !port) return;
      clearTimeout(timer);
      resolve({
        inspectUrl,
        inspectPort: Number(new URL(inspectUrl).port),
        baseUrl: `http://127.0.0.1:${port}`,
        stop: () => new Promise((done) => { child.once('exit', done); child.kill(); }),
      });
    };
    child.stderr.on('data', (chunk) => {
      const m = /Debugger listening on (ws:\/\/\S+)/.exec(chunk.toString());
      if (m) { inspectUrl = m[1]; ready(); }
    });
    child.stdout.on('data', (chunk) => {
      const m = /listening (\d+)/.exec(chunk.toString());
      if (m) { port = m[1]; ready(); }
    });
    child.once('exit', (code) => reject(new Error(`fixture exited with ${code}`)));
  });
}

/** Checks a parsed snapshot is internally consistent, the way DevTools needs it to be. */
function assertValidSnapshot(raw) {
  const meta = raw.snapshot.meta;
  const nf = meta.node_fields.length;
  const ef = meta.edge_fields.length;
  assert.equal(raw.nodes.length, raw.snapshot.node_count * nf, 'node_count matches nodes');
  assert.equal(raw.edges.length, raw.snapshot.edge_count * ef, 'edge_count matches edges');
  const ec = meta.node_fields.indexOf('edge_count');
  const nameAt = meta.node_fields.indexOf('name');
  let edges = 0;
  for (let i = 0; i < raw.nodes.length; i += nf) {
    edges += raw.nodes[i + ec];
    assert.ok(raw.nodes[i + nameAt] < raw.strings.length, 'node name is a valid string index');
  }
  assert.equal(edges * ef, raw.edges.length, 'edge counts add up');
  const typeAt = meta.edge_fields.indexOf('type');
  const nameOrIndex = meta.edge_fields.indexOf('name_or_index');
  const toAt = meta.edge_fields.indexOf('to_node');
  const edgeTypes = meta.edge_types[typeAt];
  for (let e = 0; e < raw.edges.length; e += ef) {
    const to = raw.edges[e + toAt];
    assert.ok(to % nf === 0 && to < raw.nodes.length, 'edge points at a node');
    const type = edgeTypes[raw.edges[e + typeAt]];
    if (type !== 'element' && type !== 'hidden') assert.ok(raw.edges[e + nameOrIndex] < raw.strings.length, 'edge name is a valid string index');
  }
  assert.equal(meta.node_types[meta.node_fields.indexOf('type')][raw.nodes[meta.node_fields.indexOf('type')]], 'synthetic', 'first node is the root');
}

const appGroup = (result, label) => result.leaked.groups.find((g) => g.label === label && !g.internal);

module.exports = { startFixture, assertValidSnapshot, appGroup };
