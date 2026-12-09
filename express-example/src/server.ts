import express from 'express';
import { scenarios } from './leaks';
import { startBackgroundNoise } from './lib/background-noise';
import { forceGc, heapUsedBytes, takeHeapSnapshot } from './lib/heap';

const port = Number(process.env.PORT ?? 3000);
const snapshotDir = process.env.SNAPSHOT_DIR ?? 'snapshots';
const withNoise = process.env.NOISE !== '0';

const app = express();

app.get('/', (_req, res) => {
  res.json({
    scenarios: scenarios.map((s) => ({
      title: s.title,
      leaky: `/leaky/${s.name}`,
      fixed: `/fixed/${s.name}`,
    })),
    debug: ['GET /debug/memory', 'POST /debug/snapshot?label=<name>'],
  });
});

for (const scenario of scenarios) {
  app.get(`/leaky/${scenario.name}`, scenario.leaky);
  app.get(`/fixed/${scenario.name}`, scenario.fixed);
}

// Debug endpoints. Handy for a demo; never expose anything like this in production.
app.get('/debug/memory', (_req, res) => {
  const gcRan = forceGc();
  res.json({ heapUsedBytes: heapUsedBytes(), gcRan });
});

app.post('/debug/snapshot', (req, res) => {
  const label = String(req.query.label ?? `snapshot-${Date.now()}`).replace(/[^\w.-]/g, '_');
  const file = takeHeapSnapshot(snapshotDir, label);
  res.json({ file });
});

if (withNoise) startBackgroundNoise();

app.listen(port, () => {
  const gcNote = globalThis.gc ? '' : ' (start with --expose-gc for accurate /debug/memory numbers)';
  console.log(`listening on http://localhost:${port}${gcNote}`);
});
