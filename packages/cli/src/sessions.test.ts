import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { RpcClient } from './rpc-client.js';
import {
  createSession,
  destroySession,
  getClientStatus,
  instanceConfigPath,
  listSessions,
  pruneSession,
  startClient,
  stopClient
} from './sessions.js';

const roots: string[] = [];
const running: Array<{ config: ProjectConfig; session: string; target: string }> = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map(async ({ config, session, target }) => {
    try { await stopClient(config, session, target); } catch { /* already stopped */ }
  }));
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture(options: Record<string, unknown> = {}): Promise<ProjectConfig> {
  const projectRoot = await mkdtemp(join(tmpdir(), 'mchd-sessions-'));
  roots.push(projectRoot);
  const adapter = join(projectRoot, 'adapter.mjs');
  await writeFile(adapter, `
import { createServer } from 'node:net';
import { once } from 'node:events';
import { access, writeFile } from 'node:fs/promises';
const token = 'a'.repeat(64);
export async function createAdapter() {
  return {
    manifest: { schemaVersion: 1, id: 'test', displayName: 'Test', engineApi: 1,
      target: { game: 'test', gameVersion: '1' }, capabilities: [], requirements: {} },
    async detect() { return { score: 1, reason: 'test' }; },
    async prepare(context) {
      if (context.runtime.options.blockPrepare) {
        await writeFile(context.stateDirectory + '/prepare-entered', 'entered');
        const { promise, resolve } = Promise.withResolvers();
        context.signal.addEventListener('abort', resolve, { once: true });
        await promise;
      }
      return { command: 'test', args: [], cwd: context.projectRoot,
        env: {}, endpoint: context.endpoint };
    },
    async launch(context) {
      const { promise: exited, resolve: finish } = Promise.withResolvers();
      const { promise: releaseStop, resolve: allowStop } = Promise.withResolvers();
      let statusRequests = 0;
      let stopping = false;
      const server = createServer((socket) => {
        let request = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          request += chunk;
          const newline = request.indexOf('\\n');
          if (newline < 0) return;
          const message = JSON.parse(request.slice(0, newline));
          const authenticated = message.token === token && message.method === 'runtime.status';
          if (authenticated) statusRequests += 1;
          const gameReady = statusRequests > Number(context.runtime.options.notReadyResponses ?? 0);
          const result = authenticated ? { gameReady } : undefined;
          socket.end(JSON.stringify(result
            ? { jsonrpc: '2.0', id: message.id, result }
            : { jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'Unauthorized' } }) + '\\n');
          if (stopping) allowStop();
          if (context.runtime.options.crashOnSecondReady && gameReady && statusRequests === 2) {
            socket.once('close', () => server.close(() => finish(23)));
          }
        });
      }).listen(context.endpoint.port, context.endpoint.host);
      await once(server, 'listening');
      await writeFile(context.endpoint.tokenFile, token);
      console.log('listening', context.stateDirectory);
      return {
        pid: process.pid,
        exited,
        async stop() {
          const gate = context.projectRoot + '/stop-gate-used';
          if (context.runtime.options.gateFirstStop) {
            try {
              await access(gate);
            } catch {
              await writeFile(gate, 'used');
              stopping = true;
              await writeFile(context.stateDirectory + '/stop-entered', 'entered');
              await releaseStop;
            }
          }
          server.close(() => finish(0));
        }
      };
    }
  };
}
`);
  return {
    schemaVersion: 1,
    projectRoot,
    artifacts: join(projectRoot, 'artifacts'),
    runtime: { adapter: 'test', backend: 'native', options },
    endpoint: { host: '127.0.0.1', port: 25_570, tokenFile: join(projectRoot, '.mchd', 'token') },
    adapters: { test: adapter }
  };
}

