import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';

export const limits = z.strictObject({
  launches: z.int().min(0).max(80).default(6),
  parallel: z.int().min(1).max(8).default(1),
  events: z.int().min(0).max(10000).default(200),
  timeoutMs: z.int().positive().max(86400000).default(1800000),
});
export class InquiryBudget {
  static scope = new AsyncLocalStorage<InquiryBudget>();
  readonly start = performance.now();
  readonly used = { launches: 0, events: 0 };
  exhausted: string | undefined;
  constructor(readonly max: z.output<typeof limits>) {}
  check() {
    if (performance.now() - this.start >= this.max.timeoutMs) this.exhausted = 'timeoutMs';
    if (this.exhausted) throw new Error(`Budget exhausted: ${this.exhausted}`);
  }
  take(kind: 'launches' | 'events', count = 1) {
    this.check();
    if (this.used[kind] + count > this.max[kind]) {
      this.exhausted = kind;
      this.check();
    }
    this.used[kind] += count;
  }
}
export const inquiry = () => InquiryBudget.scope.getStore();
