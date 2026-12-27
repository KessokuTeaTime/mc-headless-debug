import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { projectConfigSchema, type ProjectConfig } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { readProjectConfig } from './config.js';
import {
  beginSessionSnapshot,
  createSession,
  endSessionSnapshot,
  getClientStatus,
  listSessions,
  startClient,
  destroySession,
  stopSession,
  type ClientRecord,
} from './sessions.js';
import type { TargetOptions } from './target.js';
import type { LaunchOptions } from './multiplayer.js';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const READY_TIMEOUT_MS = 900_000;

const snapshotTargetSchema = z.object({
  target: z.string(),
  game: z.boolean(),
  client: z.object({
    role: z.enum(['server', 'client']).optional(),
    connect: z.string().optional(),
    username: z.string().optional(),
  }),
  config: projectConfigSchema,
});

const dedicatedRuntimeSchema = z
  .object({
    jar: z.string(),
    mods: z.array(z.string()).optional(),
  })
  .loose();

const snapshotManifestSchema = z.object({
  format: z.literal(1),
  name: z.string(),
  session: z.string(),
  createdAt: z.string(),
  sessionMetadata: z.object({ backend: z.string(), createdAt: z.string() }),
  versionMetadata: z.object({
    schemaVersion: z.literal(1),
    runtime: projectConfigSchema.shape.runtime,
  }),
  targets: z.array(snapshotTargetSchema),
});

type SnapshotTarget = z.infer<typeof snapshotTargetSchema>;
type SnapshotManifest = z.infer<typeof snapshotManifestSchema>;

function checkedName(value: string | undefined, kind: string): string {
  if (!value || !NAME.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid ${kind} name: ${value ?? ''}`);
  }
  return value;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function rejectSymlinks(path: string): Promise<void> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) throw new Error(`Snapshot content must not contain symlinks: ${path}`);
  if (!entry.isDirectory()) return;
  for (const child of await readdir(path)) await rejectSymlinks(join(path, child));
}

async function rejectPathSymlinks(root: string, path: string): Promise<void> {
  const suffix = relative(root, path);
  if (suffix.startsWith('..') || resolve(root, suffix) !== resolve(path)) {
    throw new Error(`Snapshot path escapes the project: ${path}`);
  }
  let current = root;
  for (const segment of suffix.split(/[\\/]/).filter(Boolean)) {
    current = join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error(`Snapshot path must not contain symlinks: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

async function cloneTree(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    preserveTimestamps: true,
    mode: constants.COPYFILE_FICLONE,
    filter: async (path) => {
      const item = await lstat(path);
      if (!item.isFile() && !item.isDirectory()) throw new Error(`Invalid snapshot entry: ${path}`);
      return true;
    },
  });
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function roots(config: ProjectConfig, session: string) {
  const state = resolve(config.projectRoot, '.mchd');
  return {
    session: join(state, 'sessions', session),
    snapshots: join(state, 'snapshots', session),
    backups: join(state, 'snapshot-backups', session),
  };
}

async function manifestAt(path: string): Promise<SnapshotManifest> {
  await rejectSymlinks(path);
  const parsed = snapshotManifestSchema.safeParse(
    JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8')),
  );
  if (
    !parsed.success ||
    parsed.data.session !== basename(dirname(path)) ||
    parsed.data.name !== basename(path)
  ) {
    throw new Error(`Invalid snapshot metadata: ${path}`);
  }
  const names = new Set<string>();
  for (const target of parsed.data.targets) {
    checkedName(target.target, 'target');
    if (names.has(target.target)) throw new Error(`Duplicate snapshot target: ${target.target}`);
    names.add(target.target);
  }
  return parsed.data;
}

async function waitReady(config: ProjectConfig, session: string, target: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const record = await getClientStatus(config, session, target);
    if (record.status === 'ready') return;
    if (record.status === 'crashed' || record.status === 'stopped') {
      throw new Error(`Target failed to restart: ${session}/${target} (${record.status})`);
    }
    await delay(50);
  }
  throw new Error(`Target did not become ready within ${READY_TIMEOUT_MS}ms: ${session}/${target}`);
}

async function flush(config: ProjectConfig, session: string) {
  const { stopped } = await stopSession(config, session);
  const failed = stopped.find(
    (record) => record.status !== 'stopped' || (record.exitCode !== undefined && record.exitCode !== 0),
  );
  if (failed)
    throw new Error(`Unclean shutdown for ${failed.target}; check ${failed.log} before snapshot operations`);
}

