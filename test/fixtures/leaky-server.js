'use strict';
// A small HTTP server for the tests: one endpoint leaks (a listener per request on a long-lived
// emitter), one does the same work without leaking, and background work churns memory all the
// time, like a real server. Start it with --inspect=127.0.0.1:0.
const http = require('node:http');
const { EventEmitter } = require('node:events');

class LeakedRequest {
  constructor(id) {
    this.id = id;
    this.body = `request ${id} `.repeat(20);
  }
}
class TemporaryWork {
  constructor(id) {
    this.id = id;
    this.buffer = new Array(50).fill(id);
  }
}
class NoiseRecord {
  constructor(id) {
    this.id = id;
    this.text = `noise ${id}`;
  }
}

const configChanges = new EventEmitter();
configChanges.setMaxListeners(0);

// background work: keeps the last 100 records, one every 10 ms, so it turns over in 1 s
const recent = [];
let noiseId = 0;
setInterval(() => {
  recent.push(new NoiseRecord(noiseId++));
  if (recent.length > 100) recent.shift();
}, 10);

let nextId = 0;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const n = Number(url.searchParams.get('n') || 1);
  for (let i = 0; i < n; i++) {
    const work = new TemporaryWork(nextId); // garbage as soon as the request ends
    const ctx = new LeakedRequest(nextId++);
    const onChange = () => ctx.id + work.id;
    if (url.pathname === '/leak') {
      configChanges.on('change', onChange); // never removed: ctx and work live forever
    } else {
      configChanges.on('change', onChange);
      configChanges.off('change', onChange); // the fix
    }
  }
  res.end('ok');
});
server.listen(0, '127.0.0.1', () => console.log(`listening ${server.address().port}`));
