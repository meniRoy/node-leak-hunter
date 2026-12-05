import type { RequestHandler } from 'express';

/** One kind of leak, in two versions: the leaky one and the fixed one. */
export interface Scenario {
  /** URL segment: /leaky/<name> and /fixed/<name> */
  name: string;
  title: string;
  /** The class that piles up in heap snapshots when the leaky version runs. */
  leakedClass: string;
  leaky: RequestHandler;
  fixed: RequestHandler;
}
