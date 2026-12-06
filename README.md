# Node Leak Hunter

**How memory leaks happen in Node.js, how to find them, and how to fix them, with a runnable example that proves every step.**

This repository is a guide plus a small Express server ([`express-example/`](./express-example)) that contains three classic leaks, the fix for each, and scripts that:

- measure each leak and show that its fix keeps memory flat (`npm run verify`)
- find the leaking class automatically with the three-snapshot method described below (`npm run hunt`)

There is also a meetup talk based on this guide, with speaker notes: [`talk/Hunting-Memory-Leaks-in-Nodejs.pptx`](./talk/Hunting-Memory-Leaks-in-Nodejs.pptx). It opens in PowerPoint, Keynote and LibreOffice; for Google Slides, upload it to Google Drive and open it with Google Slides. To just read it on GitHub, open the [PDF copy](./talk/Hunting-Memory-Leaks-in-Nodejs.pdf).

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

**Automated:** `npm run hunt` in the example runs all five steps against one of its leaks and compares the snapshots with [`analyze-snapshots.ts`](./express-example/src/scripts/analyze-snapshots.ts). You can also run the analyzer on three snapshots from your own app: `npm run analyze -- s1.heapsnapshot s2.heapsnapshot s3.heapsnapshot`.

Here is a real run against the event-listener leak (300 requests, with background work running the whole time):

```
Naive diff, snapshot 2 minus snapshot 1: 8499 new objects, 6671 KB
    count       size  constructor
     5870    6483 KB  (string)
      125      85 KB  (native)
      324      17 KB  (array)
      304      17 KB  ActivityRecord      <- background noise
      303      17 KB  (closure) anonymous
      308      12 KB  (Context)
      313      12 KB  Object
      300      12 KB  RequestContext

Three-snapshot diff, also still alive in snapshot 3: 1597 objects, 6076 KB
    count       size  constructor
      679    6024 KB  (string)
      300      16 KB  (closure) anonymous   <- the listener
      300      12 KB  (Context)             <- its closure scope
      300      12 KB  RequestContext        <- what it holds on to
```

The third snapshot removed about 80% of the new objects (8,499 down to 1,597), the background noise disappeared completely, and what remains is three groups of exactly 300 objects, one per request: the listener, its closure scope, and the `RequestContext` it keeps alive.

## Running the Example

Requires Node.js 18 or newer. No database or other services.

```bash
cd express-example
npm install

npm run verify          # every leak grows the heap, every fix stays flat
npm run hunt            # the three-snapshot method, automated (try: npm run hunt -- cache)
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

## License

[MIT](./LICENSE)