async function restart(config: ProjectConfig, session: string, records: ClientRecord[]): Promise<void> {
  const active = records.filter(
    (record) =>
      record.status === 'preparing' ||
      record.status === 'launching' ||
      record.status === 'ready' ||
      record.status === 'stopping',
  );
  active.sort(
    (a, b) => Number((b.role ?? 'client') === 'server') - Number((a.role ?? 'client') === 'server'),
  );
  for (const record of active) {
    const instance = JSON.parse(await readFile(record.config, 'utf8')) as ProjectConfig;
    if ((record.role ?? 'client') === 'server') {
      const dedicated = instance.runtime.options['dedicated'] as { jar: string; mods?: string[] } | undefined;
      if (!dedicated) throw new Error(`Missing dedicated server metadata: ${session}/${record.target}`);
      await startClient(config, session, record.target, {
        server: {
          jar: dedicated.jar,
          ...(dedicated.mods ? { mods: dedicated.mods } : {}),
          eula: false,
        },
      });
    } else {
      await startClient(config, session, record.target, {
        audioCapture: instance.runtime.options.audioCapture === true,
        ...(record.connect ? { connect: record.connect } : {}),
        ...(record.username ? { username: record.username } : {}),
      });
    }
    await waitReady(config, session, record.target);
  }
}

