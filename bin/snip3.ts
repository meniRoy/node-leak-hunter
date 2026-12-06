#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { capture } from '../src/capture';
import { formatReport } from '../src/report';
import { diff } from '../src/snip3';
import type { DiffResult, OutputChoice } from '../src/types';

const HELP = `snip3: find memory leaks in Node.js with three heap snapshots

Keeps everything that was allocated between snapshot 1 and snapshot 2 and is still alive in
snapshot 3, and writes it to .heapsnapshot files you can open in Chrome DevTools.

Usage
  snip3 diff <snapshot1> <snapshot2> <snapshot3> [options]
      Compare three snapshots you already took from the same process.

  snip3 capture (--inspect <port|host:port|ws-url> | --pid <pid>) [options]
      Take the three snapshots from a running Node.js process, then compare them.
      Start your app with --inspect, or use --pid to turn on the inspector of a running process.

Output files (written next to snapshot 3, or into --out-dir)
  snip3-leaks.heapsnapshot       only the leaked entries: the Summary shows exactly what leaked
  snip3-retainers.heapsnapshot   the leaked entries plus their retainer chains up to the GC roots:
                                 the Retainers pane shows why each one is still alive

Options for diff and capture
  --output <which>    both (default), leaks, retainers or none
  --no-out            same as --output none: only print the report
  --out-dir <dir>     where to write the output files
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
  snip3 capture --pid 12345 --wait 120 --output leaks

Exit codes: 0 done, 1 error, 2 bad arguments.
`;

const OPTIONS = {
  output: { type: 'string' },
  'no-out': { type: 'boolean' },
  'out-dir': { type: 'string' },
  json: { type: 'boolean' },
  top: { type: 'string' },
  inspect: { type: 'string' },
  pid: { type: 'string' },
  port: { type: 'string' },
  trigger: { type: 'string' },
  warmup: { type: 'string' },
  wait: { type: 'string' },
  dir: { type: 'string' },
} as const;

const OUTPUT_CHOICES: OutputChoice[] = ['both', 'leaks', 'retainers', 'none'];
const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

type ParsedValues = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

class UsageError extends Error {}

function packageVersion(): string {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string };
  return manifest.version;
}

function parse(args: string[]): { values: ParsedValues; positionals: string[] } {
  try {
    return parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function optionalNumber(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new UsageError(`--${name} must be a number`);
  return number;
}

function outputChoice(values: ParsedValues): OutputChoice {
  if (values['no-out']) return 'none';
  const choice = (values.output ?? 'both') as OutputChoice;
  if (!OUTPUT_CHOICES.includes(choice)) throw new UsageError(`--output must be one of: ${OUTPUT_CHOICES.join(', ')}`);
  return choice;
}

function logger(values: ParsedValues): (message: string) => void {
  return values.json ? () => {} : (message) => process.stderr.write(`snip3: ${message}\n`);
}

async function runDiff(values: ParsedValues, positionals: string[]): Promise<DiffResult> {
  if (positionals.length !== 3) throw new UsageError('diff needs exactly three snapshot files: snapshot 1, 2 and 3, in that order');
  logger(values)('reading snapshots');
  const [first, second, third] = positionals;
  return diff(first, second, third, { output: outputChoice(values), outDir: values['out-dir'], top: optionalNumber('top', values.top) });
}

async function runCapture(values: ParsedValues, positionals: string[]): Promise<DiffResult> {
  if (positionals.length > 0) throw new UsageError(`unexpected argument "${positionals[0]}"`);
  if (!values.inspect && !values.pid) throw new UsageError('capture needs --inspect <port|host:port|ws-url> or --pid <pid>');
  const log = logger(values);
  const waitSeconds = optionalNumber('wait', values.wait);
  const result = await capture({
    inspect: values.inspect,
    pid: optionalNumber('pid', values.pid),
    port: optionalNumber('port', values.port),
    trigger: values.trigger,
    warmup: values.warmup,
    wait: waitSeconds === undefined ? undefined : waitSeconds * 1000,
    dir: values.dir,
    output: outputChoice(values),
    outDir: values['out-dir'],
    top: optionalNumber('top', values.top),
    log,
  });
  log(`snapshots saved in ${result.dir}`);
  return result;
}

function isHelp(command: string | undefined): boolean {
  return !command || command === 'help' || command === '--help' || command === '-h';
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (isHelp(command)) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${packageVersion()}\n`);
    return EXIT_OK;
  }
  if (command !== 'diff' && command !== 'capture') throw new UsageError(`unknown command "${command}"`);
  const { values, positionals } = parse(rest);
  const result = command === 'diff' ? await runDiff(values, positionals) : await runCapture(values, positionals);
  process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : `\n${formatReport(result)}\n`);
  return EXIT_OK;
}

function exitCodeFor(error: unknown): number {
  const usage = error instanceof UsageError;
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`snip3: ${message}\n${usage ? 'Run snip3 --help.\n' : ''}`);
  return usage ? EXIT_USAGE : EXIT_ERROR;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.exitCode = exitCodeFor(error);
  },
);
