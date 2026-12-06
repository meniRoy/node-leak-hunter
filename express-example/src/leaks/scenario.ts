import type { RequestHandler } from 'express';

export interface Scenario {
  name: string;
  title: string;
  leakedClass: string;
  leaky: RequestHandler;
  fixed: RequestHandler;
}
