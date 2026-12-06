import { makePayload, newId } from './payload';

export class ActivityRecord {
  constructor(
    readonly id: string,
    readonly detail: string,
    readonly meta: { source: string; tags: string[] },
    readonly at: number,
  ) {}
}

const SOURCES = ['metrics', 'sessions', 'queue'];
const RECENT_ACTIVITY_LIMIT = 400;
const recentActivity: ActivityRecord[] = [];

export function startBackgroundNoise(intervalMs = 50): NodeJS.Timeout {
  const timer = setInterval(() => {
    const source = SOURCES[recentActivity.length % SOURCES.length];
    recentActivity.push(
      new ActivityRecord(newId(), makePayload(1), { source, tags: [source, `t${Date.now() % 7}`] }, Date.now()),
    );
    if (recentActivity.length > RECENT_ACTIVITY_LIMIT) recentActivity.shift();
  }, intervalMs);
  timer.unref();
  return timer;
}
