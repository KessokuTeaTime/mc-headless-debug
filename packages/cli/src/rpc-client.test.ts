import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RpcClient } from './rpc-client.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true })
  ));
});

describe('RpcClient', () => {
  it('authenticates and parses one NDJSON response', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mchd-rpc-'));
    temporaryDirectories.push(directory);
    const tokenFile = join(directory, 'token');
    const token = 'a'.repeat(64);
    await writeFile(tokenFile, `${token}\n`);

    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.once('data', (data) => {
        const request = JSON.parse(data.toString().trim()) as {
          id: string;
          token: string;
          timeoutMs: number;
        };
        expect(request.token).toBe(token);
        expect(request.timeoutMs).toBe(1_234);
        socket.end(`${JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { ready: true }
        })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Test server has no TCP address');
    }

    try {
      const client = await RpcClient.fromEndpoint({
        host: '127.0.0.1',
        port: address.port,
        tokenFile
      });
      await expect(client.call('runtime.status', {}, 1_234))
        .resolves.toEqual({ ready: true });
    } finally {
      server.close();
    }
  });

  it('records managed results and errors without retaining credentials', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mchd-rpc-'));
    temporaryDirectories.push(root);
    const directory = join(root, '.mchd', 'sessions', 'demo', 'alice');
    const artifacts = join(root, 'artifacts', 'sessions', 'demo', 'alice');
    await mkdir(directory, { recursive: true });
    const tokenFile = join(directory, 'token');
    const token = 'd'.repeat(64);
    await writeFile(tokenFile, `${token}\n`);
    let calls = 0;
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.once('data', (data) => {
        const request = JSON.parse(data.toString().trim()) as { id: string };
        calls += 1;
        socket.end(`${JSON.stringify(calls === 1 ? {
          jsonrpc: '2.0', id: request.id,
          result: { lifecycle: { tick: 7, frame: 9 }, widgets: [] }
        } : {
          jsonrpc: '2.0', id: request.id,
          error: { code: -32000, message: `command failed ${token}` }
        })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server has no TCP address');
    const endpoint = { host: '127.0.0.1' as const, port: address.port, tokenFile };
    await writeFile(join(directory, 'config.json'), JSON.stringify({ artifacts, endpoint }));

    try {
      await (await RpcClient.fromEndpoint(endpoint)).call('gui.inspect', { token });
      await expect((await RpcClient.fromEndpoint(endpoint)).call('server.command', { command: 'list' }))
        .rejects.toThrow('command failed');
      const content = await readFile(join(artifacts, 'timeline.ndjson'), 'utf8');
      expect(content).not.toContain(token);
      const records = content.trim().split('\n').map(line => JSON.parse(line)) as Array<{
        method: string; status: string; tick?: number; frame?: number;
      }>;
      expect(records).toMatchObject([
        { method: 'gui.inspect', status: 'ok', tick: 7, frame: 9 },
        { method: 'server.command', status: 'error' }
      ]);
    } finally {
      server.close();
    }
  });


  it('enforces the timeout supplied for one call', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mchd-rpc-'));
    temporaryDirectories.push(directory);
    const tokenFile = join(directory, 'token');
    await writeFile(tokenFile, `${'c'.repeat(64)}\n`);
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Test server has no TCP address');
    }

    try {
      const client = await RpcClient.fromEndpoint({
        host: '127.0.0.1',
        port: address.port,
        tokenFile
      });
      await expect(client.call('world.create', {}, 20))
        .rejects.toThrow('RPC call timed out after 20 ms: world.create');
    } finally {
      server.close();
    }
  });
  it('rejects immediately when the bridge closes without a response', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mchd-rpc-'));
    temporaryDirectories.push(directory);
    const tokenFile = join(directory, 'token');
    await writeFile(tokenFile, `${'b'.repeat(64)}\n`);
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Test server has no TCP address');
    }

    try {
      const client = await RpcClient.fromEndpoint({
        host: '127.0.0.1',
        port: address.port,
        tokenFile
      });
      await expect(client.call('runtime.status', {}, 10_000))
        .rejects.toThrow('closed');
    } finally {
      server.close();
    }
  });
});
