import { eventListener } from './event-listener';
import { forgottenTimer } from './forgotten-timer';
import type { Scenario } from './scenario';
import { unboundedCache } from './unbounded-cache';

export type { Scenario } from './scenario';

export const scenarios: Scenario[] = [unboundedCache, eventListener, forgottenTimer];

export function findScenario(name: string): Scenario | undefined {
  return scenarios.find((s) => s.name === name);
}
