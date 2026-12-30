import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { runDedicated } from './dedicated.js';
import { RpcClient } from './rpc-client.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true })
  ));
});

async function unusedPort(): Promise<number> {
  const server = createServer();
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (typeof address === 'object' && address) {
      server.close(() => resolve(address.port));
    } else {
      reject(new Error('Test control server did not receive a TCP port'));
    }
  });
  return await promise;
}

async function fixture(): Promise<{
  config: ProjectConfig;
  directory: string;
  stateDirectory: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), 'mchd-dedicated-'));
  temporaryDirectories.push(directory);
  const stateDirectory = join(directory, 'state');
  const jar = join(directory, 'fixture-server.jar');
  const java = join(directory, 'fake-java');
  await writeFile(jar, 'fixture');
  await writeFile(java, `#!/bin/sh
tick=120
frozen=false
exit_after_marker=false
printf '%s\\n' '[12:00:00] [Server thread/INFO]: Done (0.1s)! For help, type "help"'
while IFS= read -r command; do
  case "$command" in
    scoreboard*)
      marker="\${command##* }"
      printf '[12:00:00] [Server thread/INFO]: Player %s has no scores\\n' "$marker"
      if [ "$exit_after_marker" = true ]; then exit 0; fi
      ;;
    'data get block 0 65 0 Items')
      printf '%s\\n' '[12:00:00] [Server thread/INFO]: System chat: 0, 65, 0 has the following block data: [{count: 26, Slot: 0b, id: "minecraft:diamond"}]'
      ;;
    'time query gametime')
      printf '[12:00:00] [Server thread/INFO]: The game time is %s tick(s)\\n' "$tick"
      ;;
    'tick query')
      if [ "$frozen" = true ]; then
        printf '%s\\n' '[12:00:00] [Server thread/INFO]: The game is frozen'
      else
        printf '%s\\n' '[12:00:00] [Server thread/INFO]: The game is running normally'
      fi
      ;;
    'tick freeze')
      frozen=true
      printf '%s\\n' '[12:00:00] [Server thread/INFO]: The game is now frozen'
      ;;
    'tick unfreeze')
      frozen=false
      printf '%s\\n' '[12:00:00] [Server thread/INFO]: The game is now running'
      ;;
    'tick step '*)
      count="\${command##* }"
      tick=$(( (tick + count) % 2147483647 ))
      printf '[12:00:00] [Server thread/INFO]: Stepping %s tick(s)\\n' "$count"
      ;;
    list)
      printf '%s\\n' '[12:00:00] [Server thread/INFO]: result:list'
      exit_after_marker=true
      ;;
    *) printf '[12:00:00] [Server thread/INFO]: result:%s\\n' "$command" ;;
  esac
done
`);
  await chmod(java, 0o700);
  return {
    directory,
    stateDirectory,
    config: {
      schemaVersion: 1,
      projectRoot: directory,
      artifacts: join(directory, 'artifacts'),
      runtime: {
        adapter: 'fixture/server',
        backend: 'native',
        options: {
          java,
          dedicated: {
            jar,
            network: 'fixture-private',
            alias: 'server',
            eula: true,
            port: 25_565
          }
        }
      },
      endpoint: {
        host: '127.0.0.1',
        port: await unusedPort(),
        tokenFile: join(stateDirectory, 'token')
      },
      adapters: {}
    }
  };
}

describe('runDedicated', () => {
  it('stages an offline fixture and serves authenticated completed commands', async () => {
    const { config, stateDirectory } = await fixture();
    const states: string[] = [];
    const processIds: number[] = [];
    const { promise: ready, resolve: resolveReady } = Promise.withResolvers<void>();
    const running = runDedicated(config, {
      stateDirectory,
      onState(state) {
        states.push(state);
        if (state === 'ready') resolveReady();
      },
      onProcess(pid) {
        processIds.push(pid);
      }
    });

    await ready;
    const client = await RpcClient.fromEndpoint(config.endpoint);
    await expect(client.call('execution.status'))
      .resolves.toEqual({ tick: 120, ticksPaused: false });
    await expect(client.call('execution.pause'))
      .resolves.toEqual({ tick: 120, ticksPaused: true });
    await expect(client.call('execution.step', { scope: 'ticks', count: 2 }))
      .resolves.toEqual({ tick: 122, ticksPaused: true });
    await expect(client.call('execution.resume', { scope: 'all' }))
      .resolves.toEqual({ tick: 122, ticksPaused: false });
    await expect(client.call('server.command', { command: 'data get block 0 65 0 Items' }))
      .resolves.toEqual(['0, 65, 0 has the following block data: [{count: 26, Slot: 0b, id: "minecraft:diamond"}]']);
    await expect(client.call('server.command', { command: 'list' }))
      .resolves.toEqual(['result:list']);
    await expect(running).resolves.toBe(0);
    expect(states).toEqual(['launching', 'ready']);
    expect(processIds).toHaveLength(1);
    expect(processIds[0]).toBeGreaterThan(0);

    const configured = await readFile(join(stateDirectory, 'game', 'server.properties'), 'utf8');
    expect(configured).toContain('online-mode=false');
    expect(configured).toContain('gamemode=creative');
    expect(configured).toContain('level-type=minecraft:flat');
    expect(configured).toContain('enforce-secure-profile=false');
    expect(configured).toContain('server-ip=127.0.0.1');
    expect(configured).toContain('view-distance=2');
  });

  it('requires explicit or persisted EULA acceptance before launch', async () => {
    const { config, stateDirectory } = await fixture();
    const dedicated = config.runtime.options.dedicated as Record<string, unknown>;
    dedicated.eula = false;

    await expect(runDedicated(config, { stateDirectory }))
      .rejects.toThrow('Minecraft EULA acceptance is required');
  });

  it('rejects backends outside native and private Docker operation', async () => {
    const { config, stateDirectory } = await fixture();
    config.runtime.backend = 'remote';

    await expect(runDedicated(config, { stateDirectory }))
      .rejects.toThrow('only support local native or private Docker mode');
  });
});
