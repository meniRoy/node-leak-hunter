import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { makePayload, newId } from '../lib/payload';
import type { Scenario } from './scenario';

/**
 * A long-lived, process-wide emitter. In real code this is a config watcher,
 * a message-broker client, a database connection or a WebSocket hub.
 */
export const appEvents = new EventEmitter();

/** Everything a request knows about itself: id, parsed body, user, and so on. */
export class RequestContext {
  constructor(
    readonly requestId: string,
    readonly body: string,
  ) {}
}

// LEAKY: each request subscribes to the shared emitter and never unsubscribes.
// The emitter outlives the request, the listener closes over `context`,
// so every RequestContext stays reachable forever.
// (Node prints a MaxListenersExceededWarning after 10 listeners: a useful hint in real apps.)
function leaky(_req: Request, res: Response): void {
  const context = new RequestContext(newId(), makePayload());
  appEvents.on('config-changed', () => {
    console.log(`request ${context.requestId} saw a config change`);
  });
  res.json({ requestId: context.requestId, listeners: appEvents.listenerCount('config-changed') });
}

// FIXED: the listener's lifetime is tied to the request's.
// When the response closes, the listener is removed and `context` can be collected.
function fixed(_req: Request, res: Response): void {
  const context = new RequestContext(newId(), makePayload());
  const onConfigChanged = () => {
    console.log(`request ${context.requestId} saw a config change`);
  };
  appEvents.on('config-changed', onConfigChanged);
  res.on('close', () => appEvents.off('config-changed', onConfigChanged));
  res.json({ requestId: context.requestId, listeners: appEvents.listenerCount('config-changed') });
}

export const eventListener: Scenario = {
  name: 'listener',
  title: 'Event listener that is never removed',
  leakedClass: 'RequestContext',
  leaky,
  fixed,
};