async function capture(
  config: ProjectConfig,
  session: string,
  name: string,
  directory: string,
  records: ClientRecord[],
  backend: string,
  createdAt: string,
): Promise<SnapshotManifest> {
  const temporary = join(dirname(directory), `.${name}.${process.pid}.${Date.now()}.tmp`);
  await mkdir(join(temporary, 'targets'), { recursive: true, mode: 0o700 });
  try {
    const targets: SnapshotTarget[] = [];
    for (const record of records.sort((a, b) => a.target.localeCompare(b.target))) {
      const source = join(roots(config, session).session, record.target, 'game');
      const game = await exists(source);
      if (game) {
        await rejectSymlinks(source);
        await cp(source, join(temporary, 'targets', record.target, 'game'), {
          recursive: true,
          errorOnExist: true,
          preserveTimestamps: true,
        });
      }
      const instance = JSON.parse(await readFile(record.config, 'utf8')) as ProjectConfig;
      targets.push({
        target: record.target,
        game,
        client: {
          ...(record.role ? { role: record.role } : {}),
          ...(record.connect ? { connect: record.connect } : {}),
          ...(record.username ? { username: record.username } : {}),
        },
        config: instance,
      });
    }
    const manifest: SnapshotManifest = {
      format: 1,
      name,
      session,
      createdAt: new Date().toISOString(),
      sessionMetadata: { backend, createdAt },
      versionMetadata: {
        schemaVersion: config.schemaVersion,
        runtime: config.runtime,
      },
      targets,
    };
    await writeJson(join(temporary, 'manifest.json'), manifest);
    await rename(temporary, directory);
    return manifest;
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

async function restoreGames(
  config: ProjectConfig,
  session: string,
  snapshotDirectory: string,
  manifest: SnapshotManifest,
  backupRoot: string,
): Promise<void> {
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const staged = new Map<string, string>();
  const backups = new Map<string, string>();
  const installed: string[] = [];
  try {
    for (const target of manifest.targets) {
      if (!target.game) continue;
      const source = join(snapshotDirectory, 'targets', target.target, 'game');
      const stage = join(
        roots(config, session).session,
        target.target,
        `.game.restore.${process.pid}.${Date.now()}`,
      );
      await mkdir(dirname(stage), { recursive: true, mode: 0o700 });
      await cp(source, stage, { recursive: true, errorOnExist: true, preserveTimestamps: true });
      staged.set(target.target, stage);
    }
    for (const target of manifest.targets) {
      const game = join(roots(config, session).session, target.target, 'game');
      const backup = join(backupRoot, 'targets', target.target, 'game');
      if (await exists(game)) {
        await mkdir(dirname(backup), { recursive: true, mode: 0o700 });
        await rename(game, backup);
        backups.set(target.target, backup);
      }
      const stage = staged.get(target.target);
      if (stage) {
        await rename(stage, game);
        installed.push(target.target);
      }
    }
    await writeJson(join(backupRoot, 'restore.json'), {
      snapshot: manifest.name,
      session,
      restoredAt: new Date().toISOString(),
    });
  } catch (error) {
    for (const target of installed.reverse()) {
      await rm(join(roots(config, session).session, target, 'game'), { recursive: true, force: true });
    }
    for (const [target, backup] of [...backups].reverse()) {
      await rename(backup, join(roots(config, session).session, target, 'game'));
    }
    throw error;
  } finally {
    await Promise.all([...staged.values()].map((path) => rm(path, { recursive: true, force: true })));
  }
}

type ForkPlan = {
  target: string;
  source: string;
  launch: LaunchOptions;
};

type PreparedFork = {
  config: ProjectConfig;
  branch: string;
  createdAt: string;
  targets: string[];
  plans: ForkPlan[];
};

function unmanagedRuntimeOptions(options: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...options };
  for (const key of ['dedicated', 'jdwpPort', 'server', 'sessionNetwork', 'username', 'audioCapture']) delete copy[key];
  return copy;
}

async function forkPlans(
  config: ProjectConfig,
  session: string,
  snapshotName: string,
): Promise<{ backend: string; targets: string[]; plans: ForkPlan[] }> {
  const paths = roots(config, session);
  const directory = join(paths.snapshots, snapshotName);
  await rejectPathSymlinks(config.projectRoot, directory);
  await rejectPathSymlinks(config.projectRoot, paths.session);

  const current = (await listSessions(config)).find((item) => item.session === session);
  if (!current) throw new Error(`Session does not exist: ${session}`);
  if (!(await exists(directory))) throw new Error(`Snapshot does not exist: ${session}/${snapshotName}`);
  const manifest = await manifestAt(directory);
  if (
    manifest.sessionMetadata.createdAt !== current.createdAt ||
    manifest.sessionMetadata.backend !== current.backend
  ) {
    throw new Error('Snapshot creation identity differs from this session');
  }
  if (
    manifest.versionMetadata.schemaVersion !== config.schemaVersion ||
    manifest.versionMetadata.runtime.adapter !== config.runtime.adapter ||
    !isDeepStrictEqual(manifest.versionMetadata.runtime, config.runtime)
  ) {
    throw new Error('Snapshot runtime differs from the supplied config');
  }
  if (manifest.targets.length === 0) throw new Error('Snapshot has no targets');

  const expectedNames = manifest.targets.map((target) => target.target).sort();
  const targetRoot = join(directory, 'targets');
  const snapshotEntries = await readdir(targetRoot, { withFileTypes: true });
  const snapshotNames = snapshotEntries.map((entry) => entry.name).sort();
  if (
    !isDeepStrictEqual(snapshotNames, expectedNames) ||
    snapshotEntries.some((entry) => !entry.isDirectory() || entry.isSymbolicLink())
  ) {
    throw new Error('Snapshot target files are incomplete or inconsistent');
  }

  const sourceEntries = await readdir(paths.session, { withFileTypes: true });
  if (sourceEntries.some((entry) => entry.isSymbolicLink())) {
    throw new Error(`Session path must not contain symlinks: ${paths.session}`);
  }
  const sourceNames = sourceEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const records = current.clients;
  const recordNames = records.map((record) => record.target).sort();
  if (!isDeepStrictEqual(sourceNames, expectedNames) || !isDeepStrictEqual(recordNames, expectedNames)) {
    throw new Error('Snapshot topology differs from this session');
  }
  if (new Set(recordNames).size !== recordNames.length) throw new Error('Duplicate session target records');

  const manifestByName = new Map(manifest.targets.map((target) => [target.target, target]));
  const plans: ForkPlan[] = [];
  for (const record of records) {
    const target = manifestByName.get(record.target);
    if (!target) throw new Error(`Snapshot target is missing: ${record.target}`);
    if (!target.game) throw new Error(`Snapshot game is missing: ${record.target}`);
    const source = join(targetRoot, record.target, 'game');
    const sourceEntry = await lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error(`Snapshot game is missing: ${record.target}`);
      throw error;
    });
    if (!sourceEntry.isDirectory() || sourceEntry.isSymbolicLink()) {
      throw new Error(`Snapshot game is not a safe directory: ${record.target}`);
    }

    const role = record.role ?? 'client';
    if (
      (target.client.role ?? 'client') !== role ||
      target.client.connect !== record.connect ||
      target.client.username !== record.username ||
      record.session !== session ||
      record.target !== target.target
    ) {
      throw new Error(`Snapshot target metadata differs from this session: ${record.target}`);
    }
    if (record.connect) {
      const server = manifestByName.get(record.connect);
      if (!server || (server.client.role ?? 'client') !== 'server') {
        throw new Error(`Snapshot connect target is not a server: ${record.target}/${record.connect}`);
      }
    }

    const expectedConfig = join(paths.session, record.target, 'config.json');
    if (resolve(record.config) !== expectedConfig) {
      throw new Error(`Session config path is inconsistent: ${record.target}`);
    }
    await rejectPathSymlinks(config.projectRoot, expectedConfig);
    const configEntry = await lstat(expectedConfig);
    if (!configEntry.isFile() || configEntry.isSymbolicLink()) {
      throw new Error(`Session config is not a safe file: ${record.target}`);
    }
    const instance = projectConfigSchema.parse(JSON.parse(await readFile(expectedConfig, 'utf8')));
    const expectedBackend =
      role === 'server' && current.backend === 'macos'
        ? 'docker'
        : role === 'server' && current.backend === 'actions'
          ? 'native'
          : current.backend;
    if (
      instance.schemaVersion !== config.schemaVersion ||
      instance.projectRoot !== config.projectRoot ||
      instance.runtime?.adapter !== config.runtime.adapter ||
      instance.runtime.backend !== expectedBackend ||
      !isDeepStrictEqual(unmanagedRuntimeOptions(instance.runtime.options), unmanagedRuntimeOptions(config.runtime.options))
    ) {
      throw new Error(`Session runtime differs from the supplied config: ${record.target}`);
    }
    const savedRuntime = target.config?.runtime;
    if (
      !savedRuntime ||
      savedRuntime.adapter !== config.runtime.adapter ||
      !isDeepStrictEqual(unmanagedRuntimeOptions(savedRuntime.options), unmanagedRuntimeOptions(config.runtime.options))
    ) {
      throw new Error(`Snapshot target runtime is inconsistent: ${record.target}`);
    }

    let launch: LaunchOptions;
    if (role === 'server') {
      const dedicated = dedicatedRuntimeSchema.safeParse(instance.runtime.options['dedicated']);
      const savedDedicated = dedicatedRuntimeSchema.safeParse(target.config.runtime.options['dedicated']);
      if (!dedicated.success || !savedDedicated.success) {
        throw new Error(`Missing dedicated server metadata: ${session}/${record.target}`);
      }
      if (
        dedicated.data.jar !== savedDedicated.data.jar ||
        !isDeepStrictEqual(dedicated.data.mods ?? [], savedDedicated.data.mods ?? [])
      ) {
        throw new Error(`Dedicated server launch metadata is inconsistent: ${record.target}`);
      }
      launch = {
        server: {
          jar: dedicated.data.jar,
          ...(dedicated.data.mods ? { mods: dedicated.data.mods } : {}),
          eula: false,
        },
      };
    } else {
      launch = {
        ...(savedRuntime.options.audioCapture === true ? { audioCapture: true } : {}),
        ...(record.connect ? { connect: record.connect } : {}),
        ...(record.username ? { username: record.username } : {}),
      };
    }
    plans.push({ target: record.target, source, launch });
  }
  plans.sort(
    (a, b) =>
      Number(Boolean(b.launch.server)) - Number(Boolean(a.launch.server)) || a.target.localeCompare(b.target),
  );
  return { backend: current.backend, targets: expectedNames, plans };
}

