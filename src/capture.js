'use strict';
/**
 * Takes the three snapshots for you, in the right order, from a running Node.js process
 * (through the inspector protocol) or from the current process.
 *
 *   GC + snapshot 1  ->  trigger the suspect code  ->  GC + snapshot 2  ->  wait  ->  GC + snapshot 3
 *
 * V8 runs a full GC before every heap snapshot; we also ask for an explicit collection first,
 * so weak references and finalizers get a chance to release what they hold.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { diff } = require('./snip3');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Minimal Chrome DevTools Protocol client over WebSocket (Node 22+ has WebSocket built in). */
class RemoteTarget {
  static async connect(url) {
    if (typeof WebSocket !== 'function') throw new Error('this Node.js version has no built-in WebSocket; use Node.js 22 or newer');
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error(`could not connect to the inspector at ${url}`)), { once: true });
    });
    return new RemoteTarget(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    });
    ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('the inspector connection closed (did the process exit?)'));
      this.pending.clear();
    });
  }

  post(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  off(method, fn) {
    this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== fn));
  }

  async close() {
    this.ws.close();
  }
}

/** The current process, through node:inspector. Snapshots include the caller's own objects. */
class LocalTarget {
  static async connect() {
    const inspector = require('node:inspector/promises');
    const session = new inspector.Session();
    session.connect();
    return new LocalTarget(session);
  }

  constructor(session) { this.session = session; }
  post(method, params) { return this.session.post(method, params); }
  on(method, fn) { this.session.on(method, (msg) => fn(msg.params)); }
  off(method) { this.session.removeAllListeners(method); }
  async close() { this.session.disconnect(); }
}

/**
 * Finds the inspector WebSocket URL for a port, "host:port", an http URL or a ws URL.
 * @param {string|number} target
 */
async function resolveInspectorUrl(target) {
  const text = String(target);
  if (/^wss?:\/\//.test(text)) return text;
  let base;
  if (/^https?:\/\//.test(text)) base = text.replace(/\/+$/, '');
  else if (/^\d+$/.test(text)) base = `http://127.0.0.1:${text}`;
  else base = `http://${text}`;
  let list;
  try {
    const res = await fetch(`${base}/json/list`);
    list = await res.json();
  } catch {
    throw new Error(`no Node.js inspector at ${base}. Start the process with --inspect (or --inspect=<port>), or use --pid.`);
  }
  const entry = list.find((t) => t.webSocketDebuggerUrl);
  if (!entry) throw new Error(`the inspector at ${base} has no debuggable target`);
  return entry.webSocketDebuggerUrl;
}

/**
 * Turns on the inspector of a running Node.js process (like sending it SIGUSR1; works on
 * Windows too) and returns its WebSocket URL. The process listens on 127.0.0.1:9229.
 */
async function inspectPid(pid, port = 9229) {
  process._debugProcess(Number(pid));
  for (let i = 0; i < 50; i++) {
    try {
      return await resolveInspectorUrl(port);
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`process ${pid} did not open its inspector on port ${port}`);
}

/** Collects garbage, then streams a heap snapshot to `file`. */
async function takeSnapshot(target, file, gcRounds = 2) {
  for (let i = 0; i < gcRounds; i++) await target.post('HeapProfiler.collectGarbage');
  const out = fs.createWriteStream(file);
  const onChunk = (params) => out.write(params.chunk);
  target.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
  try {
    await target.post('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } finally {
    target.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  return file;
}

/** Runs a shell command, inheriting stdio, and fails if it fails. */
function runCommand(command, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} command failed (${signal || `exit code ${code}`}): ${command}`));
    });
  });
}

async function waitForEnter(message) {
  if (!process.stdin.isTTY) throw new Error('no --trigger given and no terminal to wait in: pass --trigger "<command>"');
  process.stderr.write(message);
  await new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('data', () => { process.stdin.pause(); resolve(); });
  });
}

/**
 * Runs the whole Snip3 method and the diff.
 * @param {object} options
 * @param {string|number} [options.inspect] inspector port, host:port or ws:// URL of the process to hunt in
 * @param {number} [options.pid] process id to hunt in (its inspector gets turned on)
 * @param {boolean} [options.self] hunt in the current process
 * @param {string|(() => unknown)} [options.trigger] command or function that runs the suspect code; omit to press Enter
 * @param {string|(() => unknown)} [options.warmup] runs before snapshot 1, so start-up allocations are done
 * @param {number} [options.wait] milliseconds to wait between snapshot 2 and 3 (default 60 000)
 * @param {string} [options.dir] where the snapshots go (default ./snip3-<time>)
 * @param {string|false} [options.out] the leak snapshot (default <dir>/snip3-leaks.heapsnapshot)
 * @param {number} [options.top] groups in the text report; [options.paths] groups that get an example path
 * @param {(msg: string) => void} [options.log]
 */
async function capture(options = {}) {
  const log = options.log || (() => {});
  const wait = options.wait ?? 60_000;
  const dir = path.resolve(options.dir || `snip3-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(dir, { recursive: true });

  let target;
  if (options.self) target = await LocalTarget.connect();
  else if (options.pid) target = await RemoteTarget.connect(await inspectPid(options.pid, options.port));
  else if (options.inspect !== undefined) target = await RemoteTarget.connect(await resolveInspectorUrl(options.inspect));
  else throw new Error('say which process to hunt in: inspect (port or URL), pid, or self');

  const run = async (step, label) => {
    if (typeof step === 'function') await step();
    else if (typeof step === 'string') await runCommand(step, label);
  };
  const files = [path.join(dir, 'snapshot-1.heapsnapshot'), path.join(dir, 'snapshot-2.heapsnapshot'), path.join(dir, 'snapshot-3.heapsnapshot')];
  try {
    await target.post('HeapProfiler.enable');
    if (options.warmup) {
      log('Warm-up: running the code once, so start-up allocations are done');
      await run(options.warmup, 'warm-up');
    }
    log('GC + snapshot 1 (baseline)');
    await takeSnapshot(target, files[0]);

    if (options.trigger) {
      log('Triggering the suspect code');
      await run(options.trigger, 'trigger');
    } else {
      await waitForEnter('Now use the app: run the code you suspect (send requests, run jobs...). Press Enter when done. ');
    }
    log('GC + snapshot 2');
    await takeSnapshot(target, files[1]);

    log(`Waiting ${Math.round(wait / 1000)} s for temporary data to be released`);
    await sleep(wait);
    log('GC + snapshot 3');
    await takeSnapshot(target, files[2]);
  } finally {
    await target.close();
  }

  log('Comparing: allocated between snapshot 1 and 2, still alive in snapshot 3');
  const result = await diff(files[0], files[1], files[2], {
    out: options.out === false ? false : options.out || path.join(dir, 'snip3-leaks.heapsnapshot'),
    top: options.top,
    paths: options.paths,
  });
  return { ...result, dir };
}

module.exports = { capture, takeSnapshot, resolveInspectorUrl, RemoteTarget, LocalTarget };
