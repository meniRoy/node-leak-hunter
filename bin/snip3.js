#!/usr/bin/env node
'use strict';
const { parseArgs } = require('node:util');
const { diff } = require('../src/snip3');
const { capture } = require('../src/capture');
const { formatReport } = require('../src/report');

const HELP = `snip3: find memory leaks in Node.js with three heap snapshots

Keeps everything that was allocated between snapshot 1 and snapshot 2 and is still alive in
snapshot 3, and writes it, with the retainer chains that keep it alive, to a .heapsnapshot
file you can open in Chrome DevTools.

Usage
  snip3 diff <snapshot1> <snapshot2> <snapshot3> [options]
      Compare three snapshots you already took from the same process.

  snip3 capture (--inspect <port|host:port|ws-url> | --pid <pid>) [options]
      Take the three snapshots from a running Node.js process, then compare them.
      Start your app with --inspect, or use --pid to turn on the inspector of a running process.

Options for diff and capture
  --out <file>        where to write the leak snapshot
                      (default: snip3-leaks.heapsnapshot next to snapshot 3)
  --no-out            don't write it, just print the report
  --json              print the result as JSON (for scripts and AI agents)
  --top <n>           how many groups to list (default 15)

Options for capture
  --trigger <cmd>     shell command that runs the suspect code between snapshot 1 and 2,
                      for example a load test. Without it, snip3 waits for you to press Enter.
  --warmup <cmd>      shell command to run once before snapshot 1 (start-up allocations)
  --wait <seconds>    pause between snapshot 2 and 3 (default 60): long enough for requests,
                      caches with a TTL and other temporary data to be released
  --dir <dir>         where to save the snapshots (default ./snip3-<time>)
  --port <port>       inspector port to use with --pid (default 9229)

Examples
  snip3 diff s1.heapsnapshot s2.heapsnapshot s3.heapsnapshot
  node --inspect server.js &
  snip3 capture --inspect 9229 --trigger "npx autocannon -a 2000 http://localhost:3000/orders" --wait 60
  snip3 capture --pid 12345 --wait 120

Exit codes: 0 done, 1 error, 2 bad arguments.
`;

async function main(argv) {
  const command = argv[0];
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${require('../package.json').version}\n`);
    return 0;
  }
  if (command !== 'diff' && command !== 'capture') {
    process.stderr.write(`unknown command "${command}". Run snip3 --help.\n`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        out: { type: 'string' },
        'no-out': { type: 'boolean' },
        json: { type: 'boolean' },
        top: { type: 'string' },
        inspect: { type: 'string' },
        pid: { type: 'string' },
        port: { type: 'string' },
        trigger: { type: 'string' },
        warmup: { type: 'string' },
        wait: { type: 'string' },
        dir: { type: 'string' },
      },
    });
  } catch (err) {
    process.stderr.write(`${err.message}\nRun snip3 --help.\n`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  const number = (name, value) => {
    if (value === undefined) return undefined;
    const x = Number(value);
    if (!Number.isFinite(x) || x < 0) throw new UsageError(`--${name} must be a number`);
    return x;
  };
  const out = v['no-out'] ? false : v.out;
  const top = number('top', v.top);
  const log = v.json ? () => {} : (msg) => process.stderr.write(`snip3: ${msg}\n`);

  let result;
  if (command === 'diff') {
    if (positionals.length !== 3) throw new UsageError('diff needs exactly three snapshot files: snapshot 1, 2 and 3, in that order');
    log('reading snapshots');
    result = await diff(positionals[0], positionals[1], positionals[2], { out, top });
  } else {
    if (positionals.length) throw new UsageError(`unexpected argument "${positionals[0]}"`);
    if (!v.inspect && !v.pid) throw new UsageError('capture needs --inspect <port|host:port|ws-url> or --pid <pid>');
    const wait = number('wait', v.wait);
    result = await capture({
      inspect: v.inspect,
      pid: v.pid && number('pid', v.pid),
      port: number('port', v.port),
      trigger: v.trigger,
      warmup: v.warmup,
      wait: wait === undefined ? undefined : wait * 1000,
      dir: v.dir,
      out,
      top,
      log,
    });
    log(`snapshots saved in ${result.dir}`);
  }
  process.stdout.write(v.json ? `${JSON.stringify(result, null, 2)}\n` : `\n${formatReport(result)}\n`);
  return 0;
}

class UsageError extends Error {}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    if (err instanceof UsageError) {
      process.stderr.write(`snip3: ${err.message}\nRun snip3 --help.\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(`snip3: ${err.message}\n`);
      process.exitCode = 1;
    }
  },
);
