import { lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProjectConfig } from './config.js';
import { createSession, type ClientRecord } from './sessions.js';
import { createStoppedSnapshot, snapshot, stageSnapshotFork } from './snapshot.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mchd-snapshot-'));
  roots.push(root);
  const path = join(root, 'mchd.config.yaml');
  await writeFile(
    path,
    `
schemaVersion: 1
projectRoot: .
artifacts: artifacts
runtime:
  adapter: fixture/java
  backend: native
  options:
    gameVersion: 1.21.4
endpoint:
  host: 127.0.0.1
  port: 25570
  tokenFile: .mchd/token
`,
  );
  const config = await readProjectConfig(path);
  await createSession(config, 'worlds', 'native');
  const target = join(root, '.mchd', 'sessions', 'worlds', 'alice');
  await mkdir(join(target, 'game', 'saves', 'test'), { recursive: true });
  await writeFile(join(target, 'game', 'options.txt'), 'renderDistance:8\n');
  await writeFile(join(target, 'game', 'saves', 'test', 'level.dat'), 'original');
  await mkdir(join(root, 'artifacts', 'sessions', 'worlds', 'alice'), { recursive: true });
  await writeFile(join(root, 'artifacts', 'sessions', 'worlds', 'alice', 'runtime.log'), 'keep');
  const instance = {
    ...config,
    artifacts: join(root, 'artifacts', 'sessions', 'worlds', 'alice'),
    endpoint: { ...config.endpoint, tokenFile: join(target, 'token') },
  };
  const configPath = join(target, 'config.json');
  await writeFile(configPath, JSON.stringify(instance));
  const record: ClientRecord = {
    session: 'worlds',
    target: 'alice',
    status: 'stopped',
    port: 25571,
    config: configPath,
    log: join(instance.artifacts, 'runtime.log'),
    startedAt: new Date(0).toISOString(),
    stoppedAt: new Date(1).toISOString(),
  };
  await writeFile(join(target, 'client.json'), JSON.stringify(record));
  return { root, path, game: join(target, 'game') };
}

