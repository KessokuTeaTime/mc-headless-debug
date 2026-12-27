import { beforeEach, describe, expect, it, vi } from 'vitest';
import { statfs } from 'node:fs/promises';
import { readProjectConfig } from './config.js';
import { RpcClient } from './rpc-client.js';
import { getClientStatus } from './sessions.js';
import { readTargetConfig } from './target.js';
import { health } from './service-health.js';

vi.mock('node:fs/promises', () => ({ statfs: vi.fn() }));
vi.mock('./config.js', () => ({ readProjectConfig: vi.fn() }));
vi.mock('./sessions.js', () => ({ getClientStatus: vi.fn() }));
vi.mock('./target.js', () => ({ readTargetConfig: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ RpcClient: { fromEndpoint: vi.fn() } }));

const project = { projectRoot: '/project' };
const instance = {
  projectRoot: '/project',
  endpoint: { host: '127.0.0.1', port: 1234, tokenFile: '/project/.mchd/token' },
  runtime: { backend: 'native' },
};
const disk = { blocks: 100n, bsize: 10n, bavail: 20n, bfree: 25n };

describe('health', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readProjectConfig).mockResolvedValue(project as never);
    vi.mocked(readTargetConfig).mockResolvedValue(instance as never);
    vi.mocked(statfs).mockResolvedValue(disk as never);
  });

  it('reports a stopped target without contacting the bridge', async () => {
    vi.mocked(getClientStatus).mockResolvedValue({ status: 'stopped' } as never);

    await expect(health('config.yaml', 'session', 'client')).resolves.toEqual({
      healthy: false,
      status: 'stopped',
      runtime: null,
      process: null,
      disk: { totalBytes: 1000, usedBytes: 750, availableBytes: 200 },
    });
    expect(RpcClient.fromEndpoint).not.toHaveBeenCalled();
  });

  it('reports bridge metrics and marks an RPC timeout unresponsive', async () => {
    vi.mocked(getClientStatus).mockResolvedValue({ status: 'ready' } as never);
    const call = vi.fn().mockResolvedValueOnce({
      heapUsedBytes: 10,
      heapCommittedBytes: 20,
      heapMaxBytes: 30,
      frameRate: 60,
    });
    vi.mocked(RpcClient.fromEndpoint).mockResolvedValue({ call } as never);

    await expect(health('config.yaml', 'session', 'client')).resolves.toMatchObject({
      healthy: true,
      status: 'ready',
      runtime: { heapUsedBytes: 10, heapCommittedBytes: 20, heapMaxBytes: 30, frameRate: 60 },
    });
    expect(call).toHaveBeenCalledWith('runtime.metrics', {}, 3_000);

    call.mockRejectedValueOnce(new Error('timeout'));
    await expect(health('config.yaml', 'session', 'client')).resolves.toMatchObject({
      healthy: false,
      status: 'unresponsive',
      runtime: null,
    });
  });
});
