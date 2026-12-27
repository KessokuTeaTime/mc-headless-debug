import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  projectConfigSchema,
  scenarioSchema,
  type Endpoint,
  type ProjectConfig,
} from '@mc-headless-debug/protocol';
import * as configModule from './config.js';
import * as adapters from './adapters.js';
import type { RuntimeAdapter } from '@mc-headless-debug/engine';
import { RpcClient } from './rpc-client.js';
import { runScenario, runScenarioFile, type TraceSummary } from './scenario-runner.js';
import * as targetModule from './target.js';

function fakeClient(
  call: (method: string, params: Record<string, unknown>, timeout: number) => Promise<unknown>,
): RpcClient {
  return { call } as unknown as RpcClient;
}

const directories: string[] = [];

it('counts matching properties without relying on order and retains failed trace evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mchd trace-'));
  directories.push(dir);
  const draws = [{ text: 'ore', mod: 'other' }, { text: 'ore', mod: 'hud' }];
  const client = fakeClient(async () => ({ draws, truncated: false }));
  const run = (equals: number, path = 'draws') => runScenario(scenarioSchema.parse({ schemaVersion: 1, name: 'capture', steps: [
    { call: 'gui.trace', saveAs: 'label', assert: { path, where: { text: 'ore', mod: 'hud' }, equals } },
  ] }), client, dir, undefined, () => {}, traces);
  const traces: TraceSummary[] = [];
  await run(1);
  draws.reverse();
  await run(1);
  await expect(run(0)).rejects.toThrow('received 1');
  expect(traces[2]?.evidence).toContain('trace-');
  expect(traces[2]?.text).toEqual(['ore', 'ore']);
  await expect(run(0, 'missing')).rejects.toThrow('array');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

describe('runScenario', () => {
  it('keeps the captured PNG and its JSON path usable when the managed game is removed', async () => {
    const artifacts = await mkdtemp(join(tmpdir(), 'mchd-shots-'));
    directories.push(artifacts);
    const managedScreenshots = join(artifacts, 'game', 'screenshots');
    await mkdir(managedScreenshots, { recursive: true });
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    await writeFile(join(managedScreenshots, 'game.png'), bytes);
    const client = Object.assign(
      fakeClient(async () => ({ ok: true, path: '/guest/game.png' })),
      { managedScreenshots },
    );
    const dir = await runScenario(
      scenarioSchema.parse({
        schemaVersion: 1,
        name: 'Capture',
        steps: [{ call: 'screenshot.capture', with: { name: 'game' }, saveAs: 'evidence' }],
      }),
      client,
      artifacts,
      undefined,
      () => {},
    );
    await rm(join(artifacts, 'game'), { recursive: true });
    const saved = JSON.parse(await readFile(join(dir, 'evidence.json'), 'utf8'));
    expect(saved.path).toBe(join(dir, 'evidence.png'));
    expect(await readFile(saved.path)).toEqual(bytes);
  });
  it('keeps WAV evidence after a disposable game is removed and rejects truncated recordings', async () => {
    const artifacts = await mkdtemp(join(tmpdir(), 'mchd-sound-'));
    directories.push(artifacts);
    const managedGame = join(artifacts, 'game');
    await mkdir(managedGame);
    const file = 'mchd-audio-6c4f2970-ee31-4e01-9ae8-551139353782.wav';
    const client = Object.assign(fakeClient(async () => ({
      path: `/guest/${file}`, durationMs: 1, sampleRate: 48000, channels: 2
    })), { managedGame });
    const scenario = scenarioSchema.parse({
      schemaVersion: 1, name: 'Music', steps: [{ call: 'audio.stop', saveAs: 'track' }]
    });
    const bytes = Buffer.alloc(44 + 192, 42);
    await writeFile(join(managedGame, file), bytes.subarray(0, 44));
    await expect(runScenario(scenario, client, artifacts, undefined, () => {})).rejects.toThrow('Incomplete');
    await writeFile(join(managedGame, file), bytes);
    const dir = await runScenario(scenario, client, artifacts, undefined, () => {});
    await rm(managedGame, { recursive: true });
    const saved = JSON.parse(await readFile(join(dir, 'track.json'), 'utf8'));
    expect(saved.path).toBe(join(dir, 'track.wav'));
    expect(await readFile(saved.path)).toEqual(bytes);
  });

  it('keeps single-client scenarios and asserts and saves RPC results', async () => {
    const artifacts = await mkdtemp(join(tmpdir(), 'mchd-scenario-'));
    directories.push(artifacts);
    const call = vi.fn(async () => ({ gui: { screen: 'InventoryScreen' } }));
    const progress: string[] = [];
    const scenario = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'single client',
      steps: [
        {
          name: 'inspect inventory',
          call: 'gui.inspect',
          assert: { path: 'gui.screen', equals: 'InventoryScreen' },
          saveAs: 'inventory',
        },
      ],
    });

    await runScenario(scenario, fakeClient(call), artifacts, undefined, (line) => {
      progress.push(line);
    });

    expect(call).toHaveBeenCalledWith('gui.inspect', {}, 30_000);
    expect(progress).toEqual(['01 inspect inventory']);
    expect(JSON.parse(await readFile(join(artifacts, 'single-client', 'inventory.json'), 'utf8'))).toEqual({
      gui: { screen: 'InventoryScreen' },
    });
  });

  it('dispatches parallel calls together and implements barriers as wait.until on each target', async () => {
    const artifacts = await mkdtemp(join(tmpdir(), 'mchd-scenario-'));
    directories.push(artifacts);
    const gate = Promise.withResolvers<void>();
    const started: string[] = [];
    const calls = new Map<string, Mock>();
    const clients = new Map(
      ['alice', 'bob'].map((target) => {
        const call = vi.fn(async (method: string) => {
          if (method === 'player.configure') {
            started.push(target);
            await gate.promise;
          }
          return { ready: true };
        });
        calls.set(target, call);
        return [target, fakeClient(call)] as const;
      }),
    );
    const scenario = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'two clients',
      steps: [
        {
          parallel: [
            { target: 'alice', call: 'player.configure' },
            { target: 'bob', call: 'player.configure' },
          ],
        },
        {
          barrier: {
            targets: ['alice', 'bob'],
            condition: 'worldReady',
          },
        },
      ],
    });

    const running = runScenario(
      scenario,
      undefined,
      artifacts,
      async (target) => clients.get(target)!,
      () => undefined,
    );
    await vi.waitFor(() => expect(started).toHaveLength(2));
    gate.resolve();
    await running;

    for (const target of ['alice', 'bob']) {
      expect(calls.get(target)).toHaveBeenNthCalledWith(1, 'player.configure', {}, 30_000);
      expect(calls.get(target)).toHaveBeenNthCalledWith(2, 'wait.until', { condition: 'worldReady' }, 30_000);
    }
  });

  it('rejects unresolved and missing targets before making an RPC call', async () => {
    const artifacts = await mkdtemp(join(tmpdir(), 'mchd-scenario-'));
    directories.push(artifacts);
    const call = vi.fn(async () => ({}));
    const scenario = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'missing default',
      steps: [{ call: 'gui.inspect' }],
    });

    await expect(
      runScenario(
        scenario,
        undefined,
        artifacts,
        async () => fakeClient(call),
        () => undefined,
      ),
    ).rejects.toThrow('missing a target');
    expect(call).not.toHaveBeenCalled();
  });

  it('reports assertion failures with the selected result path', async () => {
    const artifacts = await mkdtemp(join(tmpdir(), 'mchd-scenario-'));
    directories.push(artifacts);
    const scenario = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'failed assertion',
      steps: [
        {
          call: 'gui.inspect',
          assert: { path: '/gui/screen', equals: 'InventoryScreen' },
        },
      ],
    });

    await expect(
      runScenario(
        scenario,
        fakeClient(async () => ({ gui: { screen: 'TitleScreen' } })),
        artifacts,
        undefined,
        () => undefined,
      ),
    ).rejects.toThrow(/expected 'InventoryScreen', received 'TitleScreen'/);
  });
});

