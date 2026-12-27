import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { focus } from './focus.js';
import { observe } from './interaction.js';
import { readTargetConfig } from './target.js';
import { RpcClient } from './rpc-client.js';

vi.mock('./interaction.js', () => ({ observe: vi.fn() }));
vi.mock('./target.js', () => ({ readTargetConfig: vi.fn() }));
const options = { config: 'project.yaml', session: 'test', target: 'alice' };

it('rejects ambiguous or unsafe scene changes before touching a client', async () => {
  for (const input of [
    { block: 'stone' },
    { cycle: 'K' },
    { cycle: 'K', shots: 2, ticks: 0 },
    { item: 'stone run clear @s' },
    { size: [320, 0] as [number, number] },
  ])
    await expect(focus(options, input)).rejects.toThrow();
  expect(readTargetConfig).not.toHaveBeenCalled();
});

it.each([true, false])(
  'rejects an occluded target without changing the initial sneak state (%s)',
  async (held) => {
    const artifacts = await mkdtemp(join(tmpdir(), 'focus-'));
    try {
      vi.mocked(readTargetConfig).mockResolvedValue({ artifacts, endpoint: {} } as never);
      const call = vi
        .fn()
        .mockResolvedValueOnce({ block: 'minecraft:cobblestone' })
        .mockResolvedValue({ ok: true });
      vi.spyOn(RpcClient, 'fromEndpoint').mockResolvedValue({ call } as unknown as RpcClient);
      const frame = {
        gui: { screen: null },
        lifecycle: {
          worldReady: true,
          execution: { integrated: true, ticksPaused: false, framesPaused: false },
        },
        crosshair: { type: 'block', x: 1, y: 1, z: 1 },
        input: { sneak: held },
      };
      vi.mocked(observe)
        .mockResolvedValueOnce(frame as never)
        .mockResolvedValueOnce({
          ...frame,
          input: { sneak: true },
          framebuffer: { width: 320, height: 240 },
          screenshot: 'occluded.png',
        } as never);
      await expect(
        focus(options, { at: [1, 1, 2], block: 'cobblestone', sneak: true, shots: 3, cycle: 'K' }),
      ).rejects.toThrow('occluded');
      const changes = call.mock.calls
        .filter(([op]) => op === 'player.input')
        .map(([, params]) => params.down);
      expect(changes).toEqual(held ? [] : [true, false]);
      expect(call.mock.calls.some(([op]) => op === 'input.dispatch')).toBe(false);
      expect(
        call.mock.calls.some(([op, p]) => op === 'command.execute' && p.command.startsWith('setblock')),
      ).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await rm(artifacts, { recursive: true, force: true });
    }
  },
);
