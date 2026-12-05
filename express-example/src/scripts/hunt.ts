/**
 * Runs the whole three-snapshot method against one leaky endpoint and prints the suspects.
 *
 *   npm run hunt                 (defaults to the event-listener leak)
 *   npm run hunt -- cache
 *   npm run hunt -- timer
 *
 * The snapshots are kept in snapshots/, so you can open them in Chrome DevTools afterwards.
 */
import { resolve } from 'node:path';
import { findScenario, scenarios } from '../leaks';
import { analyze, printAnalysis } from './analyze-snapshots';
import { hit, serverSnapshot, sleep, startServer } from './harness';

const TRIGGER_REQUESTS = 300;
// The background noise keeps its last 400 records at one per 50 ms, so it turns over in 20 s.
const SETTLE_MS = 25_000;

async function main() {
  const name = process.argv[2] ?? 'listener';
  const scenario = findScenario(name);
  if (!scenario) {
    console.error(`unknown scenario "${name}". Pick one of: ${scenarios.map((s) => s.name).join(', ')}`);
    process.exit(1);
  }

  const dir = resolve('snapshots', `hunt-${scenario.name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const server = await startServer({ SNAPSHOT_DIR: dir });
  try {
    console.log(`Hunting: ${scenario.title}\n`);

    console.log('1. Warm up: call every endpoint once, so start-up allocations are done.');
    for (const s of scenarios) {
      await hit(server.baseUrl, `/leaky/${s.name}`, 5);
      await hit(server.baseUrl, `/fixed/${s.name}`, 5);
    }
    await sleep(1_000);
    const s1 = await serverSnapshot(server.baseUrl, '1-baseline');
    console.log('   GC + snapshot 1 (baseline)');

    console.log(`2. Trigger the suspect: ${TRIGGER_REQUESTS} requests to /leaky/${scenario.name}, spread over ~15 s like real traffic.`);
    await hit(server.baseUrl, `/leaky/${scenario.name}`, TRIGGER_REQUESTS, 1, 50);
    const s2 = await serverSnapshot(server.baseUrl, '2-after-trigger');
    console.log('   GC + snapshot 2');

    console.log(`3. Wait ${SETTLE_MS / 1000} s while background work replaces its temporary data.`);
    await sleep(SETTLE_MS);
    const s3 = await serverSnapshot(server.baseUrl, '3-settled');
    console.log('   GC + snapshot 3\n');

    console.log('4. Compare: allocated between 1 and 2, and still alive in 3.\n');
    printAnalysis(analyze(s1, s2, s3));
    console.log(`\nExpected culprit: ${scenario.leakedClass}`);
    console.log(`Snapshots saved in ${dir}`);
  } finally {
    await server.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