describe('session lifecycle', () => {
  it('creates sessions atomically and lists stable JSON records', async () => {
    const config = await fixture();
    const results = await Promise.allSettled([
      createSession(config, 'alpha', 'native'),
      createSession(config, 'alpha', 'native')
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(await listSessions(config)).toMatchObject([
      { session: 'alpha', backend: 'native', clients: [] }
    ]);
  });

  it('uses authenticated game readiness and exposes stopping before restart', async () => {
    const config = await fixture({ notReadyResponses: 1, gateFirstStop: true });
    await createSession(config, 'alpha', 'test-backend');
    const client = await startClient(config, 'alpha', 'client', { audioCapture: true });
    running.push({ config, session: 'alpha', target: 'client' });
    expect(client.status).toBe('preparing');
    expect(JSON.parse(await readFile(await instanceConfigPath(config, 'alpha', 'client'), 'utf8')))
      .toMatchObject({ runtime: { backend: 'test-backend', options: { audioCapture: true } }, endpoint: { port: client.port } });
    await expect.poll(() => getClientStatus(config, 'alpha', 'client'), { timeout: 3000 })
      .toMatchObject({ status: 'ready', pid: client.pid, readyAt: expect.any(String) });

    const other = await startClient(config, 'alpha', 'bob.lock');
    running.push({ config, session: 'alpha', target: 'bob.lock' });
    expect(other.port).not.toBe(client.port);
    expect(JSON.parse(await readFile(other.config, 'utf8')).runtime.options.audioCapture).toBeUndefined();
    await expect(startClient(config, 'alpha', 'client')).rejects.toThrow('already active');

    const firstStop = stopClient(config, 'alpha', 'client');
    await expect.poll(async () => (await listSessions(config))[0]?.clients
      .find(({ target }) => target === 'client'))
      .toMatchObject({ status: 'stopping', stoppingAt: expect.any(String) });
    const stopEntered = join(config.projectRoot, '.mchd', 'sessions', 'alpha', 'client', 'stop-entered');
    await expect.poll(async () => {
      try { await access(stopEntered); return true; } catch { return false; }
    }).toBe(true);
    const instance = JSON.parse(await readFile(await instanceConfigPath(config, 'alpha', 'client'), 'utf8')) as ProjectConfig;
    await (await RpcClient.fromEndpoint(instance.endpoint)).call('runtime.status');
    const [stopped, concurrentlyStopped] = await Promise.all([
      firstStop,
      stopClient(config, 'alpha', 'client')
    ]);
    expect(stopped).toMatchObject({ status: 'stopped', exitCode: 0 });
    expect(concurrentlyStopped.status).toBe('stopped');
    const restarted = await startClient(config, 'alpha', 'client');
    expect(restarted.pid).not.toBe(client.pid);

    const destroyed = await destroySession(config, 'alpha');
    running.length = 0;
    expect(destroyed.destroyed).toBe(true);
    expect(await listSessions(config)).toEqual([]);
    expect(await readFile(client.log, 'utf8')).toContain('listening');
  });

  it('reaps a dead owner and prunes only stopped private installs with explicit approval', async () => {
    const config = await fixture({blockPrepare:true});
    const {directory} = await createSession(config,'prune','native');
    const lock = join(directory,'..','.lifecycle.lock');
    await mkdir(lock);
    await writeFile(join(lock,'2147483647-abc'),'');
    await startClient(config,'prune','alice');
    running.push({config,session:'prune',target:'alice'});
    const copy = join(directory,'alice',`minecraft-${'a'.repeat(24)}`);
    const saves = join(directory,'alice','game','saves');
    await mkdir(copy);
    await mkdir(saves,{recursive:true});
    await expect(pruneSession(config,'prune',true)).rejects.toThrow('stopped targets');
    await stopClient(config,'prune','alice');
    expect((await pruneSession(config,'prune')).paths).toEqual([copy]);
    await access(copy);
    await pruneSession(config,'prune',true);
    await expect(access(copy)).rejects.toMatchObject({code:'ENOENT'});
    await access(saves);
  });

  it('stops cleanly during preparation', async () => {
    const config = await fixture({ blockPrepare: true });
    await createSession(config, 'alpha', 'native');
    const client = await startClient(config, 'alpha', 'client');
    running.push({ config, session: 'alpha', target: 'client' });
    const stopping = stopClient(config, 'alpha', 'client');
    await expect.poll(() => getClientStatus(config, 'alpha', 'client'))
      .toMatchObject({ status: 'stopping' });
    await expect(stopping).resolves.toMatchObject({ status: 'stopped' });
  });

  it('records unexpected runtime exits as crashes', async () => {
    const config = await fixture({ crashOnSecondReady: true });
    await createSession(config, 'alpha', 'native');
    await startClient(config, 'alpha', 'client');
    await expect.poll(() => getClientStatus(config, 'alpha', 'client'), { timeout: 3000 })
      .toMatchObject({ status: 'ready' });
    const instance = JSON.parse(await readFile(await instanceConfigPath(config, 'alpha', 'client'), 'utf8')) as ProjectConfig;
    await (await RpcClient.fromEndpoint(instance.endpoint)).call('runtime.status');
    await expect.poll(() => getClientStatus(config, 'alpha', 'client'), { timeout: 3000 })
      .toMatchObject({
        status: 'crashed',
        exitCode: 23,
        error: { code: 'RUNTIME_EXITED' }
      });
  });

  it('reconciles a dead worker PID as a crash', async () => {
    const config = await fixture({ blockPrepare: true });
    await createSession(config, 'alpha', 'native');
    const client = await startClient(config, 'alpha', 'client');
    if (!client.pid) throw new Error('Fixture worker did not have a PID');
    const prepareEntered = join(config.projectRoot, '.mchd', 'sessions', 'alpha', 'client', 'prepare-entered');
    await expect.poll(async () => {
      try { await access(prepareEntered); return true; } catch { return false; }
    }).toBe(true);
    process.kill(client.pid, 'SIGKILL');
    await expect.poll(() => getClientStatus(config, 'alpha', 'client'))
      .toMatchObject({
        status: 'crashed',
        error: { code: 'CLIENT_PROCESS_DIED' }
      });
  });

  it('rejects unapproved servers and missing connections before creating a target', async () => {
    const config = await fixture();
    await createSession(config, 'consent', 'native');
    await expect(startClient(config, 'consent', 'server', {
      server: { jar: 'adapter.mjs', eula: false }
    })).rejects.toThrow('EULA');
    await expect(startClient(config, 'consent', 'a', { connect: 'missing' })).rejects.toThrow();
    await expect(startClient(config, 'consent', 'b', { connect: '../other' })).rejects.toThrow('Invalid server');
    expect((await listSessions(config))[0]?.clients).toEqual([]);
    await expect(destroySession(config, 'consent')).resolves.toMatchObject({ destroyed: true });
  });

  it('rejects unsafe names and symlinked target paths', async () => {
    const config = await fixture();
    await expect(createSession(config, '../escape', 'native')).rejects.toThrow('Invalid session');
    await createSession(config, 'safe', 'native');
    const outside = join(config.projectRoot, 'outside');
    await mkdir(outside);
    await symlink(outside, join(config.projectRoot, '.mchd', 'sessions', 'safe', 'linked'));
    await expect(instanceConfigPath(config, 'safe', 'linked')).rejects.toThrow('symlinks');
  });
});