async function cleanOwnedFork(prepared: PreparedFork): Promise<void> {
  const directory = roots(prepared.config, prepared.branch).session;
  try {
    const identity = JSON.parse(await readFile(join(directory, 'session.json'), 'utf8')) as {
      session?: string;
      createdAt?: string;
    };
    if (identity.session !== prepared.branch || identity.createdAt !== prepared.createdAt) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const recordPath = join(directory, entry.name, 'client.json');
      if (!(await exists(recordPath)))
        await rm(join(directory, entry.name), { recursive: true, force: true });
    }
    await destroySession(prepared.config, prepared.branch);
  } catch (error) {
    throw new Error(`Could not safely clean up branch ${prepared.branch}`, { cause: error });
  }
}

async function prepareFork(options: TargetOptions, name: string, branch: string): Promise<PreparedFork> {
  const config = await readProjectConfig(options.config);
  const session = checkedName(options.session, 'session');
  const snapshotName = checkedName(name, 'snapshot');
  const branchName = checkedName(branch, 'session');
  if (options.target) throw new Error('Snapshots operate on the complete session, not one target');
  if (branchName === session) throw new Error('Snapshot branch must be a fresh session');
  const validated = await forkPlans(config, session, snapshotName);
  const branchDirectory = roots(config, branchName).session;
  await rejectPathSymlinks(config.projectRoot, branchDirectory);
  const created = await createSession(config, branchName, validated.backend);
  const prepared: PreparedFork = {
    config,
    branch: branchName,
    createdAt: created.createdAt,
    targets: validated.targets,
    plans: validated.plans,
  };
  try {
    for (const plan of prepared.plans) {
      await cloneTree(plan.source, join(branchDirectory, plan.target, 'game'));
    }
    return prepared;
  } catch (error) {
    await cleanOwnedFork(prepared);
    throw error;
  }
}

