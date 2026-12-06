import type { Request, Response } from 'express';
import { BoundedCache } from '../lib/bounded-cache';
import { makePayload } from '../lib/payload';
import type { Scenario } from './scenario';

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

const MAX_CACHED_REPORTS = 50;
const fixedCache = new BoundedCache<string, UserReport>(MAX_CACHED_REPORTS);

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
