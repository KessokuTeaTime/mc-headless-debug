import { afterEach, expect, it, vi } from 'vitest';
import type * as iteration from './iteration.js';
import { IterationPool } from './iteration-pool.js';
import { fits, service } from './service.js';

const { launch, stop } = vi.hoisted(() => ({ launch: vi.fn(), stop: vi.fn() }));
vi.mock('./iteration.js', async original => ({
  ...await original<typeof iteration>(),
  IterationSlot: class {
    session?: string;
    async execute() {
      await launch();
      this.session = 'active';
      return { passed: true };
    }
    async close() { await stop(); }
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('accounts for busy and idle games alongside leased capacity and waits through disposal', async () => {
  vi.useFakeTimers();
  const pool = new IterationPool('/broker');
  const max = { jvms: 3, containers: 2, memoryMiB: 8192 };
  const lease = { jvms: 1, containers: 0, memoryMiB: 2048 };
  const admit = (cost: typeof max) => fits(max, [lease, ...pool.costs()], cost);
  const start = Promise.withResolvers<void>();
  launch.mockReturnValueOnce(start.promise);
  const warm = pool.dispatch({ action: 'warm', config: '/a', idleSeconds: 2 }, admit);
  vi.advanceTimersByTime(5000);
  pool.expire();
  expect(stop).not.toHaveBeenCalled();
  await expect(pool.dispatch({ action: 'run', config: '/a', scenario: '/s' }, admit)).rejects.toThrow('busy');
  await expect(pool.dispatch({ action: 'warm', config: '/b' }, admit)).rejects.toThrow('capacity');
  start.resolve();
  await warm;
  await expect(pool.dispatch({ action: 'warm', config: '/b' }, admit)).rejects.toThrow('capacity');
  await pool.dispatch({ action: 'warm', config: '/b', memoryMiB: 2048 }, admit);
  const closing = Promise.withResolvers<void>();
  stop.mockReturnValueOnce(closing.promise);
  vi.advanceTimersByTime(2000);
  pool.expire();
  expect(pool.status().find(entry => entry.project === '/a')?.busy).toBe(true);
  await expect(pool.dispatch({ action: 'warm', config: '/c' }, admit)).rejects.toThrow('capacity');
  closing.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(pool.status().map(entry => entry.project)).toEqual(['/b']);
  await pool.dispatch({ action: 'warm', config: '/c' }, admit);
  await pool.close();
  expect(stop).toHaveBeenCalledTimes(3);
  expect(pool.status()).toEqual([]);
});

it('refunds a failed launch but not failed cleanup', async () => {
  const pool = new IterationPool('/broker');
  const admit = () => !pool.costs().length;
  launch.mockRejectedValueOnce(new Error('launch failed'));
  await expect(pool.dispatch({ action: 'warm', config: '/a' }, admit)).rejects.toThrow('launch failed');
  await pool.dispatch({ action: 'warm', config: '/b' }, admit);
  stop.mockRejectedValueOnce(new Error('still running'));
  await expect(pool.dispatch({ action: 'stop', config: '/b' }, admit)).rejects.toThrow('still running');
  await expect(pool.dispatch({ action: 'warm', config: '/a' }, admit)).rejects.toThrow('capacity');
  await pool.close();
});

it('rejects missing scenarios and builds against an external project before contacting the broker', async () => {
  await expect(service({ action: 'iterate', request: { action: 'run' } })).rejects.toThrow('scenario');
  await expect(service({ action: 'iterate', request: { action: 'warm', project: '.', build: true } })).rejects.toThrow('externally');
});
