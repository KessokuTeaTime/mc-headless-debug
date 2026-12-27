import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProjectConfig } from './config.js';
import { waitForGame } from './interaction.js';
import {
  consumeClient,
  createLabSession,
  poolStatus,
  releaseClient,
  warmClient,
} from './lab-pool.js';
import { ownerState } from './ownership.js';
import { RpcClient } from './rpc-client.js';
import {
  createSession,
  destroySession,
  getClientStatus,
  rejectSymlinkPath,
  startClient,
  writeJson,
  type ClientRecord,
} from './sessions.js';

vi.mock('./config.js', () => ({ readProjectConfig: vi.fn() }));
vi.mock('./interaction.js', () => ({ waitForGame: vi.fn() }));
vi.mock('./ownership.js', () => ({ ownerState: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ RpcClient: { fromEndpoint: vi.fn() } }));
vi.mock('./sessions.js', () => ({
  createSession: vi.fn(),
  destroySession: vi.fn(),
  getClientStatus: vi.fn(),
  rejectSymlinkPath: vi.fn(),
  startClient: vi.fn(),
  writeJson: vi.fn(),
}));

const roots: string[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Fixture = {
  root: string;
  dir: string;
  config: string;
  mod: string;
  project: ProjectConfig;
  clients: Map<string, ClientRecord>;
};

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'mchd-lab-pool-'));
  roots.push(root);
  const dir = join(root, 'job');
  const config = join(root, 'mchd.config.yaml');
  const mod = join(root, 'example.jar');
  await writeFile(config, 'schemaVersion: 1\nruntime: explicit\n');
  await writeFile(mod, 'mod-v1');
  const project: ProjectConfig = {
    schemaVersion: 1,
    projectRoot: root,
    artifacts: join(root, 'artifacts'),
    runtime: {
      adapter: 'minecraft-java/test',
      backend: 'native',
      options: { mods: ['example.jar'] },
    },
    endpoint: { host: '127.0.0.1', port: 25570, tokenFile: join(root, '.mchd', 'token') },
    adapters: {},
  };
  const clients = new Map<string, ClientRecord>();
  vi.mocked(readProjectConfig).mockResolvedValue(project);
  vi.mocked(waitForGame).mockResolvedValue({} as never);
  vi.mocked(ownerState).mockResolvedValue('agent');
  vi.mocked(rejectSymlinkPath).mockResolvedValue();
  vi.mocked(writeJson).mockImplementation(async (path, value) => {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  });
  vi.mocked(RpcClient.fromEndpoint).mockResolvedValue({
    call: vi.fn().mockResolvedValue({ menuReady: true }),
  } as never);
  vi.mocked(createSession).mockImplementation(async (_project, session, backend) => {
    const directory = join(root, '.mchd', 'sessions', session);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'session.json'), JSON.stringify({ session, backend, createdAt: 'now' }));
    return { session, backend, createdAt: 'now', directory };
  });
  vi.mocked(startClient).mockImplementation(async (_project, session, target) => {
    const directory = join(root, '.mchd', 'sessions', session, target);
    const mods = join(directory, 'game', 'mods');
    await mkdir(mods, { recursive: true });
    await copyFile(mod, join(mods, 'example.jar'));
    await writeFile(join(mods, 'mchd-bridge.jar'), 'bridge-v1');
    await writeFile(join(directory, 'config.json'), JSON.stringify(project));
    const record: ClientRecord = {
      session,
      target,
      status: 'ready',
      port: 30000,
      config: join(directory, 'config.json'),
      log: join(root, 'artifacts', session, 'runtime.log'),
      startedAt: `started-${session}`,
    };
    clients.set(session, record);
    return record;
  });
  vi.mocked(getClientStatus).mockImplementation(async (_project, session) => {
    const record = clients.get(session);
    if (!record) throw new Error(`Client does not exist: ${session}/alice`);
    return record;
  });
  vi.mocked(destroySession).mockImplementation(async (_project, session) => {
    await rm(join(root, '.mchd', 'sessions', session), { recursive: true, force: true });
    clients.delete(session);
    return { session, destroyed: true, artifacts: [] };
  });
  return { root, dir, config, mod, project, clients };
}

