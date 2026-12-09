import type { Request, Response } from 'express';
import { BoundedCache } from '../lib/bounded-cache';
import { makePayload } from '../lib/payload';
import type { Scenario } from './scenario';

/** An expensive-to-build report that we cache per user. */
export class UserReport {
  constructor(
    readonly userId: string,
    readonly body: string,
    readonly builtAt = Date.now(),
  ) {}
}

function buildReport(userId: string): UserReport {
  return new UserReport(userId, makePayload());
}

// LEAKY: a module-level Map lives as long as the process.
// Every new user adds an entry, and nothing ever removes one.
const leakyCache = new Map<string, UserReport>();

function leaky(req: Request, res: Response): void {
  const userId = String(req.query.user ?? 'anonymous');
  let report = leakyCache.get(userId);
  if (!report) {
    report = buildReport(userId);
    leakyCache.set(userId, report);
  }
  res.json({ userId, cachedReports: leakyCache.size });
}

// FIXED: same cache, but bounded. The least recently used report is evicted
// once the cache is full, so memory use stays flat no matter how many users come by.
const fixedCache = new BoundedCache<string, UserReport>(50);

function fixed(req: Request, res: Response): void {
  const userId = String(req.query.user ?? 'anonymous');
  let report = fixedCache.get(userId);
  if (!report) {
    report = buildReport(userId);
    fixedCache.set(userId, report);
  }
  res.json({ userId, cachedReports: fixedCache.size });
}

export const unboundedCache: Scenario = {
  name: 'cache',
  title: 'Unbounded cache (global variable that only grows)',
  leakedClass: 'UserReport',
  leaky,
  fixed,
};
