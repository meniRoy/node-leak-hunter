import { resolve } from 'node:path';
import { capture, formatReport } from 'node-leak-hunter';
import { findScenario, scenarios } from '../leaks';
import { hit, sleep, startServer } from './harness';

const TRIGGER_REQUESTS = 300;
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
      warmup: async () => {
        for (const s of scenarios) {
          await hit(server.baseUrl, `/leaky/${s.name}`, 5);
          await hit(server.baseUrl, `/fixed/${s.name}`, 5);
        }
        await sleep(1_000);
      },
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
