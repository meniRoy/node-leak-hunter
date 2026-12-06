'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { startFixture, appGroup } = require('./helpers');

const BIN = path.join(__dirname, '..', 'bin', 'snip3.js');
const run = (args) => new Promise((resolve) => {
  execFile(process.execPath, [BIN, ...args], { maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
    resolve({ code: err ? err.code : 0, stdout, stderr });
  });
});

test('capture with a trigger command, then diff the same snapshots', async () => {
  const app = await startFixture();
  try {
    await fetch(`${app.baseUrl}/leak?n=1`).then((r) => r.text());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snip3-cli-'));
    const trigger = `"${process.execPath}" -e "(async()=>{for(let i=0;i<8;i++) await (await fetch('${app.baseUrl}/leak?n=10')).text()})()"`;
    const captured = await run(['capture', '--inspect', String(app.inspectPort), '--trigger', trigger, '--wait', '2', '--dir', dir, '--json']);
    assert.equal(captured.code, 0, captured.stderr);
    const result = JSON.parse(captured.stdout);
    assert.equal(appGroup(result, 'LeakedRequest')?.count, 80);
    assert.ok(fs.existsSync(path.join(dir, 'snip3-leaks.heapsnapshot')));

    const out = path.join(dir, 'again.heapsnapshot');
    const snaps = [1, 2, 3].map((n) => path.join(dir, `snapshot-${n}.heapsnapshot`));
    const diffed = await run(['diff', ...snaps, '--out', out]);
    assert.equal(diffed.code, 0, diffed.stderr);
    assert.match(diffed.stdout, /Held by your app/);
    assert.match(diffed.stdout, /LeakedRequest/);
    assert.match(diffed.stdout, /_events in EventEmitter/);
    assert.ok(fs.existsSync(out));

    const reversed = await run(['diff', snaps[1], snaps[0], snaps[2], '--no-out']);
    assert.equal(reversed.code, 1);
    assert.match(reversed.stderr, /order of the files/);
  } finally {
    await app.stop();
  }
});

test('usage errors exit with code 2', async () => {
  assert.equal((await run(['diff', 'only-one.heapsnapshot'])).code, 2);
  assert.equal((await run(['capture'])).code, 2);
  assert.equal((await run(['explode'])).code, 2);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /snip3 diff/);
});
