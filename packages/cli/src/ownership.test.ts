import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Endpoint } from '@mc-headless-debug/protocol';
import { grant } from './service-lease.js';
import {
  authorizeManagedRpc,
  completeManagedRpc,
  heartbeat,
  ownerState,
  releaseInput,
  takeInput
} from './ownership.js';

const temporaryDirectories: string[] = [];

async function endpoint(): Promise<Endpoint> {
  const directory = await mkdtemp(join(tmpdir(), 'mchd-ownership-'));
  temporaryDirectories.push(directory);
  return { host: '127.0.0.1', port: 25570, tokenFile: join(directory, 'token') };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(
    directory => rm(directory, { recursive: true, force: true })
  ));
});

describe('input ownership', () => {
  it('excludes automation across callers until a fresh managed observation', async () => {
    const target = await endpoint();
    await takeInput(target, 'viewer-one');

    await expect(ownerState(target)).resolves.toBe('human');
    await expect(authorizeManagedRpc(target, 'gui.click')).rejects.toThrow('human');
    await expect(authorizeManagedRpc(target, 'gui.slot')).rejects.toThrow('human');
    await expect(authorizeManagedRpc(target, 'world.leave')).rejects.toThrow('human');
    await expect(authorizeManagedRpc(target, 'resources.reload')).rejects.toThrow('human');
    await expect(authorizeManagedRpc(target, 'input.burst')).rejects.toThrow('human');
    await expect(authorizeManagedRpc(target, 'clock.capture')).rejects.toThrow('human');
    await expect(authorizeManagedRpc(target, 'clock.advance')).rejects.toThrow('human');
    await authorizeManagedRpc(target, 'clock.status');
    await expect(authorizeManagedRpc(target, 'gui.click', 'viewer-one')).resolves.toBeUndefined();
    await expect(takeInput(target, 'viewer-two')).rejects.toThrow('another owner');

    await releaseInput(target, 'viewer-one');
    await expect(ownerState(target)).resolves.toBe('refresh');
    await expect(authorizeManagedRpc(target, 'gui.click')).rejects.toThrow('fresh GUI frame');

    // Read-only calls do not clear the barrier; only successful managed gui.observe does.
    await authorizeManagedRpc(target, 'gui.inspect');
    await completeManagedRpc(target, 'gui.inspect');
    await expect(ownerState(target)).resolves.toBe('refresh');
    await completeManagedRpc(target, 'gui.observe');
    await expect(ownerState(target)).resolves.toBe('agent');
    await expect(authorizeManagedRpc(target, 'gui.click')).resolves.toBeUndefined();
  });

  it('reserves audio recording for the lease holder but permits inspection', async () => {
    const target = await endpoint();
    await grant(temporaryDirectories.at(-1)!, Date.now() + 60_000);
    for (const method of ['audio.start', 'audio.stop', 'audio.record']) {
      await expect(authorizeManagedRpc(target, method)).rejects.toThrow('Active agent lease');
    }
    await authorizeManagedRpc(target, 'audio.status');
    await authorizeManagedRpc(target, 'audio.inspect');
  });

  it('requires the lease owner for heartbeat and release', async () => {
    const target = await endpoint();
    await takeInput(target, 'viewer-one');

    await expect(heartbeat(target, 'viewer-two')).rejects.toThrow('expired');
    await expect(releaseInput(target, 'viewer-two')).rejects.toThrow('another owner');
    await expect(heartbeat(target, 'viewer-one')).resolves.toBeUndefined();
    await releaseInput(target, 'viewer-one');
    await expect(ownerState(target)).resolves.toBe('refresh');
  });
});
