import type { Request, Response } from 'express';
import { makePayload, newId } from '../lib/payload';
import type { Scenario } from './scenario';

/** A price quote that we keep fresh while the client is watching it. */
export class QuoteSubscription {
  refreshes = 0;

  constructor(
    readonly subscriptionId: string,
    readonly lastQuote: string,
  ) {}

  refresh(): void {
    this.refreshes++;
  }
}

const REFRESH_EVERY_MS = 5_000;

// LEAKY: the interval is never cleared. An active timer is a GC root, its callback
// closes over `subscription`, so the subscription (and its data) can never be collected,
// long after the client has gone away.
function leaky(_req: Request, res: Response): void {
  const subscription = new QuoteSubscription(newId(), makePayload());
  setInterval(() => subscription.refresh(), REFRESH_EVERY_MS);
  res.json({ subscriptionId: subscription.subscriptionId });
}

// FIXED: stop the timer when the client goes away. No timer, no closure, no leak.
function fixed(_req: Request, res: Response): void {
  const subscription = new QuoteSubscription(newId(), makePayload());
  const timer = setInterval(() => subscription.refresh(), REFRESH_EVERY_MS);
  res.on('close', () => clearInterval(timer));
  res.json({ subscriptionId: subscription.subscriptionId });
}

export const forgottenTimer: Scenario = {
  name: 'timer',
  title: 'Forgotten timer holding a closure',
  leakedClass: 'QuoteSubscription',
  leaky,
  fixed,
};
