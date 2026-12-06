import type { Request, Response } from 'express';
import { makePayload, newId } from '../lib/payload';
import type { Scenario } from './scenario';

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

function leaky(_req: Request, res: Response): void {
  const subscription = new QuoteSubscription(newId(), makePayload());
  setInterval(() => subscription.refresh(), REFRESH_EVERY_MS);
  res.json({ subscriptionId: subscription.subscriptionId });
}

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
