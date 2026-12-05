/**
 * Sends traffic to a running server.
 *
 *   npm run load -- /leaky/listener 500
 *   npm run load -- /fixed/listener 500
 *
 * Set TARGET to point at a server that is not on http://localhost:3000.
 */
import { hit } from './harness';

async function main() {
  const [path, countArg = '200'] = process.argv.slice(2);
  if (!path) {
    console.error('usage: npm run load -- <path> [count]   e.g. npm run load -- /leaky/cache 500');
    process.exit(1);
  }
  const target = process.env.TARGET ?? 'http://localhost:3000';
  const count = Number(countArg);

  const started = Date.now();
  await hit(target, path, count);
  console.log(`sent ${count} requests to ${target}${path} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
