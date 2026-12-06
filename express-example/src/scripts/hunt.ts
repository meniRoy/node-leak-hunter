/**
 * Runs the Snip3 method against one leaky endpoint with the node-leak-hunter tool, the same way
 * you would run `snip3 capture` against your own app.
 *
 *   npm run hunt                 (defaults to the event-listener leak)
 *   npm run hunt -- cache
 *   npm run hunt -- timer
 *
 * The three snapshots and the leak snapshot (snip3-leaks.heapsnapshot) are kept in snapshots/,
 * so you can open them in Chrome DevTools afterwards. Exits with an error if the leaked class
 * isn't found exactly once per request, so CI checks the method end to end.
 */
import { resolve } from 'node:path';
import { capture, formatReport } from 'node-leak-hunter';
import { findScenario, scenarios } from '../leaks';
import { hit, sleep, startServer } from './harness';

const TRIGGER_REQUESTS = 300;
// The background noise keeps its last 400 records at one per 50 ms, so it turns over in about
// 20 s; 30 s leaves room for timer delays while snapshots are being taken.
const SETTLE_MS = 30_000;

async function main() {
  const name = process.argv[2] ?? 'listener';
  const scenario = findScenario(name);
  if (!scenario) {
    console.error(`unknown scenario "${name}". Pick one of: ${scenarios.map((s) => s.name).join(', ')}`);
    process.exit(1);
  }

  const dir = resolve('snapshots', `hunt-${scenario.name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const server = await startServer({}, { inspect: true });
  try {
    console.log(`Hunting: ${scenario.title}\n`);
    const result = await capture({
      inspect: server.inspectUrl,
      dir,
      // call every endpoint once, so start-up allocations are done before snapshot 1
      warmup: async () => {
        for (const s of scenarios) {
          await hit(server.baseUrl, `/leaky/${s.name}`, 5);
          await hit(server.baseUrl, `/fixed/${s.name}`, 5);
        }
        await sleep(1_000);
      },
      // like real traffic: spread over ~15 s, with the background job running the whole time
      trigger: () => hit(server.baseUrl, `/leaky/${scenario.name}`, TRIGGER_REQUESTS, 1, 50),
      wait: SETTLE_MS,
      log: (msg) => console.log(`  ${msg}`),
    });
    console.log(`\n${formatReport(result)}\n`);

    const found = result.leaked.groups.find((g) => g.label === scenario.leakedClass && !g.internal);
    if (found?.count !== TRIGGER_REQUESTS) {
      console.error(`Expected ${TRIGGER_REQUESTS} x ${scenario.leakedClass}, found ${found?.count ?? 0}.`);
      process.exitCode = 1;
    } else {
      console.log(`Found the culprit: ${TRIGGER_REQUESTS} x ${scenario.leakedClass}, one per request.`);
    }
  } finally {
    await server.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
