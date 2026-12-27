import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yauzl from 'yauzl';
import { debugJvm } from './debug.js';
import { refreshIteration } from './iteration-refresh.js';
import { RpcClient } from './rpc-client.js';
import { assertLease } from './service-lease.js';
import { readTargetConfig } from './target.js';

vi.mock('./debug.js', () => ({ debugJvm: vi.fn() }));
vi.mock('./service-lease.js', () => ({ assertLease: vi.fn() }));
vi.mock('./target.js', () => ({ readTargetConfig: vi.fn() }));

const directories: string[] = [];
const options = { config: 'mchd.config.yaml', session: 'iteration', target: 'alice' };

beforeEach(() => {
  vi.mocked(assertLease).mockResolvedValue(false);
  vi.mocked(debugJvm).mockResolvedValue({ reloaded: [] });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

type Fixture = {
  root: string;
  workspace: string;
  source: string;
  staged: string;
  project: ProjectConfig;
};

async function fixture(entries: Record<string, string | Buffer>): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'mchd-iteration-'));
  directories.push(root);
  const workspace = join(root, '.mchd', 'sessions', 'iteration', 'alice');
  const source = join(root, 'example.jar');
  const staged = join(workspace, 'game', 'mods', 'example.jar');
  await mkdir(join(workspace, 'game', 'mods'), { recursive: true });
  const archive = zip(entries);
  await Promise.all([writeFile(source, archive), writeFile(staged, archive)]);
  const project: ProjectConfig = {
    schemaVersion: 1,
    projectRoot: root,
    artifacts: join(root, 'artifacts'),
    runtime: {
      adapter: 'minecraft-java/26.3/fabric',
      backend: 'native',
      options: { mods: ['example.jar'] },
    },
    endpoint: { host: '127.0.0.1', port: 25570, tokenFile: join(root, '.mchd', 'token') },
    adapters: {},
  };
  vi.mocked(readTargetConfig).mockResolvedValue({
    ...project,
    endpoint: { ...project.endpoint, tokenFile: join(workspace, 'token') },
    runtime: { ...project.runtime, options: { ...project.runtime.options, jdwpPort: 5005 } },
  });
  return { root, workspace, source, staged, project };
}

const classA = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 1]);
const classB = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 2]);

async function putJar(path: string, entries: Record<string, string | Buffer>) {
  await writeFile(path, zip(entries));
}

