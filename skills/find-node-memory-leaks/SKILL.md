---
name: find-node-memory-leaks
description: Find and fix memory leaks in Node.js applications with the three-snapshot (Snip3) method and the snip3 CLI from node-leak-hunter. Use when a Node.js process's memory keeps growing, it crashes with "JavaScript heap out of memory" or "Reached heap limit", it gets slower over time with longer GC pauses, or it is restarted on a schedule "just in case"; or when the user asks to find a leak, analyze .heapsnapshot files, or check that a fix stopped a leak.
---

# Finding memory leaks in Node.js

A leak in JavaScript is memory that is still **reachable** but no longer needed: something long-lived
(a module-level Map, an event emitter, a timer, a global, a closure) holds a reference, so the garbage
collector has to keep it. You find it by answering two questions: **what** piles up, and **who holds it**.

The method here answers both with three heap snapshots. Follow the steps in order; don't skip step 1.

## Step 1: Prove there is a leak, and find the code path that triggers it

Memory that rises and falls is not a leak. Before hunting, establish that memory **after garbage
collection** keeps growing while one specific action is repeated.

1. Pick the suspect action: an endpoint, a job, a message handler, a page of a CLI. Use what the user
   says, recent changes, and what correlates with growth in their metrics.
2. Measure heap used after a forced GC, before and after repeating the action many times (hundreds):
   ```js
   // node --expose-gc app.js
   global.gc(); const before = process.memoryUsage().heapUsed;
   // ... run the action N times ...
   global.gc(); const after = process.memoryUsage().heapUsed;
   ```
   Or, without code changes: `node --trace-gc app.js` and check that the heap size after each
   Mark-Compact keeps rising under steady load.
3. A leak grows roughly in proportion to N (for example +10 MB per 500 requests). If memory goes back
   down after GC, it's not a leak: stop and say so. Large but stable memory is a sizing question.

If the user can't say which action leaks, run the hunt below with normal traffic as the trigger: the
result still shows what accumulates, and its retainer path usually points at the code.

## Step 2: Take the three snapshots with snip3

The snip3 CLI (package `node-leak-hunter`, needs Node.js 22+) does the snapshots in the right order and
the comparison. Run it from a second terminal while the app runs.

1. Make sure the app runs with the inspector on. Either restart it with `node --inspect app.js`
   (127.0.0.1:9229), or attach to the running process by pid (works on Windows too).
2. Warm up: call the suspect path once or twice first, so one-time allocations (module loading, lazy
   init, caches that fill once, compiled templates) happen before snapshot 1. Use `--warmup`.
3. Run:
   ```bash
   npx github:meniRoy/node-leak-hunter capture --inspect 9229 \
     --warmup "<command that calls the suspect path once>" \
     --trigger "<command that calls it 100-500 times>" \
     --wait 60 --json > snip3-result.json
   ```
   - `--pid <pid>` instead of `--inspect` turns on the inspector of an already running process.
   - The trigger can be any shell command: `npx autocannon -a 300 http://localhost:3000/orders`, a
     `curl` loop, a script that enqueues jobs. It must finish; snip3 waits for it.
   - `--wait` must be longer than the app's request timeouts, cache TTLs, batch and flush intervals.
     60 s is a good default; use more if the app holds data longer.
   - Without `--json` you get a readable report on stdout. The three snapshots and two output files
     are saved in `./snip3-<time>/` (`--dir` to choose): `snip3-leaks.heapsnapshot` (only the leaked
     entries) and `snip3-retainers.heapsnapshot` (the leaked entries plus their retainer chains).
4. If the user already has snapshots (DevTools "Save", `--heapsnapshot-signal`, `v8.writeHeapSnapshot()`),
   compare them instead: `npx github:meniRoy/node-leak-hunter diff s1.heapsnapshot s2.heapsnapshot s3.heapsnapshot --json`.
   All three must come from the same process, in order, with the action run between 1 and 2 and a
   wait between 2 and 3. If you get "different processes" or "order of the files", fix the inputs; don't
   work around it.

