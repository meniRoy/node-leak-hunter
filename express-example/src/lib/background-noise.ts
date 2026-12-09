import { makePayload, newId } from './payload';

/**
 * Normal background work, like a real server has (metrics, sessions, queue consumers): it
 * allocates objects all the time and keeps the most recent ones for a while. None of it is a
 * leak, but if you compare two heap snapshots taken a few seconds apart, all of it shows up as
 * "new objects". This is the noise that the three-snapshot method filters out.
 */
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

/** Adds a record every `intervalMs` and keeps the last 400, so the whole buffer turns over in 400 x intervalMs. */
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