describe('lab client pool', () => {
  it('reuses an unchanged menu client once and marks it spent before returning', async () => {
    const setup = await fixture();
    const first = await warmClient(setup.dir, setup.config);
    const second = await warmClient(setup.dir, setup.config);

    expect(first.reused).toBe(false);
    expect(second).toEqual({ ...first, reused: true });
    expect(startClient).toHaveBeenCalledTimes(1);
    await expect(consumeClient(setup.dir, setup.config)).resolves.toBe(first.session);
    await expect(poolStatus(setup.dir)).resolves.toMatchObject({ session: first.session, status: 'spent' });
    await expect(consumeClient(setup.dir, setup.config)).resolves.toBeUndefined();
    await expect(poolStatus(setup.dir)).resolves.toBeUndefined();
  });

  it('invalidates source JAR content changes even when the path is unchanged', async () => {
    const setup = await fixture();
    const warmed = await warmClient(setup.dir, setup.config);
    await writeFile(setup.mod, 'mod-v2');

    await expect(consumeClient(setup.dir, setup.config)).resolves.toBeUndefined();
    expect(destroySession).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: setup.root }), warmed.session);
    await expect(poolStatus(setup.dir)).resolves.toBeUndefined();
  });

  it('invalidates changes to a staged JAR', async () => {
    const setup = await fixture();
    const warmed = await warmClient(setup.dir, setup.config);
    await writeFile(
      join(setup.root, '.mchd', 'sessions', warmed.session, 'alice', 'game', 'mods', 'example.jar'),
      'tampered',
    );

    await expect(consumeClient(setup.dir, setup.config)).resolves.toBeUndefined();
    expect(destroySession).toHaveBeenCalledTimes(1);
  });

  it('never destroys a session whose private ownership marker does not match', async () => {
    const setup = await fixture();
    const warmed = await warmClient(setup.dir, setup.config);
    await writeFile(
      join(setup.root, '.mchd', 'sessions', warmed.session, '.lab-pool-owner.json'),
      JSON.stringify({ schemaVersion: 1, owner: 'someone-else', session: warmed.session }),
    );

    await expect(consumeClient(setup.dir, setup.config)).resolves.toBeUndefined();
    expect(destroySession).not.toHaveBeenCalled();
    await expect(readFile(join(setup.root, '.mchd', 'sessions', warmed.session, 'session.json'), 'utf8'))
      .resolves.toContain(warmed.session);
  });

  it('returns no client without parsing an absent config when no pool exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mchd-lab-pool-empty-'));
    roots.push(root);
    await expect(consumeClient(join(root, 'job'), join(root, 'missing.yaml'))).resolves.toBeUndefined();
    expect(readProjectConfig).not.toHaveBeenCalled();
  });

  it('discards an old pool when its config is no longer warmable', async () => {
    const setup = await fixture();
    await warmClient(setup.dir, setup.config);
    setup.project.runtime.options = { bridgeOnly: true, build: true };

    await expect(consumeClient(setup.dir, setup.config)).resolves.toBeUndefined();
    expect(destroySession).toHaveBeenCalledTimes(1);
  });

  it('throws for a human-controlled warmed client without spending it', async () => {
    const setup = await fixture();
    const warmed = await warmClient(setup.dir, setup.config);
    vi.mocked(ownerState).mockResolvedValue('human');

    await expect(consumeClient(setup.dir, setup.config)).rejects.toThrow('controlled by a human');
    await expect(poolStatus(setup.dir)).resolves.toMatchObject({ session: warmed.session, status: 'ready' });
    expect(destroySession).not.toHaveBeenCalled();
  });

  it('does not release a live client while ownership needs a human refresh', async () => {
    const setup = await fixture();
    const warmed = await warmClient(setup.dir, setup.config);
    vi.mocked(ownerState).mockResolvedValue('refresh');

    await releaseClient(setup.dir);
    expect(destroySession).not.toHaveBeenCalled();
    await expect(poolStatus(setup.dir)).resolves.toMatchObject({ session: warmed.session, status: 'ready' });
  });

  it('creates an empty spent cold session that release can destroy', async () => {
    const setup = await fixture();
    const session = await createLabSession(setup.dir, setup.project);

    await expect(poolStatus(setup.dir)).resolves.toMatchObject({ session, status: 'spent' });
    expect(startClient).not.toHaveBeenCalled();
    await expect(releaseClient(setup.dir)).resolves.toBeUndefined();
    expect(destroySession).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: setup.root }), session);
  });

  it('cleans up a failed warmup and leaves no reusable record', async () => {
    const setup = await fixture();
    vi.mocked(startClient).mockRejectedValueOnce(new Error('launch failed'));

    await expect(warmClient(setup.dir, setup.config)).rejects.toThrow('launch failed');
    expect(destroySession).toHaveBeenCalledTimes(1);
    await expect(poolStatus(setup.dir)).resolves.toBeUndefined();
  });
});
