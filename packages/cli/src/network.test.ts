import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  getClientStatus: vi.fn(),
  startClient: vi.fn(),
  stopClient: vi.fn(),
  waitForGame: vi.fn(),
  readTargetConfig: vi.fn()
}));

vi.mock('node:child_process', () => ({ execFile: mocks.execFile }));
vi.mock('./sessions.js', () => ({
  getClientStatus: mocks.getClientStatus,
  startClient: mocks.startClient,
  stopClient: mocks.stopClient
}));
vi.mock('./interaction.js', () => ({ waitForGame: mocks.waitForGame }));
vi.mock('./target.js', () => ({ readTargetConfig: mocks.readTargetConfig }));

import { network, networkSchema } from './network.js';

const options = { config: '/project/mchd.config.yaml', session: 'demo', target: 'alice' };
const project = { runtime: { backend: 'docker', options: {} } };
const configPath = '/project/.mchd/sessions/demo/alice/config.json';
const ready = {
  role: 'client', connect: 'server', status: 'ready', config: configPath,
  session: 'demo', target: 'alice', port: 25570, log: '/tmp/runtime.log', startedAt: 'now'
};

function successfulDocker() {
  mocks.execFile.mockImplementation((...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback !== 'function') throw new Error('Missing callback');
    callback(null, { stdout: '', stderr: '' });
  });
}

function setup(record: Omit<typeof ready, 'connect'> & { connect?: string | undefined } = ready) {
  vi.clearAllMocks();
  successfulDocker();
  mocks.getClientStatus.mockResolvedValue(record);
  mocks.readTargetConfig.mockImplementation(async (selected: { session?: string }) =>
    selected.session ? project : project);
}

describe('managed network control', () => {
  it('validates bounded declarative netem settings', () => {
    expect(networkSchema.safeParse({ action: 'apply' }).success).toBe(false);
    expect(networkSchema.safeParse({ action: 'apply', jitterMs: 5 }).success).toBe(false);
    expect(networkSchema.safeParse({ action: 'apply', lossPercent: 101 }).success).toBe(false);
    expect(networkSchema.safeParse({ action: 'reset', delayMs: 5 }).success).toBe(false);
  });

  it('applies shaping through a NET_ADMIN helper in only the client network namespace', async () => {
    setup();
    await expect(network(options, {
      action: 'apply', delayMs: 120, jitterMs: 15, lossPercent: 2.5
    })).resolves.toMatchObject({ action: 'apply', target: 'alice' });

    const runtimeDirectory = join('/project/.mchd/sessions/demo/alice', 'runtime');
    const container = `mchd-${createHash('sha256').update(runtimeDirectory).digest('hex').slice(0, 12)}`;
    expect(mocks.execFile).toHaveBeenCalledWith('docker', [
      'run', '--rm', '--network', `container:${container}`,
      '--cap-add', 'NET_ADMIN', '--security-opt', 'no-new-privileges',
      '--entrypoint', 'tc', 'nicolaka/netshoot:v0.13', 'qdisc', 'replace', 'dev', 'eth0', 'root', 'netem',
      'delay', '120ms', '15ms', 'loss', '2.5%'
    ], expect.any(Function));
  });

  it('makes reset idempotent while preserving other Docker failures', async () => {
    setup();
    mocks.execFile.mockImplementationOnce((...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback === 'function') callback(Object.assign(new Error('tc failed'), {
        stderr: 'RTNETLINK answers: No such file or directory'
      }));
    });
    await expect(network(options, { action: 'reset' })).resolves.toMatchObject({ action: 'reset' });
  });

  it('stops and restarts the same connected client, waiting for world readiness', async () => {
    setup();
    mocks.stopClient.mockResolvedValue({ ...ready, status: 'stopped' });
    await network(options, { action: 'disconnect' });
    expect(mocks.stopClient).toHaveBeenCalledWith(project, 'demo', 'alice');

    setup({ ...ready, status: 'stopped' });
    mocks.startClient.mockResolvedValue({ ...ready, status: 'preparing' });
    mocks.waitForGame.mockResolvedValue({ worldReady: true });
    await expect(network(options, { action: 'reconnect' })).resolves.toEqual({ worldReady: true });
    expect(mocks.startClient).toHaveBeenCalledWith(project, 'demo', 'alice');
    expect(mocks.waitForGame).toHaveBeenCalledWith(options, 'worldReady');
  });

  it('rejects unconnected, non-Docker and active reconnect targets', async () => {
    setup({ ...ready, connect: undefined });
    await expect(network(options, { action: 'disconnect' })).rejects.toThrow('connected');

    setup();
    mocks.readTargetConfig.mockResolvedValue({ runtime: { backend: 'native' } });
    await expect(network(options, { action: 'apply', delayMs: 1 })).rejects.toThrow('Docker');

    setup();
    await expect(network(options, { action: 'reconnect' })).rejects.toThrow('stopped');
  });
});
