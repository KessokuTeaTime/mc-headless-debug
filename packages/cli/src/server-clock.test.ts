import { describe, expect, it } from 'vitest';
import { DedicatedServerClock, type DedicatedCommandExecutor } from './server-clock.js';

function clockFixture(options: {
  tick?: number;
  paused?: boolean;
  advance?: number;
} = {}): {
  clock: DedicatedServerClock;
  commands: string[];
  state: { tick: number; paused: boolean };
} {
  const state = {
    tick: options.tick ?? 100,
    paused: options.paused ?? true
  };
  const commands: string[] = [];
  const execute: DedicatedCommandExecutor = async (command) => {
    commands.push(command);
    if (command === 'time query gametime') {
      return [`The game time is ${state.tick} tick(s)`];
    }
    if (command === 'tick query') {
      return [state.paused ? 'The game is frozen' : 'The game is running normally'];
    }
    if (command === 'tick freeze') {
      state.paused = true;
      return ['The game is now frozen'];
    }
    if (command === 'tick unfreeze') {
      state.paused = false;
      return ['The game is now running'];
    }
    if (command.startsWith('tick step ')) {
      const requested = Number(command.slice('tick step '.length));
      const advance = options.advance ?? requested;
      state.tick = (state.tick + advance + 2_147_483_647) % 2_147_483_647;
      return [`Stepping ${requested} tick(s)`];
    }
    throw new Error(`Unexpected command: ${command}`);
  };
  return { clock: new DedicatedServerClock(execute), commands, state };
}

describe('DedicatedServerClock', () => {
  it('reads the canonical server clock and actual tick-manager state', async () => {
    const { clock, state } = clockFixture({ tick: 321, paused: false });

    await expect(clock.status(1_000)).resolves.toEqual({ tick: 321, ticksPaused: false });
    state.paused = true;
    await expect(clock.status(1_000)).resolves.toEqual({ tick: 321, ticksPaused: true });
  });

  it('freezes and unfreezes idempotently while rejecting frame scope', async () => {
    const { clock, commands } = clockFixture({ paused: false });

    await expect(clock.pause({}, 1_000)).resolves.toEqual({ tick: 100, ticksPaused: true });
    await expect(clock.pause({ scope: 'ticks' }, 1_000))
      .resolves.toEqual({ tick: 100, ticksPaused: true });
    expect(commands.filter((command) => command === 'tick freeze')).toHaveLength(1);
    await expect(clock.resume({ scope: 'all' }, 1_000))
      .resolves.toEqual({ tick: 100, ticksPaused: false });
    await expect(clock.resume({ scope: 'frames' }, 1_000))
      .rejects.toThrow('do not have render frames');
  });

  it('confirms exact completed ticks across the canonical game-time modulus', async () => {
    const { clock } = clockFixture({ tick: 2_147_483_646 });

    await expect(clock.step({ scope: 'ticks', count: 2 }, 1_000))
      .resolves.toEqual({ tick: 1, ticksPaused: true });
  });

  it('rejects stepping while running and detects rollback or excess ticks', async () => {
    const running = clockFixture({ paused: false });
    await expect(running.clock.step({ count: 1 }, 1_000))
      .rejects.toThrow('must be paused');

    const rollback = clockFixture({ tick: 100, advance: -1 });
    await expect(rollback.clock.step({ count: 1 }, 1_000))
      .rejects.toThrow('rolled back or another command changed it');
  });

  it('uses a wall-time deadline when stepped ticks remain blocked', async () => {
    const { clock } = clockFixture({ advance: 0 });

    await expect(clock.step({ count: 1 }, 25))
      .rejects.toThrow('execution step timed out');
  });

  it('rejects overlapping execution mutations', async () => {
    let tick = 10;
    let stepped = false;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute: DedicatedCommandExecutor = async (command) => {
      if (command === 'tick query') return ['The game is frozen'];
      if (command === 'tick step 1') {
        stepped = true;
        started.resolve();
        return ['Stepping 1 tick(s)'];
      }
      if (command === 'time query gametime') {
        if (stepped && tick === 10) {
          await release.promise;
          tick = 11;
        }
        return [`The game time is ${tick} tick(s)`];
      }
      throw new Error(`Unexpected command: ${command}`);
    };
    const clock = new DedicatedServerClock(execute);
    const stepping = clock.step({ count: 1 }, 1_000);
    await started.promise;

    await expect(clock.pause({}, 1_000)).rejects.toThrow('step is already in progress');
    release.resolve();
    await expect(stepping).resolves.toEqual({ tick: 11, ticksPaused: true });
  });
});
