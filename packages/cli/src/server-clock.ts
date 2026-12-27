const GAME_TIME_MODULUS = 2_147_483_647;
const POLL_INTERVAL_MS = 10;

export interface DedicatedExecutionResult {
  tick: number;
  ticksPaused: boolean;
}

export type DedicatedCommandExecutor = (
  command: string,
  timeoutMs: number
) => Promise<string[]>;

type Mutation = 'pause' | 'resume' | 'step';

function remainingTime(deadline: number, operation: string): number {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) {
    throw new Error(`Dedicated execution ${operation} timed out`);
  }
  return remaining;
}

function parseGameTime(lines: string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = /^The (?:game )?time is (-?\d+)(?: tick\(s\))?\.?$/i.exec(lines[index]!);
    if (!match) continue;
    const tick = Number(match[1]);
    if (Number.isSafeInteger(tick) && tick >= 0 && tick < GAME_TIME_MODULUS) return tick;
  }
  throw new Error('Dedicated server did not return a canonical game time');
}

function parseFrozen(lines: string[]): boolean {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (/^The game is frozen\.?$/i.test(line)) return true;
    if (/^The game is (?:running normally|running, but .+|sprinting)\.?$/i.test(line)) return false;
  }
  throw new Error('Dedicated server did not return its tick state');
}

function scopeForMutation(value: unknown): 'all' | 'ticks' {
  const scope = value ?? 'all';
  if (scope === 'all' || scope === 'ticks') return scope;
  if (scope === 'frames') {
    throw new Error('Dedicated servers do not have render frames');
  }
  throw new Error('Execution scope must be all, ticks, or frames');
}

function stepCount(value: unknown): number {
  const count = value ?? 1;
  if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > 10000) {
    throw new Error('Execution step count must be an integer from 1 to 10000');
  }
  return count as number;
}

function stepScope(value: unknown): void {
  const scope = value ?? 'ticks';
  if (scope === 'ticks') return;
  if (scope === 'frames') throw new Error('Dedicated servers do not have render frames');
  if (scope === 'all') throw new Error('Dedicated server steps require ticks scope');
  throw new Error('Execution scope must be ticks or frames');
}

function elapsedTicks(start: number, current: number): number {
  return (current - start + GAME_TIME_MODULUS) % GAME_TIME_MODULUS;
}

async function delay(deadline: number, operation: string): Promise<void> {
  const wait = Math.min(POLL_INTERVAL_MS, remainingTime(deadline, operation));
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, wait);
  timer.unref();
  await promise;
}

/** Controls the vanilla dedicated-server tick manager and reports only observed clocks. */
export class DedicatedServerClock {
  private mutation: Mutation | undefined;

  public constructor(private readonly execute: DedicatedCommandExecutor) {}

  public async status(timeoutMs: number): Promise<DedicatedExecutionResult> {
    const deadline = this.deadline(timeoutMs);
    return await this.readStatus(deadline, 'status');
  }

  public async pause(
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<DedicatedExecutionResult> {
    scopeForMutation(params.scope);
    return await this.mutate('pause', async (deadline) => {
      if (!(await this.readFrozen(deadline, 'pause'))) {
        await this.command('tick freeze', deadline, 'pause');
      }
      const result = await this.readStatus(deadline, 'pause');
      if (!result.ticksPaused) throw new Error('Dedicated server did not freeze its ticks');
      return result;
    }, timeoutMs);
  }

  public async resume(
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<DedicatedExecutionResult> {
    scopeForMutation(params.scope);
    return await this.mutate('resume', async (deadline) => {
      if (await this.readFrozen(deadline, 'resume')) {
        await this.command('tick unfreeze', deadline, 'resume');
      }
      const result = await this.readStatus(deadline, 'resume');
      if (result.ticksPaused) throw new Error('Dedicated server did not resume its ticks');
      return result;
    }, timeoutMs);
  }

  public async step(
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<DedicatedExecutionResult> {
    stepScope(params.scope);
    const count = stepCount(params.count);
    return await this.mutate('step', async (deadline) => {
      const initial = await this.readStatus(deadline, 'step');
      if (!initial.ticksPaused) {
        throw new Error('Dedicated server ticks must be paused before stepping');
      }
      await this.command(`tick step ${count}`, deadline, 'step');

      for (;;) {
        const tick = await this.readTick(deadline, 'step');
        const elapsed = elapsedTicks(initial.tick, tick);
        if (elapsed > count) {
          throw new Error(
            `Dedicated server game time moved by ${elapsed} ticks while stepping ${count}; `
            + 'the clock rolled back or another command changed it'
          );
        }
        if (!(await this.readFrozen(deadline, 'step'))) {
          throw new Error('Dedicated server ticks resumed while stepping');
        }
        if (elapsed === count) {
          const confirmedTick = await this.readTick(deadline, 'step');
          if (confirmedTick !== tick) {
            const confirmedElapsed = elapsedTicks(initial.tick, confirmedTick);
            if (confirmedElapsed > count) {
              throw new Error(
                `Dedicated server game time moved by ${confirmedElapsed} ticks while stepping ${count}; `
                + 'the clock rolled back or another command changed it'
              );
            }
            continue;
          }
          return { tick, ticksPaused: true };
        }
        await delay(deadline, 'step');
      }
    }, timeoutMs);
  }

  private deadline(timeoutMs: number): number {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Dedicated execution timeout must be a positive integer');
    }
    return performance.now() + timeoutMs;
  }

  private async mutate(
    mutation: Mutation,
    operation: (deadline: number) => Promise<DedicatedExecutionResult>,
    timeoutMs: number
  ): Promise<DedicatedExecutionResult> {
    if (this.mutation) {
      throw new Error(`Dedicated execution ${this.mutation} is already in progress`);
    }
    this.mutation = mutation;
    try {
      return await operation(this.deadline(timeoutMs));
    } finally {
      this.mutation = undefined;
    }
  }

  private async command(command: string, deadline: number, operation: string): Promise<string[]> {
    return await this.execute(command, remainingTime(deadline, operation));
  }

  private async readTick(deadline: number, operation: string): Promise<number> {
    return parseGameTime(await this.command('time query gametime', deadline, operation));
  }

  private async readFrozen(deadline: number, operation: string): Promise<boolean> {
    return parseFrozen(await this.command('tick query', deadline, operation));
  }

  private async readStatus(deadline: number, operation: string): Promise<DedicatedExecutionResult> {
    const tick = await this.readTick(deadline, operation);
    const ticksPaused = await this.readFrozen(deadline, operation);
    return { tick, ticksPaused };
  }
}