describe('session snapshots', () => {
  it('can create a checkpoint while intentionally leaving the source stopped', async () => {
    const { path, game } = await fixture();
    await expect(
      createStoppedSnapshot({ config: path, session: 'worlds' }, 'offline'),
    ).resolves.toMatchObject({ name: 'offline', session: 'worlds' });
    const record = JSON.parse(await readFile(join(game, '..', 'client.json'), 'utf8'));
    expect(record.status).toBe('stopped');
  });

  it('refuses to checkpoint a world after a nonzero runtime exit', async () => {
    const { path, game } = await fixture();
    const record = join(game, '..', 'client.json');
    const state = JSON.parse(await readFile(record, 'utf8'));
    await writeFile(record, JSON.stringify({ ...state, exitCode: 143 }));
    await expect(snapshot({ config: path, session: 'worlds' }, 'create', 'unsafe')).rejects.toThrow(
      'Unclean shutdown',
    );
    expect(await snapshot({ config: path, session: 'worlds' }, 'list')).toEqual([]);
  });
  it('restores game saves and settings while retaining artifacts and a safety backup', async () => {
    const { root, path, game } = await fixture();
    await snapshot({ config: path, session: 'worlds' }, 'create', 'before-test');
    await writeFile(join(game, 'options.txt'), 'renderDistance:2\n');
    await writeFile(join(game, 'saves', 'test', 'level.dat'), 'changed');

    const restored = (await snapshot({ config: path, session: 'worlds' }, 'restore', 'before-test')) as {
      backup: string;
    };

    expect(await readFile(join(game, 'options.txt'), 'utf8')).toBe('renderDistance:8\n');
    expect(await readFile(join(game, 'saves', 'test', 'level.dat'), 'utf8')).toBe('original');
    expect(await readFile(join(restored.backup, 'targets', 'alice', 'game', 'options.txt'), 'utf8')).toBe(
      'renderDistance:2\n',
    );
    expect(
      await readFile(join(root, 'artifacts', 'sessions', 'worlds', 'alice', 'runtime.log'), 'utf8'),
    ).toBe('keep');
  });

  it('stages two copy-on-write-safe isolated branches without changing the source', async () => {
    const { root, path, game } = await fixture();
    await snapshot({ config: path, session: 'worlds' }, 'create', 'fork-point');

    await expect(
      stageSnapshotFork({ config: path, session: 'worlds' }, 'fork-point', 'left'),
    ).resolves.toEqual({ session: 'left', targets: ['alice'] });
    await expect(
      stageSnapshotFork({ config: path, session: 'worlds' }, 'fork-point', 'right'),
    ).resolves.toEqual({ session: 'right', targets: ['alice'] });

    const left = join(root, '.mchd', 'sessions', 'left', 'alice', 'game', 'options.txt');
    const right = join(root, '.mchd', 'sessions', 'right', 'alice', 'game', 'options.txt');
    const source = join(game, 'options.txt');
    expect((await lstat(left)).ino).not.toBe((await lstat(right)).ino);
    expect((await lstat(left)).ino).not.toBe((await lstat(source)).ino);
    await writeFile(left, 'renderDistance:3\n');
    await writeFile(right, 'renderDistance:5\n');
    expect(await readFile(source, 'utf8')).toBe('renderDistance:8\n');
    expect(await readFile(left, 'utf8')).toBe('renderDistance:3\n');
    expect(await readFile(right, 'utf8')).toBe('renderDistance:5\n');
  });

  it('refuses unsafe, partial, duplicate, and runtime-mismatched fork inputs', async () => {
    const unsafe = await fixture();
    await snapshot({ config: unsafe.path, session: 'worlds' }, 'create', 'point');
    const unsafeFile = join(
      unsafe.root,
      '.mchd',
      'snapshots',
      'worlds',
      'point',
      'targets',
      'alice',
      'game',
      'options.txt',
    );
    await rm(unsafeFile);
    await symlink(join(unsafe.game, 'options.txt'), unsafeFile);
    await expect(
      stageSnapshotFork({ config: unsafe.path, session: 'worlds' }, 'point', 'unsafe-branch'),
    ).rejects.toThrow('symlinks');

    const partial = await fixture();
    await snapshot({ config: partial.path, session: 'worlds' }, 'create', 'point');
    await rm(join(partial.root, '.mchd', 'snapshots', 'worlds', 'point', 'targets', 'alice', 'game'), {
      recursive: true,
    });
    await expect(
      stageSnapshotFork({ config: partial.path, session: 'worlds' }, 'point', 'partial-branch'),
    ).rejects.toThrow('missing');

    const duplicate = await fixture();
    await snapshot({ config: duplicate.path, session: 'worlds' }, 'create', 'point');
    const manifestPath = join(duplicate.root, '.mchd', 'snapshots', 'worlds', 'point', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.targets.push(manifest.targets[0]);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(
      stageSnapshotFork({ config: duplicate.path, session: 'worlds' }, 'point', 'duplicate-branch'),
    ).rejects.toThrow('Duplicate snapshot target');

    const mismatch = await fixture();
    await snapshot({ config: mismatch.path, session: 'worlds' }, 'create', 'point');
    await writeFile(
      mismatch.path,
      `
schemaVersion: 1
projectRoot: .
artifacts: artifacts
runtime:
  adapter: fixture/java
  backend: native
  options:
    gameVersion: 1.21.5
endpoint:
  host: 127.0.0.1
  port: 25570
  tokenFile: .mchd/token
`,
    );
    await expect(
      stageSnapshotFork({ config: mismatch.path, session: 'worlds' }, 'point', 'mismatch-branch'),
    ).rejects.toThrow('runtime differs');
  });

  it('never removes a pre-existing branch when fork creation fails', async () => {
    const { root, path } = await fixture();
    await snapshot({ config: path, session: 'worlds' }, 'create', 'point');
    const config = await readProjectConfig(path);
    const branch = await createSession(config, 'existing', 'native');
    await writeFile(join(branch.directory, 'keep'), 'owned elsewhere');

    await expect(stageSnapshotFork({ config: path, session: 'worlds' }, 'point', 'existing')).rejects.toThrow(
      'already exists',
    );
    expect(await readFile(join(branch.directory, 'keep'), 'utf8')).toBe('owned elsewhere');
    expect(join(branch.directory).startsWith(root)).toBe(true);
  });

  it('lists version and topology metadata and rejects unsafe names', async () => {
    const { path } = await fixture();
    await expect(snapshot({ config: path, session: 'worlds' }, 'create', '../escape')).rejects.toThrow(
      'Invalid snapshot name',
    );
    await snapshot({ config: path, session: 'worlds' }, 'create', 'stable');
    await expect(snapshot({ config: path, session: 'worlds' }, 'create', 'stable')).rejects.toThrow(
      'already exists',
    );
    await expect(snapshot({ config: path, session: 'worlds' }, 'list')).resolves.toMatchObject([
      {
        name: 'stable',
        session: 'worlds',
        versionMetadata: { schemaVersion: 1, runtime: { adapter: 'fixture/java' } },
        targets: [{ target: 'alice', game: true }],
      },
    ]);
  });
});
