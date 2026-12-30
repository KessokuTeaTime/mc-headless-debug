import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { jarMetadata } from './intelligence.js';
import { replayCapacity, replayMods, withReplayCapacity } from './repro-preflight.js';
import { exclusive } from './sessions.js';

vi.mock('./intelligence.js', () => ({ jarMetadata: vi.fn() }));

it('rejects overlapping managed games on small daemons, not unrelated containers or an idle host', () => {
  const games = ['mchd-cafecafecafe', 'mchd-0123456789ab', 'mchd-dedicated-0123456789ab0123456789ab'];
  const gib = 2 ** 30;
  expect(() => replayCapacity(6 * gib, games)).toThrow('10240 MiB');
  expect(replayCapacity(10 * gib, games)).toMatchObject({ clients: 2, servers: 1, estimatedMiB: 10240 });
  expect(replayCapacity(4 * gib, ['mchd-build', 'mchd-dedicated-dev'])).toMatchObject({ clients: 0, servers: 0 });
});

it('refuses a concurrent replay before probing Docker or launching another world', async () => {
  const cache = await mkdtemp(join(tmpdir(), 'repro-lock-'));
  vi.stubEnv('MCHD_CACHE_DIR', cache);
  try {
    await exclusive(join(cache, '.replay.lock'), async () => {
      await expect(withReplayCapacity(async () => 'launched')).rejects.toThrow('busy');
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(cache, { recursive: true });
  }
});

it('checks the control without its suspect and refuses unrelated, missing and incompatible replacement mods', async () => {
  const project = { loader: 'fabric', minecraftVersion: '26.3' };
  const descriptors: Record<string, object> = {
    base: { id: 'library' }, client: { id: 'client', depends: { library: '*' } },
    fixed: { id: 'client', depends: { library: '*' } }, wrong: { id: 'unrelated' },
    incompatible: { id: 'client', depends: { minecraft: '1.21.1' } }, nested: { id: 'bundle', jars: [{}] }
  };
  vi.mocked(jarMetadata).mockImplementation(async name => descriptors[name]
    ? [{ path: `${name}!/fabric.mod.json`, content: JSON.stringify(descriptors[name]) }] : []);
  await expect(replayMods(project, ['client', 'nested'], 'base')).rejects.toThrow(/Control.*library/);
  await expect(replayMods(project, ['base'], 'client', 'wrong')).rejects.toThrow(/retain.*client/);
  await expect(replayMods(project, ['base'], 'client', 'invalid')).rejects.toThrow(/retain.*client/);
  await expect(replayMods(project, ['base'], 'client', 'incompatible')).rejects.toThrow(/Candidate.*minecraft/);
  await expect(replayMods(project, [], 'client')).rejects.toThrow(/Original.*library/);
  await expect(replayMods(project, ['nested'], 'client')).resolves.toMatchObject({ warnings: [expect.stringMatching(/library/)] });
  await expect(replayMods(project, ['base'], 'client', 'fixed')).resolves.toMatchObject({ modIds: ['client'], sharedModIds: ['library'], warnings: [] });
});
