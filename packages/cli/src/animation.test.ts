import { expect, it } from 'vitest';
import { animationRequestSchema, clockSchema } from './animation.js';
import { scheduleSchema } from './burst.js';

it('rejects invalid virtual schedules before any input is sent', () => {
  for (const samples of [
    [],
    [{ atMs: 0 }],
    [{ atMs: 1 }, { atMs: 10 }],
    [{ atMs: 0 }, { atMs: 0 }],
    [{ atMs: 0 }, { atMs: 1, key: 290 }],
    [{ atMs: 0 }, { atMs: 3 }, { atMs: 1 }],
    [{ atMs: 0 }, { atMs: 0.5 }],
    [{ atMs: 0, key: 349 }, { atMs: 5 }],
    [{ atMs: 0 }, { atMs: 600001 }],
    Array.from({ length: 66 }, (_, atMs) => ({ atMs })),
  ]) {
    expect(scheduleSchema.safeParse(samples).success).toBe(false);
  }
  const samples = Array.from({ length: 65 }, (_, atMs) => ({ atMs }));
  expect(animationRequestSchema.parse({ action: 'capture', samples })).toEqual({
    action: 'capture',
    samples,
  });
});

it('distinguishes elapsed breakpoints, relative steps and positive rate multipliers', () => {
  for (const value of [
    { action: 'advance', ms: 0 },
    { action: 'advance', ms: 1.5 },
    { action: 'rate', rate: -1 },
    { action: 'rate', rate: 17 },
    { action: 'break', ms: 10 },
    { action: 'break', atMs: 0 },
    { action: 'freeze', rate: 2 },
  ])
    expect(clockSchema.safeParse(value).success).toBe(false);
  expect(clockSchema.parse({ action: 'rate', rate: 0.25 })).toEqual({ action: 'rate', rate: 0.25 });
});