Doing it by hand instead (when you can't use the CLI): Chrome DevTools > Memory tab, take snapshot 1,
run the action many times, take snapshot 2, wait a minute, take snapshot 3; select snapshot 3, Summary
view, filter "Objects allocated between Snapshot 1 and Snapshot 2". That's the same set snip3 reports.

## Step 3: Read the result

With `--json`, the important fields are:

- `naive.count`: everything new since snapshot 1 (what a two-snapshot diff shows).
- `leaked.count`: allocated between 1 and 2 **and still alive in 3**. Near zero means the triggered code
  doesn't leak: try another code path, more iterations, or a longer wait.
- `leaked.groups[]`: `{ label, internal, count, selfBytes, example }`, sorted by count with app groups
  first. Ignore groups with `internal: true` (compiled code, interned strings, object shapes held only by
  V8) unless they are huge and keep growing across runs (then suspect run-time code generation:
  `new Function`, `eval`, `vm`, templates compiled per request).
- `example.retainers.hops[]`: the shortest path from one example object up to a GC root. Each hop is
  `{ edge, from }`: "held by the `edge` field/index/variable of a `from` object".

How to find the culprit:

1. **Match counts to iterations.** A group whose count equals the number of trigger calls (or a multiple)
   is the leak: one object leaked per call. Groups of the same size together (`RequestContext` 300,
   `(closure) anonymous` 300, `(Context)` 300) are one leak: an object, the callback holding it, and the
   callback's scope.
2. **Prefer named classes over primitives.** `(string)` and `(array)` with big sizes are usually the
   payload of a leaked object; follow the named class instead.
3. **Walk the retainer path to the first thing the app owns.** Skip framework and runtime internals
   (`(Context)`, `Array`, `Object`, `TimersList`, `Node / ...`) until you reach a name that appears in the
   app's code: a variable, property or module export (`appEvents`, `cache`, `_events in EventEmitter`,
   `_onTimeout in Timeout`). Then grep the code for it.
4. Read what the path means:
   | Path contains | Typical cause | Fix |
   |---|---|---|
   | `_events in EventEmitter`, `listeners` | `emitter.on()` per request/connection, never removed | `off()`/`removeListener` when the request/connection ends (`res.on('close')`), or `once()` |
   | `_onTimeout in Timeout`, `_idleNext in TimersList` | `setInterval`/`setTimeout` never cleared | keep the handle; `clearInterval` on close/shutdown; `unref()` is not a fix |
   | `table in Map`, `Map`/`Set`/object at module level | cache or registry without a size limit or TTL | LRU/TTL bound, delete on completion, or `WeakMap` keyed by the owner |
   | `(Context)` of a long-lived closure | closure capturing a large variable it doesn't need | narrow what the closure captures; null out big locals |
   | `global` / `globalThis` property | accidental global (missing `const`/`let`, `global.x =`) | declare variables; `'use strict'` |
   | Promise, `PromiseReaction` chains | promises that never settle, unbounded queues | timeouts, bounded concurrency |
   | `Node / ...` handles, sockets, streams | resources not closed/destroyed | `destroy()`/`close()` on error paths too |
5. If you need more than the shortest path, open `snip3-retainers.heapsnapshot` in Chrome DevTools
   (Memory tab > Load profile), click a leaked object and read its Retainers pane.
   `snip3-leaks.heapsnapshot` holds only the leaked entries: use it to browse what leaked in the Summary.

## Step 4: Fix and verify

1. Change the code that holds the reference, at the place the retainer path names. Don't "fix" by
   restarting, raising `--max-old-space-size`, or calling `global.gc()`.
2. Verify with the same trigger: rerun Step 1's measurement (growth per N calls should be near zero) and
   rerun `snip3 capture` with the same trigger. The leaked class should be gone from the app groups.
3. If possible, add a regression test: run the action N times in-process and assert the class doesn't
   accumulate:
   ```js
   const { capture } = require('node-leak-hunter');
   const result = await capture({ self: true, trigger: () => runActionNTimes(200), wait: 1000, output: 'none' });
   const leaked = result.leaked.groups.find((g) => g.label === 'RequestContext' && !g.internal);
   assert.ok(!leaked, `RequestContext leaked: ${leaked?.count}`);
   ```

## Mistakes to avoid

- Comparing only two snapshots: the diff is mostly normal work in progress, and the leak hides in it.
- Snapshots from different processes, or after a restart: ids don't match and the comparison is meaningless.
- No wait between snapshot 2 and 3, or a wait shorter than the app's timeouts and TTLs: normal work shows up as suspects.
- Too few trigger calls: with 3 calls, a leak of 3 objects is invisible next to noise. Use 100+.
- Measuring memory without a GC first (`heapUsed` without `global.gc()`, RSS): numbers are mostly noise.
- Blaming V8 internals (`internal: true` groups) or `(string)` totals before checking the named classes.
- Taking snapshots on a busy production instance without warning the user: each snapshot pauses the
  process and can briefly use a lot of extra memory. Prefer staging or a single instance out of the load
  balancer. Never expose the inspector beyond 127.0.0.1.

## Reporting back

Tell the user: what leaks (class and count per trigger call), the retainer path in plain words ("each
request adds a listener to `appEvents` and never removes it; the listener keeps its `RequestContext`
alive"), the fix, and how you verified it (before/after numbers). Include the paths to the two output
files so they can inspect them in DevTools.