/** @internal Creates a stopped, launchable filesystem stage without synthetic client records. */
export async function stageSnapshotFork(
  options: TargetOptions,
  name: string,
  branch: string,
): Promise<{ session: string; targets: string[] }> {
  const prepared = await prepareFork(options, name, branch);
  return { session: prepared.branch, targets: prepared.targets };
}

export async function forkSnapshot(
  options: TargetOptions,
  name: string,
  branch: string,
  experiment?: { target: string; mods?: string[] | undefined },
): Promise<{ session: string; targets: string[] }> {
  const prepared = await prepareFork(options, name, branch);
  try {
    // Validate the unmodified source first. Only disposable, single-client branches
    // can opt into JDI or substitute a pinned list of prebuilt mod artifacts.
    if (experiment) {
      const [plan] = prepared.plans;
      if (prepared.plans.length !== 1 || plan?.target !== experiment.target || plan.launch.server || plan.launch.connect)
        throw new Error('Causal debugging requires a single local client checkpoint');
      const runtime = prepared.config.runtime.options;
      runtime.debug = true;
      if (experiment.mods) {
        runtime.build = false;
        runtime.mods = experiment.mods;
      }
    }
    for (const plan of prepared.plans) {
      await startClient(prepared.config, prepared.branch, plan.target, plan.launch);
      await waitReady(prepared.config, prepared.branch, plan.target);
    }
    return { session: prepared.branch, targets: prepared.targets };
  } catch (error) {
    await cleanOwnedFork(prepared);
    throw error;
  }
}

async function snapshotOperation(
  options: TargetOptions,
  action: 'create' | 'restore' | 'list',
  name: string | undefined,
  restartAfter: boolean,
): Promise<unknown> {
  const config = await readProjectConfig(options.config);
  const session = checkedName(options.session, 'session');
  if (options.target) throw new Error('Snapshots operate on the complete session, not one target');
  const paths = roots(config, session);
  const found = (await listSessions(config)).find((item) => item.session === session);
  if (!found) throw new Error(`Session does not exist: ${session}`);

  if (action === 'list') {
    let entries;
    try {
      entries = await readdir(paths.snapshots, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const manifests: SnapshotManifest[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      manifests.push(await manifestAt(join(paths.snapshots, entry.name)));
    }
    return manifests;
  }

  const snapshotName = checkedName(name, 'snapshot');
  await mkdir(paths.snapshots, { recursive: true, mode: 0o700 });
  await beginSessionSnapshot(config, session);

  const current = (await listSessions(config)).find((item) => item.session === session);
  if (!current) {
    await endSessionSnapshot(config, session);
    throw new Error(`Session does not exist: ${session}`);
  }
  const records = current.clients;
  let operationError: unknown;
  try {
    const directory = join(paths.snapshots, snapshotName);
    if (action === 'create') {
      if (await exists(directory)) throw new Error(`Snapshot already exists: ${session}/${snapshotName}`);
      await flush(config, session);
      return await capture(
        config,
        session,
        snapshotName,
        directory,
        records,
        current.backend,
        current.createdAt,
      );
    }
    if (!(await exists(directory))) throw new Error(`Snapshot does not exist: ${session}/${snapshotName}`);
    const manifest = await manifestAt(directory);
    if (
      manifest.sessionMetadata.createdAt !== current.createdAt ||
      manifest.targets.length !== records.length ||
      manifest.targets.some((t) => !records.some((r) => r.target === t.target && r.role === t.client.role))
    ) {
      throw new Error('Snapshot topology differs from this session');
    }
    await flush(config, session);
    const backup = join(paths.backups, `${snapshotName}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    await restoreGames(config, session, directory, manifest, backup);
    return { ...manifest, restored: true, backup };
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    await endSessionSnapshot(config, session);
    if (restartAfter) {
      try {
        const stopped = (await listSessions(config)).find((item) => item.session === session)?.clients ?? [];
        await restart(
          config,
          session,
          records.filter((r) => stopped.some((s) => s.target === r.target && s.status === 'stopped')),
        );
      } catch (restartError) {
        if (!operationError) throw restartError;
      }
    }
  }
}

export async function snapshot(
  options: TargetOptions,
  action: 'create' | 'restore' | 'list',
  name?: string,
): Promise<unknown> {
  return snapshotOperation(options, action, name, true);
}

export async function createStoppedSnapshot(options: TargetOptions, name: string): Promise<unknown> {
  return snapshotOperation(options, 'create', name, false);
}