describe('refreshIteration', () => {
  it('tracks successful class deltas so repeated refreshes and reverts are exact', async () => {
    const run = await fixture({ 'example/Main.class': classA });
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'unchanged' });
    const open = vi.spyOn(yauzl, 'open');
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'unchanged' });
    expect(open).not.toHaveBeenCalled();

    await putJar(run.source, { 'example/Main.class': classB });
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'hotswap' });
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'unchanged' });

    await putJar(run.source, { 'example/Main.class': classA });
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'hotswap' });
    expect(debugJvm).toHaveBeenCalledTimes(2);
    expect(debugJvm).toHaveBeenNthCalledWith(1, options, { action: 'reload' });
  });

  it('atomically overlays assets, avoids duplicate reloads, and removes the pack on revert', async () => {
    const asset = 'assets/example/lang/en_us.json';
    const run = await fixture({ 'example/Main.class': classA, [asset]: '{"name":"old"}' });
    const call = vi.fn(async () => {
      const pack = join(run.workspace, 'game', 'resourcepacks', 'mchd-iteration');
      if (call.mock.calls.length === 1)
        expect(await readFile(join(pack, asset), 'utf8')).toBe('{"name":"new"}');
      else await expect(access(pack)).rejects.toThrow();
      return { ok: true };
    });
    vi.spyOn(RpcClient, 'fromEndpoint').mockResolvedValue({ call } as unknown as RpcClient);

    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'unchanged' });
    await putJar(run.source, { 'example/Main.class': classA, [asset]: '{"name":"new"}' });
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'resources' });
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'unchanged' });

    await putJar(run.source, { 'example/Main.class': classA, [asset]: '{"name":"old"}' });
    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'resources' });
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(1, 'resources.reload', {}, 120_000);
    expect(debugJvm).not.toHaveBeenCalled();
  });

  it('restarts instead of changing precedence for resources supplied by multiple mods', async () => {
    const asset = 'assets/example/shared.json';
    const run = await fixture({ 'example/Main.class': classA, [asset]: 'first' });
    const secondSource = join(run.root, 'second.jar');
    const secondStaged = join(run.workspace, 'game', 'mods', 'second.jar');
    const second = zip({ 'example/Second.class': classA, [asset]: 'second' });
    await Promise.all([writeFile(secondSource, second), writeFile(secondStaged, second)]);
    const project = {
      ...run.project,
      runtime: { ...run.project.runtime, options: { mods: ['example.jar', 'second.jar'] } },
    };
    vi.mocked(readTargetConfig).mockResolvedValue({
      ...project,
      endpoint: { ...project.endpoint, tokenFile: join(run.workspace, 'token') },
      runtime: { ...project.runtime, options: { ...project.runtime.options, jdwpPort: 5005 } },
    });
    expect(await refreshIteration(options, project)).toEqual({ mode: 'unchanged' });

    await putJar(run.source, { 'example/Main.class': classA, [asset]: 'changed' });
    await expect(refreshIteration(options, project)).resolves.toMatchObject({
      mode: 'restart',
      reason: expect.stringContaining('multiple mod JARs'),
    });
  });

  it('keeps the previous delta when HotSwap fails and asks the loop to restart', async () => {
    const run = await fixture({ 'example/Main.class': classA });
    await refreshIteration(options, run.project);
    await putJar(run.source, { 'example/Main.class': classB });
    vi.mocked(debugJvm).mockRejectedValueOnce(new Error('schema change not implemented'));
    expect(await refreshIteration(options, run.project)).toEqual({
      mode: 'restart',
      reason: 'JVM HotSwap unavailable: schema change not implemented',
    });

    expect(await refreshIteration(options, run.project)).toEqual({ mode: 'hotswap' });
    expect(debugJvm).toHaveBeenCalledTimes(2);
  });

  it('restarts for deletions, metadata changes, mixins, and mixed class/resource deltas', async () => {
    const asset = 'assets/example/model.json';
    const entries = {
      'example/Main.class': classA,
      'example/FeatureMixin.class': classA,
      'example.mixins.json': JSON.stringify({ package: 'example', client: ['FeatureMixin'] }),
      [asset]: 'old',
    };
    const run = await fixture(entries);
    await refreshIteration(options, run.project);

    await putJar(run.source, { ...entries, 'example/Main.class': classB, [asset]: 'new' });
    await expect(refreshIteration(options, run.project)).resolves.toMatchObject({
      mode: 'restart',
      reason: expect.stringContaining('Class and resource'),
    });

    await putJar(run.source, { ...entries, 'example/FeatureMixin.class': classB });
    await expect(refreshIteration(options, run.project)).resolves.toMatchObject({
      mode: 'restart',
      reason: expect.stringContaining('Mixin class'),
    });

    const { [asset]: _deleted, ...withoutAsset } = entries;
    await putJar(run.source, withoutAsset);
    await expect(refreshIteration(options, run.project)).resolves.toMatchObject({
      mode: 'restart',
      reason: expect.stringContaining('Resource deletion'),
    });

    await putJar(run.source, { ...entries, 'fabric.mod.json': '{}' });
    await expect(refreshIteration(options, run.project)).resolves.toMatchObject({
      mode: 'restart',
      reason: expect.stringContaining('fabric.mod.json'),
    });
    expect(debugJvm).not.toHaveBeenCalled();
  });

  it('rejects traversal entries without writing outside the reserved resource pack', async () => {
    const run = await fixture({ 'example/Main.class': classA });
    await refreshIteration(options, run.project);
    await putJar(run.source, {
      'example/Main.class': classA,
      'assets/example/../../escaped.txt': 'bad',
    });
    await expect(refreshIteration(options, run.project)).rejects.toThrow(/invalid relative path|Unsafe JAR entry/);
    await expect(access(join(run.workspace, 'game', 'resourcepacks', 'escaped.txt'))).rejects.toThrow();
  });
});

function zip(entries: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const fileName = Buffer.from(name);
    const content = typeof raw === 'string' ? Buffer.from(raw) : raw;
    const checksum = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    locals.push(local, fileName, content);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + content.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function crc32(content: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
