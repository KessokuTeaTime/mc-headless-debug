export type ConflictClassification = 'pass' | 'fail' | 'inconclusive';

export interface ConflictMinimum {
  members: string[];
  minimal: boolean;
  trials: number;
  inconclusive: string[][];
}

/**
 * Reduce a known-failing, ordered set while retaining the same failure.
 *
 * The known results for the complete input and the empty set do not consume the
 * trial budget. A result is only certified as minimal after every one-member
 * deletion from the returned set has been classified as passing.
 */
export async function minimizeConflict(
  names: string[],
  classify: (subset: string[]) => Promise<ConflictClassification>,
  budget: number,
): Promise<ConflictMinimum> {
  if (names.length === 0) {
    return { members: [], minimal: true, trials: 0, inconclusive: [] };
  }

  const limit =
    budget === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(budget) && budget > 0
        ? Math.floor(budget)
        : 0;
  const cache = new Map<string, ConflictClassification>();
  const inconclusive: string[][] = [];
  let trials = 0;
  let current = names.slice();

  const keyOf = (candidate: string[]): string => JSON.stringify(candidate);
  cache.set(keyOf([]), 'pass');
  cache.set(keyOf(current), 'fail');

  const evaluate = async (candidate: string[]): Promise<ConflictClassification | undefined> => {
    const key = keyOf(candidate);
    const known = cache.get(key);
    if (known !== undefined) return known;
    if (trials >= limit) return undefined;

    trials += 1;
    const result = await classify(candidate);
    cache.set(key, result);
    if (result === 'inconclusive') inconclusive.push(candidate.slice());
    return result;
  };

  const isCertified = (candidate: string[]): boolean => {
    for (let index = 0; index < candidate.length; index += 1) {
      const deletion = candidate.slice(0, index).concat(candidate.slice(index + 1));
      if (cache.get(keyOf(deletion)) !== 'pass') return false;
    }
    return true;
  };

  const result = (minimal: boolean): ConflictMinimum => ({
    members: current.slice(),
    minimal,
    trials,
    inconclusive: inconclusive.map((candidate) => candidate.slice()),
  });

  while (true) {
    let reduced = false;
    let chunkCount = 2;

    // Try proper multi-member chunks before individual deletions. Testing both
    // chunks and their complements lets non-monotone failures make progress
    // without exploring the powerset.
    while (current.length >= 4) {
      const maximumChunkCount = Math.floor(current.length / 2);
      const count = Math.min(chunkCount, maximumChunkCount);
      const baseSize = Math.floor(current.length / count);
      const largerChunks = current.length % count;
      const ranges: Array<readonly [number, number]> = [];
      let start = 0;

      for (let index = 0; index < count; index += 1) {
        const end = start + baseSize + (index < largerChunks ? 1 : 0);
        ranges.push([start, end]);
        start = end;
      }

      for (const mode of ['chunk', 'complement'] as const) {
        for (const [from, to] of ranges) {
          const candidate =
            mode === 'chunk' ? current.slice(from, to) : current.slice(0, from).concat(current.slice(to));
          const classification = await evaluate(candidate);
          if (classification === undefined) return result(isCertified(current));
          if (classification === 'fail') {
            current = candidate;
            reduced = true;
            break;
          }
        }
        if (reduced) break;
      }

      if (reduced || count === maximumChunkCount) break;
      chunkCount = Math.min(maximumChunkCount, count * 2);
    }

    if (reduced) continue;

    let everyDeletionPassed = true;
    for (let index = 0; index < current.length; index += 1) {
      const candidate = current.slice(0, index).concat(current.slice(index + 1));
      const classification = await evaluate(candidate);
      if (classification === undefined) return result(isCertified(current));
      if (classification === 'fail') {
        current = candidate;
        reduced = true;
        break;
      }
      if (classification === 'inconclusive') everyDeletionPassed = false;
    }

    if (reduced) continue;
    return result(everyDeletionPassed);
  }
}