describe('runScenarioFile', () => {
  it('uses --target as the default while resolving explicit targets in one managed session', async () => {
    const artifacts = await mkdtemp(join(tmpdir(), 'mchd-scenario-'));
    directories.push(artifacts);
    const scenario = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'managed targets',
      steps: [{ target: 'alice', call: 'gui.inspect' }, { call: 'gui.inspect' }],
    });
    const project = projectConfigSchema.parse({
      schemaVersion: 1,
      projectRoot: '.',
      artifacts,
      runtime: { adapter: 'minecraft-java/26.2/fabric' },
      endpoint: { tokenFile: '.mchd/token' },
    });
    vi.spyOn(configModule, 'readScenario').mockResolvedValue(scenario);
    vi.spyOn(adapters, 'loadConfiguredAdapter').mockResolvedValue({
      manifest: { capabilities: ['gui.inspect'] },
    } as RuntimeAdapter);
    vi.spyOn(configModule, 'readProjectConfig').mockResolvedValue(project);
    vi.spyOn(targetModule, 'readTargetConfig').mockImplementation(
      async ({ target }) =>
        ({
          ...project,
          artifacts: join(artifacts, target ?? 'missing'),
          endpoint: {
            ...project.endpoint,
            port: target === 'alice' ? 25_571 : 25_572,
          },
        }) satisfies ProjectConfig,
    );
    const aliceCall = vi.fn(async () => ({}));
    const bobCall = vi.fn(async () => ({}));
    vi.spyOn(RpcClient, 'fromEndpoint').mockImplementation(async (endpoint: Endpoint) =>
      endpoint.port === 25_571 ? fakeClient(aliceCall) : fakeClient(bobCall),
    );

    await runScenarioFile(
      'scenario.yaml',
      { config: 'mchd.config.yaml', session: 'demo', target: 'bob' },
      () => undefined,
    );

    expect(targetModule.readTargetConfig).toHaveBeenCalledWith({
      config: 'mchd.config.yaml',
      session: 'demo',
      target: 'alice',
    });
    expect(targetModule.readTargetConfig).toHaveBeenCalledWith({
      config: 'mchd.config.yaml',
      session: 'demo',
      target: 'bob',
    });
    expect(aliceCall).toHaveBeenCalledWith('gui.inspect', {}, 30_000);
    expect(bobCall).toHaveBeenCalledWith('gui.inspect', {}, 30_000);
  });
});
