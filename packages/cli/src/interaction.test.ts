import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RpcClient } from './rpc-client.js';
import { registerInteraction } from './interaction.js';
import { readTargetConfig } from './target.js';

vi.mock('./target.js', () => ({ readTargetConfig: vi.fn() }));

const temporaryDirectories: string[] = [];
const endpoint = {
  host: '127.0.0.1' as const,
  port: 25570,
  tokenFile: '/unused/token'
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true })
  ));
});

describe('registerInteraction', () => {
  it('observes the GUI, captures a screenshot, and retains the latest observation', async () => {
    const artifacts = await temporaryArtifacts();
    mockTarget(artifacts);
    const source = join(artifacts, 'frame.png');
    const frame = Buffer.from('89504e470d0a1a0a0000000d4948445200000500000002d0', 'hex');
    await writeFile(source, frame);
    const call = vi.fn().mockResolvedValueOnce({
      gui: { screen: 'TitleScreen', widgets: [] },
      lifecycle: { tick: 5, frame: 6 },
      input: { x: 500, y: 200, windowWidth: 1000, windowHeight: 600 },
      crosshair: {type:'block',block:'minecraft:cobblestone',item:'minecraft:stone_pickaxe',breakTicks:15},
      screenshot: { ok: true, path: source }
    });
    vi.spyOn(RpcClient, 'fromEndpoint').mockResolvedValue({ call } as unknown as RpcClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await command().parseAsync([
      'node', 'mchd', 'observe', '--screenshot', '--session', 'one', '--target', 'client'
    ]);

    expect(readTargetConfig).toHaveBeenCalledWith(expect.objectContaining({
      config: 'mchd.config.yaml',
      session: 'one',
      target: 'client'
    }));
    expect(call).toHaveBeenCalledTimes(1);
    await rm(source);
    const retained = JSON.parse(await readFile(join(artifacts, 'latest-observation.json'), 'utf8'));
    expect(retained.gui).toEqual({ screen: 'TitleScreen', widgets: [] });
    expect(retained.crosshair).toEqual({type:'block',block:'minecraft:cobblestone',item:'minecraft:stone_pickaxe',breakTicks:15});
    expect(await readFile(retained.screenshot)).toEqual(frame);
    expect(retained.framebuffer).toEqual({ width: 1280, height: 720, cursorX: 640, cursorY: 240 });
  });

  it('binds a label click to its observed widget instead of reusing coordinates', async () => {
    const artifacts = await temporaryArtifacts();
    mockTarget(artifacts);
    const call = vi.fn()
      .mockResolvedValueOnce({
        widgets: [{ message: 'Play', ref: 'widget:play', active: true, visible: true }]
      })
      .mockResolvedValueOnce({ ok: true, handled: true });
    vi.spyOn(RpcClient, 'fromEndpoint').mockResolvedValue({ call } as unknown as RpcClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await command().parseAsync(['node', 'mchd', 'act', 'click', '--text', 'Play']);

    expect(call).toHaveBeenNthCalledWith(2, 'gui.click', {
      ref: 'widget:play',
      button: 0
    });
  });

  it('waits for the bridge menuReady condition with a matching RPC timeout', async () => {
    const artifacts = await temporaryArtifacts();
    mockTarget(artifacts);
    const call = vi.fn().mockResolvedValue({ ok: true });
    vi.spyOn(RpcClient, 'fromEndpoint').mockResolvedValue({ call } as unknown as RpcClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await command().parseAsync(['node', 'mchd', 'wait', 'menuReady', '-c', 'custom.yaml']);

    expect(call).toHaveBeenCalledWith('wait.until', { condition: 'menuReady' }, 130_000);
    expect(readTargetConfig).toHaveBeenCalledWith(expect.objectContaining({ config: 'custom.yaml' }));
  });

  it.each(['ticks','frames'])('waits for running %s and never steps a paused game', async condition=>{
    mockTarget(await temporaryArtifacts());
    const call=vi.fn().mockResolvedValueOnce({ticksPaused:false,framesPaused:false}).mockResolvedValueOnce({ok:true}).mockResolvedValueOnce({ticksPaused:true,framesPaused:true});
    vi.spyOn(RpcClient,'fromEndpoint').mockResolvedValue({call} as unknown as RpcClient);
    vi.spyOn(console,'log').mockImplementation(()=>{});
    const args=['node','mchd','wait',condition,'28','--timeout-ms','5000'];
    await command().parseAsync(args);
    expect(call).toHaveBeenCalledWith(`wait.${condition}`,{[condition]:28},5000);
    await expect(command().parseAsync(args)).rejects.toThrow(`step --${condition}`);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it('views the retained observation without connecting to the bridge', async () => {
    const artifacts = await temporaryArtifacts();
    mockTarget(artifacts);
    const observation = {
      observedAt: '2026-12-22T00:00:00.000Z',
      gui: { screen: 'TitleScreen', widgets: [] },
      screenshot: '/game/screenshots/latest.png'
    };
    await writeFile(join(artifacts, 'latest-observation.json'), JSON.stringify(observation));
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value) => output.push(String(value)));
    const connect = vi.spyOn(RpcClient, 'fromEndpoint');

    await command().parseAsync(['node', 'mchd', 'view']);

    expect(connect).not.toHaveBeenCalled();
    expect(JSON.parse(output[0]!)).toEqual(observation);
  });
});

function command(): Command {
  const program = new Command();
  program.exitOverride();
  registerInteraction(program);
  return program;
}

async function temporaryArtifacts(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mchd-interaction-'));
  temporaryDirectories.push(directory);
  return directory;
}

function mockTarget(artifacts: string): void {
  vi.mocked(readTargetConfig).mockResolvedValue({
    schemaVersion: 1,
    projectRoot: '/project',
    artifacts,
    runtime: { adapter: 'minecraft-java', backend: 'native', options: {} },
    endpoint,
    adapters: {}
  });
}
