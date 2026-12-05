/**
 * Proves every scenario behaves as advertised: the leaky version grows the heap,
 * the fixed version does not.
 *
 *   npm run verify
 *
 * Each run gets a fresh server, warms it up, measures heapUsed after a full GC,
 * sends REQUESTS requests, and measures again. Exits with code 1 if any expectation fails.
 */
import { scenarios } from '../leaks';
import { PAYLOAD_KB } from '../lib/payload';
import { hit, mb, serverHeapUsed, startServer } from './harness';

const REQUESTS = 500;
const WARMUP_REQUESTS = 50;
const MB = 1024 * 1024;

// A leak retains one ~20 KB payload per request, so 500 requests should retain about 10 MB.
// The leaky version must keep at least half of that; the fixed version must stay under 2 MB.
const LEAKY_MIN_GROWTH = 0.5 * REQUESTS * PAYLOAD_KB * 1024;
const FIXED_MAX_GROWTH = 2 * MB;

interface Result {
  scenario: string;
  variant: 'leaky' | 'fixed';
  before: number;
  after: number;
  ok: boolean;
}

async function measure(scenario: string, variant: 'leaky' | 'fixed'): Promise<Result> {
  const server = await startServer({ NOISE: '0' });
  try {
    const path = `/${variant}/${scenario}`;
    await hit(server.baseUrl, path, WARMUP_REQUESTS);
    const before = await serverHeapUsed(server.baseUrl);
    await hit(server.baseUrl, path, REQUESTS);
    const after = await serverHeapUsed(server.baseUrl);
    const growth = after - before;
    const ok = variant === 'leaky' ? growth >= LEAKY_MIN_GROWTH : growth <= FIXED_MAX_GROWTH;
    return { scenario, variant, before, after, ok };
  } finally {
    await server.stop();
  }
}

async function main() {
  console.log(`Sending ${REQUESTS} requests per run (each carries ~${PAYLOAD_KB} KB), measuring heap after full GC.\n`);
  const results: Result[] = [];
  for (const scenario of scenarios) {
    for (const variant of ['leaky', 'fixed'] as const) {
      const result = await measure(scenario.name, variant);
      results.push(result);
      const growth = result.after - result.before;
      const verdict =
        variant === 'leaky'
          ? result.ok ? 'leaks, as expected' : 'FAIL: expected a leak'
          : result.ok ? 'flat, as expected' : 'FAIL: fix does not hold';
      console.log(
        `${scenario.name.padEnd(9)} ${variant.padEnd(6)} ${mb(result.before).padStart(9)} -> ${mb(result.after).padStart(9)}` +
          `   ${(growth >= 0 ? '+' : '') + mb(growth)}`.padEnd(14) +
          `  ${verdict}`,
      );
    }
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length === 0 ? '\nAll scenarios behave as expected.' : `\n${failed.length} check(s) failed.`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
