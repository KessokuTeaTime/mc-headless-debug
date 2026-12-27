import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collect } from './service-gc.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(status: 'ready' | 'stopped' = 'stopped') {
  const projectRoot = await mkdtemp(join(await realpath(tmpdir()), 'mchd-service-gc-'));
  roots.push(projectRoot);
  const artifacts = join(projectRoot, 'artifacts');
  const target = join(projectRoot, '.mchd', 'sessions', 'old', 'client');
  const adapter = join(projectRoot, 'adapter.mjs');
  const config = join(projectRoot, 'mchd.config.json');
  const project = {
    schemaVersion: 1,
    projectRoot: '.',
    artifacts: 'artifacts',
    runtime: { adapter: 'test', backend: 'native', options: {} },
    endpoint: { host: '127.0.0.1', port: 25570, tokenFile: '.mchd/token' },
    adapters: { test: adapter },
  };
  await mkdir(join(target, 'minecraft-0123456789abcdef01234567'), { recursive: true });
  await mkdir(join(artifacts, 'sessions', 'old', 'client'), { recursive: true });
  await writeFile(adapter, 'export async function createAdapter() {}\n');
  await writeFile(config, JSON.stringify(project));
  await writeFile(
    join(target, '..', 'session.json'),
    JSON.stringify({
      session: 'old',
      backend: 'native',
      createdAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  const instance = {
    ...project,
    projectRoot,
    artifacts: join(artifacts, 'sessions', 'old', 'client'),
    endpoint: { ...project.endpoint, tokenFile: join(target, 'token') },
  };
  await writeFile(join(target, 'config.json'), JSON.stringify(instance));
  await writeFile(
    join(target, 'client.json'),
    JSON.stringify({
      session: 'old',
      target: 'client',
      status,
      port: 25571,
      config: join(target, 'config.json'),
      log: join(instance.artifacts, 'runtime.log'),
      startedAt: '2020-01-01T00:00:00.000Z',
      ...(status === 'stopped' ? { stoppedAt: '2020-01-01T00:01:00.000Z' } : { pid: process.pid }),
    }),
  );
  return { config, target, artifacts: instance.artifacts };
}

async function missing(path: string): Promise<boolean> {
  try {
    await access(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

describe('service garbage collection', () => {
  it('reports stale install caches and duplicate screenshots without changing a dry run', async () => {
    const { config, target, artifacts } = await fixture();
    const first = join(artifacts, 'one.png');
    const duplicate = join(artifacts, 'nested', 'two.png');
    await mkdir(join(artifacts, 'nested'));
    await writeFile(first, 'identical screenshot bytes');
    await writeFile(duplicate, 'identical screenshot bytes');

    const result = await collect(config, 'old', 1, false);

    expect(result).toMatchObject({
      session: 'old',
      applied: false,
      stale: true,
      paths: [join(target, 'minecraft-0123456789abcdef01234567')],
      screenshots: {
        files: 2,
        duplicates: [expect.any(String)],
        reclaimableBytes: Buffer.byteLength('identical screenshot bytes'),
        reclaimedBytes: 0,
      },
    });
    expect(await readFile(duplicate, 'utf8')).toBe('identical screenshot bytes');
    expect(await missing(join(target, 'minecraft-0123456789abcdef01234567'))).toBe(false);
    await collect(config,'old',1,true);
    expect(await missing(join(target,'minecraft-0123456789abcdef01234567'))).toBe(true);
    await writeFile(first,'changed');
    expect(await readFile(duplicate,'utf8')).toBe('identical screenshot bytes');
  });

  it('refuses active targets before pruning or inspecting artifacts', async () => {
    const { config, target } = await fixture('ready');
    await expect(collect(config, 'old', 0, true)).rejects.toThrow(
      'Collection requires stopped targets: client (ready)',
    );
    expect(await missing(join(target, 'minecraft-0123456789abcdef01234567'))).toBe(false);
  });

  it('rejects symlinked artifact paths', async () => {
    const { config, artifacts } = await fixture();
    const outside = await mkdtemp(join(tmpdir(), 'mchd-service-gc-outside-'));
    roots.push(outside);
    await symlink(outside, join(artifacts, 'linked'));

    await expect(collect(config, 'old', 0, false)).rejects.toThrow('Artifact path must not contain symlinks');
  });
});
