import { describe, expect, it, vi } from 'vitest';
import { minimizeConflict, type ConflictClassification } from './conflict.js';

describe('minimizeConflict', () => {
  it('removes unrelated mods while preserving an ordered failing pair', async () => {
    const result = await minimizeConflict(
      ['map', 'alpha', 'cosmetic', 'beta', 'sound'],
      async (members) => (members.includes('alpha') && members.includes('beta') ? 'fail' : 'pass'),
      100,
    );

    expect(result.members).toEqual(['alpha', 'beta']);
    expect(result.minimal).toBe(true);
    expect(result.trials).toBeGreaterThan(0);
    expect(result.inconclusive).toEqual([]);
  });

  it('deterministically selects the first of multiple independent causes', async () => {
    const result = await minimizeConflict(
      ['alpha', 'beta', 'gamma', 'delta'],
      async (members) => {
        const firstCause = members.includes('alpha') && members.includes('beta');
        const secondCause = members.includes('gamma') && members.includes('delta');
        return firstCause || secondCause ? 'fail' : 'pass';
      },
      100,
    );

    expect(result.members).toEqual(['alpha', 'beta']);
    expect(result.minimal).toBe(true);
  });

  it('finds a failing chunk across a non-monotone passing region', async () => {
    const full = ['alpha', 'beta', 'gamma', 'delta'];
    const result = await minimizeConflict(
      full,
      async (members) => {
        const isFull =
          members.length === full.length && members.every((member, index) => member === full[index]);
        const isSeparateFailure = members.length === 2 && members[0] === 'gamma' && members[1] === 'delta';
        return isFull || isSeparateFailure ? 'fail' : 'pass';
      },
      100,
    );

    expect(result.members).toEqual(['gamma', 'delta']);
    expect(result.minimal).toBe(true);
  });

  it('records inconclusive trials without treating them as failures', async () => {
    const result = await minimizeConflict(
      ['alpha', 'noise', 'beta'],
      async (members): Promise<ConflictClassification> => {
        if (members.length === 2 && members[0] === 'alpha' && members[1] === 'beta') {
          return 'inconclusive';
        }
        return 'pass';
      },
      100,
    );

    expect(result.members).toEqual(['alpha', 'noise', 'beta']);
    expect(result.minimal).toBe(false);
    expect(result.inconclusive).toEqual([['alpha', 'beta']]);
  });

  it('honors a zero trial budget', async () => {
    const classify = vi.fn(async (): Promise<ConflictClassification> => 'pass');
    const result = await minimizeConflict(['alpha', 'noise', 'beta'], classify, 0);

    expect(classify).not.toHaveBeenCalled();
    expect(result).toEqual({
      members: ['alpha', 'noise', 'beta'],
      minimal: false,
      trials: 0,
      inconclusive: [],
    });
  });

  it('stops at the hard budget and caches duplicate chunk candidates', async () => {
    const classify = vi.fn(async (_members: string[]): Promise<ConflictClassification> => 'pass');
    const result = await minimizeConflict(['alpha', 'beta', 'gamma', 'delta'], classify, 2);

    expect(classify).toHaveBeenCalledTimes(2);
    expect(classify.mock.calls.map(([members]) => members)).toEqual([
      ['alpha', 'beta'],
      ['gamma', 'delta'],
    ]);
    expect(result.members).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    expect(result.minimal).toBe(false);
    expect(result.trials).toBe(2);
  });

  it('certifies a singleton from the known passing empty set without a trial', async () => {
    const classify = vi.fn(async (): Promise<ConflictClassification> => 'inconclusive');
    const result = await minimizeConflict(['alpha'], classify, 0);

    expect(classify).not.toHaveBeenCalled();
    expect(result).toEqual({ members: ['alpha'], minimal: true, trials: 0, inconclusive: [] });
  });
});
