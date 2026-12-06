import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { makePayload, newId } from '../lib/payload';
import type { Scenario } from './scenario';

export const appEvents = new EventEmitter();

export class RequestContext {
  constructor(
    readonly requestId: string,
    readonly body: string,
  ) {}
}

function leaky(_req: Request, res: Response): void {
  const context = new RequestContext(newId(), makePayload());
  appEvents.on('config-changed', () => {
    console.log(`request ${context.requestId} saw a config change`);
  });
  res.json({ requestId: context.requestId, listeners: appEvents.listenerCount('config-changed') });
}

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
