# Node Leak Hunter

**How memory leaks happen in Node.js, how to find them with three heap snapshots, and how to fix them.**

This repository is a guide to memory leaks in Node.js: how V8's garbage collector decides what to keep, what a leak is in those terms, the common causes, and the three-snapshot method (Snip3) for finding one. It comes with:

- **A demo server** ([`express-example/`](./express-example)) with three classic leaks, the fix for each, and scripts that prove both.
- **The snip3 tool**, a command-line tool and library that runs the three-snapshot method against your own app. See [The snip3 tool](#the-snip3-tool) at the end of this page.
- **An AI agent skill** ([`skills/find-node-memory-leaks/SKILL.md`](./skills/find-node-memory-leaks/SKILL.md)) that teaches a coding agent to hunt leaks with this method.
- **A meetup talk** with speaker notes: [`talk/Hunting-Memory-Leaks-in-Nodejs.pptx`](./talk/Hunting-Memory-Leaks-in-Nodejs.pptx). It opens in PowerPoint, Keynote and LibreOffice; for Google Slides, upload it to Google Drive and open it with Google Slides. To just read it on GitHub, open the [PDF copy](./talk/Hunting-Memory-Leaks-in-Nodejs.pdf).

Most of the ideas apply to browser JavaScript too, especially heap snapshot comparison.

> Some concepts are simplified for clarity. See [References](#references) for the full details.

## Contents

- [What is a memory leak?](#what-is-a-memory-leak)
- [Understanding memory leaks in Node.js](#understanding-memory-leaks-in-nodejs)
- [Common causes of memory leaks](#common-causes-of-memory-leaks-in-nodejs)
- [Tips and tricks for debugging leaks](#tips-and-tricks-for-debugging-memory-leaks)
- [Heap snapshot comparison: the Snip3 Hunt method](#heap-snapshot-comparison-the-snip3-hunt-method)
- [Running the example](#running-the-example)
- [Tools](#tools)
- [References](#references)
- [The snip3 tool](#the-snip3-tool)
  - [Three ways to use the Snip3 method](#three-ways-to-use-the-snip3-method)
  - [Quick start](#quick-start)
  - [What the output looks like](#what-the-output-looks-like)
  - [Using snip3 on your app](#using-snip3-on-your-app)
  - [Reading the results](#reading-the-results)
  - [The two output files](#the-two-output-files)
  - [Command reference](#command-reference)
  - [Using it as a library](#using-it-as-a-library)
  - [Limits and safety](#limits-and-safety)
  - [Working on snip3](#working-on-snip3)

## What is a Memory Leak?

A memory leak can be described as:
> "It's like not checking out of a hotel room when you leave. The room remains occupied but unused, preventing other guests from using it until it's freed."

In low-level languages like C, memory leaks occur when allocated memory isn't explicitly released when no longer needed. With garbage collection, invented by John McCarthy for Lisp, this manual memory management is no longer necessary in many modern languages.

### Garbage Collection Basics

The Garbage Collector (GC) is a critical component of modern runtime environments that manages memory automatically. Its primary responsibilities include:

1. **Memory Tracking**: Monitoring objects and their references in the application
2. **Memory Reclamation**: Identifying and collecting unused memory for reuse
3. **Memory Release**: Returning unused memory to the operating system when appropriate

#### How GC Determines What to Collect

The GC uses reachability to determine if an object is still needed:
- An object is considered "reachable" if it can be accessed from root objects through a chain of references
- Root objects typically include global objects, the call stack, and active function closures
- Any object that becomes unreachable (has no references pointing to it) is eligible for collection

For example:
```javascript
let obj = { data: 'some data' }; // obj is reachable
obj = null; // original object becomes unreachable and eligible for GC
```

#### Developer's Role

While the GC handles memory management automatically, developers still play a crucial role in preventing memory leaks by:
- Properly releasing references when objects are no longer needed
- Being mindful of object lifecycles, especially with event listeners
- Avoiding unnecessary references to objects
- Being careful with global variables and caches

A memory leak occurs when the application maintains references to objects that are no longer needed, preventing the GC from collecting them. This leads to gradually increasing memory consumption over time.

## Understanding Memory Leaks in Node.js

Node.js uses V8 as its JavaScript engine, which includes a sophisticated garbage collection system. Understanding how V8's garbage collector works is crucial for preventing and debugging memory leaks.

### V8 Garbage Collector Overview

V8's garbage collector (Orinoco) uses a tracing algorithm to manage memory. Here's how it works:

1. **Root Objects**: The GC starts from a set of root objects, which include:
   - Global objects (`global` in Node.js, `window` in browsers)
   - Local variables in the current call stack
   - Active closures and their variables

2. **Tracing Process**:
   - The GC traces through all references starting from these root objects
   - Any object reachable through this tracing is considered "alive"
   - Unreachable objects are marked as candidates for collection

> **Important**: Any object attached to the global scope (directly or indirectly) will remain alive for the entire application lifetime. Be cautious about adding properties to global objects.

![Reachability: everything the GC can reach from the roots stays alive; the rest is collected](./assets/gc-roots.svg)

### GC Performance and Main Thread Blocking

A critical consideration in garbage collection is its impact on application performance. GC operations can block the main JavaScript thread, potentially causing noticeable pauses in application execution. These pauses can range from milliseconds to seconds depending on heap size and collection type.

To minimize these disruptions while maintaining efficient memory management, V8 implements a generational garbage collection strategy. This approach is based on two key observations:

1. Most objects die young (the "Generational Hypothesis")
2. Different types of objects need different collection frequencies and strategies

#### Generational Collection Strategy

V8's solution uses two distinct garbage collection mechanisms, each optimized for different object lifetimes:

1. **Minor GC (Scavenger)**
   - Focuses on new, short-lived objects
   - Very fast and efficient
   - Runs frequently (multiple times per second)
   - Only scans the young generation
   - Takes microseconds to milliseconds
   - Perfect for temporary objects like request handlers
   ```javascript
   function processRequest(req) {
     const tempData = { ... }  // Created
     doSomething(tempData)     // Used briefly
     return result             // Now eligible for GC
   }
   ```

2. **Major GC (Mark-Compact)**
   - Handles longer-lived objects
   - More thorough but slower
   - Runs less frequently
   - Scans the entire heap
   - Takes milliseconds to seconds in large heaps
   - Deals with persistent objects like:
   ```javascript
   // Long-lived objects example
   const server = new Server()  // Lives for entire program
   const cache = new Cache()    // Lives for entire program
   ```

Objects move through memory spaces as they age:

```
        young generation         |   old generation
                                 |
  nursery     |  intermediate    |
              |                  |
 +--------+   |     +--------+   |     +--------+
 | object |---GC--->| object |---GC--->| object |
 +--------+   |     +--------+   |     +--------+
  New objects |      Survived    |     Long-lived
              |    one GC cycle  |       objects
```

Objects that survive two minor GC cycles are promoted to the old generation, where they're managed by the major GC. This two-tier approach helps balance garbage collection thoroughness with application responsiveness. The fast, frequent minor GC handles most temporary allocations without significant performance impact, while the occasional major GC ensures comprehensive memory cleanup.

> **Note**: V8 continues to improve its GC implementation with features like incremental marking, concurrent marking, and parallel scavenging to reduce main thread blocking. These optimizations are beyond the scope of this guide but have significantly improved GC performance in recent years.

## Common Causes of Memory Leaks in Node.js

Each of these has a leaky and a fixed version in the example, so you can see both side by side.

1. **Event Listeners** ([`event-listener.ts`](./express-example/src/leaks/event-listener.ts))
   - Every listener is a potential memory leak if not properly cleared
   - Listeners retain all referenced objects through closures
   - Even if you're only holding small objects now, future code changes might attach larger objects to them
   ```javascript
   // Always pair listener creation with cleanup
   emitter.on('data', handler);
   emitter.off('data', handler); // Clean up when done
   ```

2. **Global Variables and Caches** ([`unbounded-cache.ts`](./express-example/src/leaks/unbounded-cache.ts))
   - Objects in global scope persist for the entire application lifetime
   - What starts as a small object might grow significantly as other developers add data
   - Avoid storing large objects or using unbounded caches globally: give every cache a size limit or an expiry

3. **Closures and Timers** ([`forgotten-timer.ts`](./express-example/src/leaks/forgotten-timer.ts))
   - Variables in closures remain in memory for the function's entire lifetime
   - An active `setInterval` keeps its callback, and everything that callback closes over, alive until it is cleared
   - Be careful with large objects in long-lived closures; small initial objects can grow as code evolves

> **Best Practice**: Always plan for cleanup when using listeners, global variables, or closures. Remember that today's small memory footprint might grow significantly as the codebase evolves.

## Tips and Tricks for Debugging Memory Leaks

### 1. Using WeakRef for Reference Tracking

A WeakRef holds a "weak" reference to an object, meaning the referenced object can still be garbage collected if there are no other strong references to it. This makes WeakRef ideal for tracking objects for debugging purposes without interfering with normal garbage collection behavior:

```javascript
// Simple memory leak detector using WeakRef
const leakDetector = {
  registry: [],

  // Track an object for potential leaks
  track(obj, name = `obj-${Date.now()}`) {
    this.registry.push({
      name,
      ref: new WeakRef(obj),
      createdAt: Date.now(),
      stack: new Error().stack.split('\n').slice(1, 4).join('\n') // Simplified stack
    });
    return name;
  },

  // Check for potential memory leaks
  check(olderThanSeconds = 60) {
    // Trigger GC if available (requires --expose-gc flag)
    if (global.gc) global.gc();

    console.log(`Checking ${this.registry.length} tracked objects...`);
    const now = Date.now();
    const leaks = [];

    // Filter registry and collect leaks
    this.registry = this.registry.filter(entry => {
      const obj = entry.ref.deref();
      if (!obj) {
        // Object was garbage collected
        return false;
      }

      // Check if it's been around too long
      const ageSeconds = (now - entry.createdAt) / 1000;
      if (ageSeconds > olderThanSeconds) {
        leaks.push({
          name: entry.name,
          age: `${ageSeconds.toFixed(1)}s`,
          stack: entry.stack
        });
      }
      return true;
    });

    // Report leaks
    if (leaks.length > 0) {
      console.log('POTENTIAL LEAKS:');
      console.table(leaks);
    } else {
      console.log('No leaks detected');
    }
  }
};

// Example usage with Express: every request object should be gone a minute later
app.use((req, res, next) => {
  leakDetector.track(req, `req-${req.method}-${req.url}`);
  next();
});

// Check periodically
setInterval(() => leakDetector.check(60), 30000);
```

### 2. FinalizationRegistry for GC Notifications

FinalizationRegistry lets you know when objects are garbage collected:

```javascript
const registry = new FinalizationRegistry((heldValue) => {
  console.log(`Object with ID ${heldValue} was garbage collected`);
});

function createTrackedObject() {
  const obj = { /* ... */ };
  registry.register(obj, "object-123");
  return obj;
}
```

Jest uses the same idea: with `--detectLeaks`, it holds each test environment in a weak reference and fails the run if the environment is never collected.

### 3. Manual GC Triggering for Testing

For debugging purposes, you can manually trigger garbage collection:

```bash
# Start Node.js with GC exposure
node --expose-gc your-script.js
```

```javascript
// In your code
function checkForLeaks() {
  const initialMemory = process.memoryUsage().heapUsed;

  // Force GC
  global.gc();

  const afterGC = process.memoryUsage().heapUsed;
  console.log(`Memory change: ${(afterGC - initialMemory) / 1024 / 1024} MB`);
}
```

This is exactly how the example's `npm run verify` works: force a GC, measure `heapUsed`, send traffic, force a GC, measure again.

### Important Notes

1. **Manual GC Usage**:
   - Only use manual GC triggering in development/testing
   - Never use in production as it can impact performance
   - Useful for creating reproducible test cases

2. **WeakMap and FinalizationRegistry**:
   - Use WeakMap when you need to associate data with objects without preventing GC
   - FinalizationRegistry is great for debugging but don't rely on it for critical functionality
   - Callbacks in FinalizationRegistry may be delayed or batched

## Heap Snapshot Comparison: the Snip3 Hunt Method

Heap dump analysis can show what objects are leaking memory, but it doesn't identify where in the code the issue originates. The biggest challenge in using heap dump comparisons to detect memory leaks is separating useful information from noise.

### The Simple Method

Many guides suggest this basic approach for memory leak detection:

1. Create a snapshot when the application starts
2. Run the application for an extended period
3. Take another snapshot
4. Compare the snapshots to identify the largest leaking objects

### Why the Simple Method Fails

While this method works for simple examples, it often fails in complex, real-world scenarios. Let's understand why.

#### Expectation vs Reality

In simple examples, memory snapshot comparisons look clean and straightforward:
```
Simple Example:
leaked object A: +1000 bytes
Object B: +500 bytes
```

However, in real-world applications, comparisons are overwhelmingly complex:
```
Real World:
... (thousands of entries)
Object A: +1.2MB
Object B: +800KB
Object C -> D -> leaked object E: +2.3MB
... (thousands more entries)
```

This complexity often leaves developers frustrated and reaching for quick fixes, such as automated server restarts through Kubernetes.

#### Understanding Application Memory Lifecycle

To understand why this happens, let's examine how memory is allocated throughout an application's lifecycle:

1. **Initial Allocation**
   - Server allocates memory for core components (database connections, etc.)
   - First GC run reduces memory to essential objects only

2. **Endpoint Operations**
   - New memory allocated for request handling
   - Some objects are temporary (GC collectable)
   - Others are retained for endpoint functionality
   - Small memory leaks may occur

3. **The Comparison Problem**
   - When comparing heap dumps after GC runs, you see:
     - Necessary retained memory
     - Actual memory leaks
     - Various temporary allocations
   - This mixture creates significant noise, making leak detection difficult

![Why two snapshots aren't enough: the diff between snapshot 1 and 2 is mostly normal work in progress, with the leak mixed in](./assets/two-snapshots-problem.svg)

A third snapshot solves most of this.

### The Snip3 Hunt Method: Three Snapshots Instead of Two

**Snip3:** take three heap snapshots, snip away everything that isn't growing, and what's left is your leak.

The third snapshot is what separates the leak from the noise: anything that was only temporarily alive when snapshot 2 was taken is gone by snapshot 3, while a leak is still there.

![Why you need a third snapshot: normal work from between snapshot 1 and 2 is freed while you wait; only the leak is still there at snapshot 3, and memory created after snapshot 2 is not counted](./assets/three-snapshots-solution.svg)

1. **Initial Setup and Noise Reduction**
   - Begin by disabling modules unrelated to the area you're investigating to reduce noise.
   - Start the application and trigger all necessary initialization routines. This ensures all essential objects (e.g., ORM objects, database connections, WebSocket handlers, background workers, etc.) are allocated.

2. **First Heap Dump**
   - Run the garbage collector (GC) to clean up unnecessary objects.
   - Take the first heap dump, which will represent the memory state immediately after initialization.

3. **Targeted Leak Triggering**
   - Focus on a specific area of the system that you suspect is leaking. Trigger this area multiple times to make the leak more noticeable.
   - Run the GC again to clean up temporary allocations, and take the second heap dump.

4. **Third Heap Dump for Noise Reduction**
   - Wait for a minute or more to allow temporary allocations to stabilize.
   - Trigger the GC once more to collect all temporary memory allocated between snapshots 1 and 2.
   - Take a third heap dump.

5. **Comparison for Leak Identification**
   - Look at the objects allocated between snapshot 1 and snapshot 2 that are still alive in snapshot 3.
   - What's left is mostly the leak. A useful clue: look for a count that matches the number of times you triggered the suspect code.

**In Chrome DevTools:** load all three snapshots, select snapshot 3, and in the Summary view choose **Objects allocated between Snapshot 1 and Snapshot 2**. That view shows exactly the objects from step 5.

**Automated:** the snip3 tool in this repo runs all five steps against your own app (`snip3 capture`), or compares three snapshots you already took (`snip3 diff`). See [The snip3 tool](#the-snip3-tool) at the end of this page for how to use it, and the other ways to apply the method. In the demo server, `npm run hunt` does the same against one of its leaks.

Here is a real run against the demo's event-listener leak (300 requests, with background work running the whole time):

```
  New since snapshot 1 (what a two-snapshot diff shows):      9,949 entries     6.7 MB
  ...and still alive in snapshot 3 (the leak suspects):        3,131 entries     6.2 MB

Held by your app: 1,602 entries, 5.9 MB, grouped by constructor:

      count   self size  constructor
        685      5.9 MB  (string)            <- the payloads
        300     16.4 KB  (closure) anonymous <- the listener
        300     11.7 KB  RequestContext      <- what it holds on to
        300     11.7 KB  (Context)           <- the listener's closure scope
          8       256 B  Array
          4      3.5 KB  (array)

Held only by V8 itself: 1,529 entries, 228.3 KB (compiled code, interned strings, object shapes).
```

The third snapshot removed about 70% of the new entries (9,949 down to 3,131), and half of what's left is V8's own bookkeeping, listed separately. The background job's records (`ActivityRecord`) are gone completely. What remains of the app's memory is three groups of exactly 300, one per request: the listener, its closure scope, and the `RequestContext` it keeps alive, plus their payload strings. The other two leaks come out the same way: 300 `UserReport` for the cache, 300 `QuoteSubscription` (with their 300 `Timeout`s) for the timer.

## Running the Example

Requires Node.js 22 or newer. No database or other services.

```bash
cd express-example
npm install

npm run verify          # every leak grows the heap, every fix stays flat
npm run hunt            # snip3 against the listener leak (try: npm run hunt -- cache)
```

`npm run verify` output:

```
cache     leaky     8.7 MB ->   18.9 MB   +10.3 MB     leaks, as expected
cache     fixed     8.6 MB ->    9.1 MB   +0.4 MB      flat, as expected
listener  leaky     8.9 MB ->   19.0 MB   +10.0 MB     leaks, as expected
listener  fixed     7.7 MB ->    8.1 MB   +0.4 MB      flat, as expected
timer     leaky     8.6 MB ->   19.0 MB   +10.4 MB     leaks, as expected
timer     fixed     7.7 MB ->    8.1 MB   +0.5 MB      flat, as expected
```

To explore by hand, start the server and send it traffic from a second terminal:

```bash
npm start                                  # http://localhost:3000, with --inspect and --expose-gc
npm run load -- /leaky/listener 500        # send 500 requests to one endpoint
curl http://localhost:3000/debug/memory    # heapUsed after a full GC
curl -X POST "http://localhost:3000/debug/snapshot?label=one"   # writes snapshots/one.heapsnapshot
```

Open `chrome://inspect` to attach Chrome DevTools to the running server, or load the `.heapsnapshot` files in the DevTools **Memory** tab.

| Endpoint | What it does |
|---|---|
| `GET /leaky/cache`, `GET /fixed/cache` | Caches a report per user, unbounded vs. LRU-bounded |
| `GET /leaky/listener`, `GET /fixed/listener` | Subscribes to a shared event emitter, never vs. on response close |
| `GET /leaky/timer`, `GET /fixed/timer` | Starts a refresh interval, never cleared vs. cleared on response close |
| `GET /debug/memory` | Forces a GC and returns `heapUsed` (demo only) |
| `POST /debug/snapshot?label=` | Forces a GC and writes a heap snapshot (demo only) |

The server also runs a small background job that allocates and discards data all the time, like real servers do. That's the noise in the heap snapshots. Turn it off with `NOISE=0`.

## Tools

- **snip3** (this repo): the three-snapshot method from the command line, with small `.heapsnapshot` files of just the leak for DevTools. See [The snip3 tool](#the-snip3-tool).
- **Chrome DevTools**: start Node with `--inspect`, open `chrome://inspect`, and use the Memory tab for heap snapshots and allocation timelines.
- **`v8.writeHeapSnapshot()`**: write a snapshot from code, as the example's `/debug/snapshot` endpoint does.
- **`--heapsnapshot-near-heap-limit=<n>`**: Node writes snapshots automatically when the heap gets close to its limit, so you can capture a leak right before the process would crash.
- **`--heapsnapshot-signal=<signal>`**: write a snapshot when the process receives a signal (Linux and macOS).
- **`--trace-gc`**: log every garbage collection; a heap that keeps growing after each major GC is a strong hint of a leak.
- **Jest `--detectLeaks` and `--logHeapUsage`**: catch leaks in test suites.
- **[Clinic.js](https://clinicjs.org/) `clinic heapprofiler`**: allocation flame graphs.

## References

- V8 blog: [Trash talk: the Orinoco garbage collector](https://v8.dev/blog/trash-talk)
- V8 blog: [Tracing from JS to the DOM and back again](https://v8.dev/blog/tracing-js-dom)
- Node.js docs: [Tracing garbage collection](https://nodejs.org/en/learn/diagnostics/memory/using-gc-traces)
- MDN: [FinalizationRegistry](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/FinalizationRegistry)
- Jest 22 release notes: [Experimental leak detection](https://jestjs.io/blog/2017/12/18/jest-22#experimental-leak-detection), and the implementation in [jestjs/jest#12973](https://github.com/jestjs/jest/pull/12973)
- [Experiments with the JavaScript garbage collector](https://dev.to/codux/experiments-with-the-javascript-garbage-collector-2ae3) (dev.to)
- Leak hunting in Node.js core: [nodejs/node#53335](https://github.com/nodejs/node/issues/53335), [test-primitive-timer-leak.js](https://github.com/nodejs/node/blob/main/test/parallel/test-primitive-timer-leak.js), [test/common/gc.js](https://github.com/nodejs/node/blob/main/test/common/gc.js)

## The snip3 tool

snip3 runs the [three-snapshot method](#heap-snapshot-comparison-the-snip3-hunt-method) described above against your own app. It takes the three heap snapshots, keeps only what was created while you ran the suspect code and is still alive after a wait, and writes that out as small `.heapsnapshot` files.

### Three ways to use the Snip3 method

You don't need the tool to use the method. There are three ways to do it, and they all find the same leaked objects:

1. **By hand, in Chrome DevTools.** Start your app with `--inspect`, open `chrome://inspect` and go to the **Memory** tab. Take snapshot 1, run the code you suspect many times, take snapshot 2, wait a minute, and take snapshot 3. Then click snapshot 3, and in the **Summary** view change the "All objects" dropdown to **Objects allocated between Snapshot 1 and Snapshot 2**. What's listed is the leak and very little else. This needs nothing but Chrome, and it's a good way to see the method work for the first time.
2. **With snip3.** `snip3 capture` does the same steps for you, in the right order, against a running process: it forces garbage collection before every snapshot, runs your trigger command, waits, and compares. `snip3 diff` does the comparison on three snapshots you already have. Either way you get a report in the terminal and two small `.heapsnapshot` files: one with only the leaked entries, one that also has the chains of objects keeping them alive.
3. **Hand the small file to another tool, or to an AI.** A heap snapshot of a real service is hundreds of megabytes with millions of entries, and almost all of it is normal. snip3's output files hold only what leaked: in the demo's listener run, each snapshot is about 9 MB and the leaks-only file is about 450 KB. `--json` gives the same result as structured data. That makes them practical to feed into a script, a diff tool or an AI assistant and ask it to look for anything unusual: it only has to read the leak, not the whole heap. The [agent skill](./skills/find-node-memory-leaks/SKILL.md) in this repo shows an AI how to do that.

The output files are ordinary heap snapshots, so you can also open them in Chrome DevTools (Memory tab, **Load profile**) to look around, click on objects and check that the method found what you expected.

### Quick start

Requires Node.js 22 or newer, and nothing else at run time. The first `npx` run takes a little longer because npm builds the tool (it's written in TypeScript).

```bash
# 1. Start your app with the inspector on (it listens on 127.0.0.1:9229)
node --inspect server.js

# 2. In another terminal: snapshot, run the suspect code, snapshot, wait, snapshot, compare
npx github:meniRoy/node-leak-hunter capture --inspect 9229 \
  --trigger "npx autocannon -a 2000 http://localhost:3000/orders"
```

Or install it once and use the `snip3` command:

```bash
npm install -g github:meniRoy/node-leak-hunter
snip3 --help
```

### What the output looks like

This is real output from the demo server in this repo (`npm run hunt`, 300 requests to its event-listener leak), shortened:

```
  New since snapshot 1 (what a two-snapshot diff shows):      9,949 entries     6.7 MB
  ...and still alive in snapshot 3 (the leak suspects):        3,131 entries     6.2 MB

Held by your app: 1,602 entries, 5.9 MB, grouped by constructor:

      count   self size  constructor
        685      5.9 MB  (string)
        300     16.4 KB  (closure) anonymous
        300     11.7 KB  RequestContext
        300     11.7 KB  (Context)

Why they are still alive: ...

  RequestContext
    <- context in (Context)
    <- context in (closure) anonymous
    <- [20] in Array
    <- config-changed in Object
    <- _events in EventEmitter
    <- appEvents in Object
    ...
```

300 requests, 300 `RequestContext` objects, each held by a listener on the `appEvents` emitter: that's the leak. The strings are their payloads.

300 requests, 300 `RequestContext` objects, each one held by a listener on the `appEvents` emitter, and the strings are their payloads. The next sections explain how to read this.

### Using snip3 on your app

#### Let snip3 take the snapshots: `snip3 capture`

`capture` connects to your running process through the inspector protocol and does the whole method in the right order:

1. GC, then **snapshot 1** (the baseline)
2. runs your **trigger** command: whatever exercises the code you suspect, like a load test, a script that calls one endpoint, or a job
3. GC, then **snapshot 2**
4. **waits** (60 seconds by default), so requests finish, caches with a TTL expire and other temporary data is released
5. GC, then **snapshot 3**, and the comparison

```bash
snip3 capture --inspect 9229 --trigger "<command that runs the suspect code>" --wait 60
```

- **Which process:** `--inspect` takes a port, `host:port` or a `ws://` URL. If the app is already running without `--inspect`, use `--pid <pid>`: snip3 turns on its inspector, like sending it `SIGUSR1` (this also works on Windows).
- **Warm up first:** if the first call of the code path loads modules, fills caches or compiles templates, pass `--warmup "<command>"` (or call it once yourself) so those one-time allocations land before snapshot 1.
- **No trigger command?** Leave out `--trigger`, and snip3 waits after snapshot 1 for you to use the app by hand (click through the UI, replay requests), then press Enter.
- **Trigger enough times:** 100 or more calls make a leak stand out. A count that matches your number of calls is the strongest clue.
- **Wait long enough:** longer than your request timeouts, cache TTLs and batch intervals. If normal work still shows up in the results, raise `--wait`.

The three snapshots and the two output files are saved in `./snip3-<time>/` (or `--dir`).

#### Compare snapshots you already have: `snip3 diff`

```bash
snip3 diff snapshot-1.heapsnapshot snapshot-2.heapsnapshot snapshot-3.heapsnapshot
```

All three must come from the **same process**, taken in this order, with the suspect code run between 1 and 2 and a wait between 2 and 3. Ways to take them:

- Chrome DevTools: `chrome://inspect`, the Memory tab, **Take snapshot**, then **Save**
- `node --heapsnapshot-signal=SIGUSR2 app.js`, then `kill -USR2 <pid>` for each snapshot (Linux and macOS)
- `require('node:v8').writeHeapSnapshot()` from your own code

V8 runs a full garbage collection before every heap snapshot, so you don't need `--expose-gc`.

#### How it decides what leaked

V8 gives every heap entry an id the first time a snapshot sees it, in increasing order, and keeps that id while the entry lives. So in snapshot 3, an entry whose id is above snapshot 1's highest id and at most snapshot 2's highest id was allocated between snapshot 1 and 2, and survived until snapshot 3. That's the same rule DevTools uses for its "Objects allocated between Snapshot 1 and Snapshot 2" filter. snip3 keeps **every kind of entry** that matches: objects, strings, closures, arrays, compiled code, numbers and V8 internals.

### Reading the results

The report has four parts:

1. **The two totals.** "New since snapshot 1" is what a plain two-snapshot comparison would show you. "Still alive in snapshot 3" is what's left after the wait: the suspects. If the second number is close to zero, the code you triggered doesn't leak.
2. **Held by your app**, grouped by constructor and sorted by count. This is where the leak is. Look for:
   - a **count that matches how many times you ran the code** (300 requests, 300 `RequestContext`): one leaked object per call
   - your own classes, or `(closure)` and `(Context)` groups of the same size: a listener or callback that holds on to its scope
   - `(string)` and `(array)` with a large size but no matching class: data held by something else in the list
3. **Held only by V8 itself**: compiled code, interned strings and object shapes, reached only through V8's own tables. Running new code creates these. They're listed separately because they're rarely the leak; if they keep growing across many runs, you may be generating code at run time (`new Function`, `eval`, a template engine compiling on every request).
4. **Why they are still alive**: the shortest retainer path for one example of each group, from the object up to a GC root. Read it from the top: `RequestContext` is held by `context in (Context)`, which belongs to a `(closure)`, stored at `[20] in Array`, the `config-changed` entry of the `_events` of an `EventEmitter` called `appEvents`. The fix goes where the path ends in your code: remove the listener, bound the cache, clear the timer.

`--json` prints the same result as JSON, for scripts and AI agents.

### The two output files

Every run writes two files next to snapshot 3 (or into `--out-dir`). Open them in Chrome DevTools: open any tab, press F12, go to the **Memory** tab and click **Load profile**.

| File | What's in it | Use it to |
|---|---|---|
| `snip3-leaks.heapsnapshot` | Only the leaked entries, plus the one root node every snapshot needs | See exactly what leaked, and how much, in the Summary view |
| `snip3-retainers.heapsnapshot` | The leaked entries plus every entry on their shortest retainer paths, up to the GC roots | Click a leaked object and read in the **Retainers** pane why it's still alive |

The extra entries in the retainers file are the things that hold on to the leak: the event emitter, its listener arrays, the module that exports it, and so on up to the root. They weren't allocated between snapshot 1 and 2, so they aren't part of the leak, but without them DevTools can't draw the chain. In the demo's listener run, the leaks file has the 3,131 leaked entries and the root; the retainers file adds 1,011 entries on their paths.

In the leaks-only file, a leaked entry whose real holder isn't itself leaked hangs directly off the root, so its Retainers pane shows `[n] in (root)`. Chains between leaked entries are kept, though: a leaked `RequestContext` still shows the leaked closure and scope that hold it.

DevTools' Summary never lists some of V8's own bookkeeping entries (mostly `(system)`), and how many it hides depends on how they're connected. So the Summary total can differ a little from snip3's count: in the demo run, DevTools' own "Objects allocated between Snapshot 1 and Snapshot 2" filter on snapshot 3 shows 2,845 entries, the leaks file shows 2,973, and snip3 counts 3,131. Your app's classes come out the same in all three (300 `RequestContext` in each).

Only want one? Use `--output leaks` or `--output retainers`. `--no-out` writes neither and only prints the report.

### Command reference

```
snip3 diff <snapshot1> <snapshot2> <snapshot3> [options]
snip3 capture (--inspect <port|host:port|ws-url> | --pid <pid>) [options]

  --output <which>  both (default), leaks, retainers or none
  --no-out          same as --output none: only print the report
  --out-dir <dir>   where to write the output files (default: next to snapshot 3)
  --json            print the result as JSON
  --top <n>         how many groups to list (default 15)

capture only:
  --trigger <cmd>   shell command that runs the suspect code between snapshot 1 and 2
  --warmup <cmd>    shell command to run once before snapshot 1
  --wait <seconds>  pause between snapshot 2 and 3 (default 60)
  --dir <dir>       where to save the snapshots (default ./snip3-<time>)
  --port <port>     inspector port to use with --pid (default 9229)
```

Exit codes: 0 done, 1 error, 2 bad arguments.

### Using it as a library

```js
const { capture, diff, formatReport } = require('node-leak-hunter');

// against a running process, with the trigger as a function
const result = await capture({
  inspect: 9229,
  trigger: async () => { for (let i = 0; i < 300; i++) await fetch('http://localhost:3000/watch'); },
  wait: 30_000,
});
console.log(formatReport(result));

// or in a test, against the current process
const inProcess = await capture({ self: true, trigger: () => runSuspectCode(), wait: 1_000, output: 'none' });
const suspects = inProcess.leaked.groups.filter((g) => !g.internal);

// or on snapshots you already have
const fromFiles = await diff('s1.heapsnapshot', 's2.heapsnapshot', 's3.heapsnapshot', { output: 'leaks', outDir: 'out' });
console.log(fromFiles.outputs.leaks?.file);
```

It's written in TypeScript, so the types come with it (`import { capture, type CaptureOptions } from 'node-leak-hunter'`). The demo server's [`hunt`](./express-example/src/scripts/hunt.ts) script uses the library this way.

### Limits and safety

- **One process.** All three snapshots must come from the same running process: after a restart, ids start over. Worker threads have their own heaps and aren't included.
- **Snapshots pause the app.** Taking a heap snapshot stops the process for a moment (about a second per few hundred MB) and can temporarily use extra memory. Prefer staging or a single instance taken out of the load balancer.
- **Memory for the comparison.** snip3 reads snapshots as a stream, so files bigger than 512 MB work, but it needs roughly the size of snapshot 3 in free memory.
- **The inspector is powerful.** Anyone who can reach it can run code in your process. Keep it on `127.0.0.1` (the default), and turn it off afterwards.
- **Retained sizes in the output files are partial.** DevTools recalculates them from the smaller graph, so they're lower than in the full heap. Counts and self sizes are exact; for full retained sizes, open snapshot 3 itself and use the "Objects allocated between Snapshot 1 and Snapshot 2" filter.

### Working on snip3

The tool is TypeScript: the code is in [`src/`](./src), the command in [`bin/`](./bin) and the tests in [`test/`](./test). `npm install` builds it into `dist/` (git ignores that folder), and so does installing it from GitHub.

```bash
npm install      # installs TypeScript and builds dist/
npm test         # builds, then runs the tests (they start a small leaky server and hunt in it)
```

## License

[MIT](./LICENSE)
