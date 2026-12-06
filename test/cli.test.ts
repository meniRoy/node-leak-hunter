import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DiffResult } from '../src/types';
import { appGroup, startFixture, temporaryDirectory } from './helpers';

const CLI = join(__dirname, '..', 'bin', 'snip3.js');

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<CliRun> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

function leakTrigger(baseUrl: string): string {
  const script = `(async()=>{for(let i=0;i<8;i++) await (await fetch('${baseUrl}/leak?n=10')).text()})()`;
  return `"${process.execPath}" -e "${script}"`;
}

test('capture with a trigger command, then diff the same snapshots', async (context) => {
  const app = await startFixture();
  context.after(() => app.stop());
  await (await fetch(`${app.baseUrl}/leak?n=1`)).text();
  const dir = temporaryDirectory(context, 'cli');

  const captured = await runCli(['capture', '--inspect', String(app.inspectPort), '--trigger', leakTrigger(app.baseUrl), '--wait', '2', '--dir', dir, '--json']);
  assert.equal(captured.code, 0, captured.stderr);
  const result = JSON.parse(captured.stdout) as DiffResult;
  assert.equal(appGroup(result, 'LeakedRequest')?.count, 80);
  assert.ok(existsSync(join(dir, 'snip3-leaks.heapsnapshot')));
  assert.ok(existsSync(join(dir, 'snip3-retainers.heapsnapshot')));

  const snapshots = [1, 2, 3].map((number) => join(dir, `snapshot-${number}.heapsnapshot`));
  const outDir = join(dir, 'again');
  const diffed = await runCli(['diff', ...snapshots, '--output', 'leaks', '--out-dir', outDir]);
  assert.equal(diffed.code, 0, diffed.stderr);
  assert.match(diffed.stdout, /Held by your app/);
  assert.match(diffed.stdout, /LeakedRequest/);
  assert.match(diffed.stdout, /_events in EventEmitter/);
  assert.ok(existsSync(join(outDir, 'snip3-leaks.heapsnapshot')));
  assert.ok(!existsSync(join(outDir, 'snip3-retainers.heapsnapshot')));

  const reversed = await runCli(['diff', snapshots[1], snapshots[0], snapshots[2], '--no-out']);
  assert.equal(reversed.code, 1);
  assert.match(reversed.stderr, /order of the files/);
});

test('usage errors exit with code 2', async () => {
  assert.equal((await runCli(['diff', 'only-one.heapsnapshot'])).code, 2);
  assert.equal((await runCli(['capture'])).code, 2);
  assert.equal((await runCli(['explode'])).code, 2);
  assert.equal((await runCli(['diff', 'a', 'b', 'c', '--output', 'everything'])).code, 2);
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /snip3 diff/);
});
