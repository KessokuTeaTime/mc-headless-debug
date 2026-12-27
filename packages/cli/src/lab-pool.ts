import { createHash, randomUUID } from 'node:crypto';
import { sha256 } from './comparison.js';
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { readProjectConfig } from './config.js';
import { waitForGame } from './interaction.js';
import { ownerState, type InputOwnerState } from './ownership.js';
import { RpcClient } from './rpc-client.js';
import {
  createSession,
  destroySession,
  getClientStatus,
  rejectSymlinkPath,
  startClient,
  writeJson,
  type ClientRecord,
  type ClientStatus,
} from './sessions.js';

const RECORD = 'lab-pool.json';
const OWNER_MARKER = '.lab-pool-owner.json';
const TARGET = 'alice';

type PoolState = 'creating' | 'warming' | 'ready' | 'spent' | 'failed';

type Digest = { name: string; sha256: string };

type PoolRecord = {
  schemaVersion: 1;
  owner: string;
  session: string;
  projectRoot: string;
  backend: string;
  status: PoolState;
  createdAt: string;
  fingerprint?: string;
  staged?: Digest[];
  instanceConfigSha256?: string;
  clientStartedAt?: string;
  log?: string;
};

export type LabPoolStatus = {
  session: string;
  status: PoolState;
  createdAt: string;
  log?: string;
  clientStatus?: ClientStatus;
};

type WarmInput = {
  config: string;
  project: ProjectConfig;
  fingerprint: string;
  mods: Digest[];
};

type ReadyResult = 'ready' | 'human' | 'mismatch' | 'dead';

function recordPath(dir: string): string {
  if (!isAbsolute(dir)) throw new Error('Lab state directory must be absolute');
  return join(dir, RECORD);
}

function sessionDirectory(record: PoolRecord): string {
  return join(record.projectRoot, '.mchd', 'sessions', record.session);
}

function markerPath(record: PoolRecord): string {
  return join(sessionDirectory(record), OWNER_MARKER);
}

function isPoolRecord(value: unknown): value is PoolRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === 1 &&
    typeof record.owner === 'string' &&
    record.owner.length > 0 &&
    typeof record.session === 'string' &&
    /^lab-[a-f0-9-]+$/.test(record.session) &&
    typeof record.projectRoot === 'string' &&
    isAbsolute(record.projectRoot) &&
    typeof record.backend === 'string' &&
    record.backend.length > 0 &&
    ['creating', 'warming', 'ready', 'spent', 'failed'].includes(String(record.status)) &&
    typeof record.createdAt === 'string'
  );
}

async function regularFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function readRecord(dir: string): Promise<PoolRecord | undefined> {
  const path = recordPath(dir);
  if (!(await regularFile(path))) return undefined;
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return isPoolRecord(value) ? value : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function writeRecord(dir: string, record: PoolRecord): Promise<void> {
  const path = recordPath(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const directory = await lstat(dir);
  if (!directory.isDirectory() || directory.isSymbolicLink()) {
    throw new Error(`Lab state path is not a private directory: ${dir}`);
  }
  await writeJson(path, record);
}

async function removeRecord(dir: string, expected: PoolRecord): Promise<void> {
  const current = await readRecord(dir);
  if (current?.owner === expected.owner && current.session === expected.session) {
    await rm(recordPath(dir), { force: true });
  }
}

async function ownsSession(record: PoolRecord): Promise<boolean> {
  const path = markerPath(record);
  await rejectSymlinkPath(join(record.projectRoot, '.mchd'), path);
  if (!(await regularFile(path))) return false;
  try {
    const marker = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    return marker.owner === record.owner && marker.session === record.session;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}

async function markSession(record: PoolRecord): Promise<void> {
  const path = markerPath(record);
  await rejectSymlinkPath(join(record.projectRoot, '.mchd'), path);
  await writeFile(
    path,
    `${JSON.stringify({ schemaVersion: 1, owner: record.owner, session: record.session })}\n`,
    { flag: 'wx', mode: 0o600 },
  );
}

async function warmInput(config: string): Promise<WarmInput> {
  const resolvedConfig = resolve(config);
  const project = await readProjectConfig(resolvedConfig);
  const options = project.runtime.options;
  const bridgeOnly = options.bridgeOnly === true;
  const configured = options.mods;
  const explicit =
    Array.isArray(configured) &&
    configured.length > 0 &&
    configured.every((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  const emptyMods = configured === undefined || (Array.isArray(configured) && configured.length === 0);
  if (!(explicit && !bridgeOnly) && !(bridgeOnly && options.build === false && emptyMods)) {
    throw new Error('Lab warming requires explicit prebuilt mod JARs or bridgeOnly with build:false');
  }

  const mods: Digest[] = [];
  if (explicit) {
    const names = new Set<string>();
    for (const configuredPath of configured) {
      const path = resolve(project.projectRoot, configuredPath);
      const name = basename(path);
      if (!name.toLowerCase().endsWith('.jar'))
        throw new Error(`Expected a prebuilt mod JAR: ${configuredPath}`);
      const key = name.toLowerCase();
      if (names.has(key) || key === 'mchd-bridge.jar') throw new Error(`Duplicate mod JAR filename: ${name}`);
      names.add(key);
      const info = await stat(path);
      if (!info.isFile()) throw new Error(`Missing prebuilt mod JAR: ${configuredPath}`);
      mods.push({ name, sha256: await sha256(path) });
    }
  }

  const digest = createHash('sha256');
  digest.update('mchd-lab-pool-v1\0');
  digest.update(project.projectRoot);
  digest.update('\0');
  digest.update(await sha256(resolvedConfig));
  for (const mod of mods) digest.update(`\0${mod.name.toLowerCase()}\0${mod.sha256}`);
  return { config: resolvedConfig, project, fingerprint: digest.digest('hex'), mods };
}

async function stagedJars(record: PoolRecord): Promise<Digest[]> {
  const directory = join(sessionDirectory(record), TARGET, 'game', 'mods');
  const entries = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jar'))
    .sort((left, right) => left.name.localeCompare(right.name));
  return Promise.all(
    entries.map(async (entry) => ({
      name: entry.name,
      sha256: await sha256(join(directory, entry.name)),
    })),
  );
}

function sameDigests(left: Digest[] | undefined, right: Digest[]): boolean {
  return (
    left !== undefined &&
    left.length === right.length &&
    left.every((entry, index) => entry.name === right[index]?.name && entry.sha256 === right[index]?.sha256)
  );
}

function validateStaging(configured: Digest[], staged: Digest[]): void {
  const expected = new Map(configured.map((entry) => [entry.name.toLowerCase(), entry.sha256]));
  expected.set(
    'mchd-bridge.jar',
    staged.find((entry) => entry.name.toLowerCase() === 'mchd-bridge.jar')?.sha256 ?? '',
  );
  if (
    staged.length !== expected.size ||
    staged.some((entry) => expected.get(entry.name.toLowerCase()) !== entry.sha256)
  ) {
    throw new Error('Staged mod JARs do not match the configured prebuilt artifacts');
  }
}

function instanceConfig(record: PoolRecord): string {
  return join(sessionDirectory(record), TARGET, 'config.json');
}

async function inputOwner(record: PoolRecord): Promise<InputOwnerState> {
  const instance = await readProjectConfig(instanceConfig(record));
  return ownerState(instance.endpoint);
}

async function menuReady(record: PoolRecord): Promise<boolean> {
  const instance = await readProjectConfig(instanceConfig(record));
  const client = await RpcClient.fromEndpoint(instance.endpoint);
  const lifecycle = await client.call('runtime.lifecycle', {}, 2_000);
  return (
    typeof lifecycle === 'object' &&
    lifecycle !== null &&
    (lifecycle as Record<string, unknown>).menuReady === true
  );
}

async function inspectReady(record: PoolRecord, input: WarmInput): Promise<ReadyResult> {
  if (!(await ownsSession(record))) return 'mismatch';
  if (record.projectRoot !== input.project.projectRoot || record.fingerprint !== input.fingerprint)
    return 'mismatch';
  let client: ClientRecord;
  try {
    client = await getClientStatus(input.project, record.session, TARGET);
  } catch {
    return 'dead';
  }
  if (
    client.status !== 'ready' ||
    client.role === 'server' ||
    client.target !== TARGET ||
    client.startedAt !== record.clientStartedAt ||
    client.log !== record.log
  )
    return 'dead';
  let staged: Digest[];
  try {
    staged = await stagedJars(record);
  } catch {
    return 'mismatch';
  }
  if (!sameDigests(record.staged, staged)) return 'mismatch';
  if (
    !record.instanceConfigSha256 ||
    (await sha256(instanceConfig(record))) !== record.instanceConfigSha256
  ) {
    return 'mismatch';
  }
  if ((await inputOwner(record)) !== 'agent') return 'human';
  try {
    if (!(await menuReady(record))) return 'dead';
  } catch {
    return 'dead';
  }
  return 'ready';
}

async function reclaim(dir: string): Promise<void> {
  await releaseClient(dir);
  if (await readRecord(dir)) {
    throw new Error('The lab session is controlled by a human or awaiting human refresh');
  }
}

function newRecord(project: ProjectConfig, status: PoolState): PoolRecord {
  return {
    schemaVersion: 1,
    owner: randomUUID(),
    session: `lab-${randomUUID()}`,
    projectRoot: resolve(project.projectRoot),
    backend: project.runtime.backend,
    status,
    createdAt: new Date().toISOString(),
  };
}

/** Create an empty session owned by this lab job. It is intentionally never eligible for warming. */
export async function createLabSession(dir: string, project: ProjectConfig): Promise<string> {
  recordPath(dir);
  if (await readRecord(dir)) await reclaim(dir);
  const record = newRecord(project, 'creating');
  await writeRecord(dir, record);
  let created = false;
  try {
    await createSession(project, record.session, project.runtime.backend);
    created = true;
    await markSession(record);
    await writeRecord(dir, { ...record, status: 'spent' });
    return record.session;
  } catch (error) {
    if (created) {
      try {
        await destroySession(project, record.session);
      } catch (cleanup) {
        await writeRecord(dir, { ...record, status: 'failed' });
        throw new AggregateError([error, cleanup], 'Creating and cleaning up the lab session failed');
      }
    }
    await removeRecord(dir, record);
    throw error;
  }
}

/** Prepare or reuse this job's single untouched client at the main menu. */
export async function warmClient(
  dir: string,
  config: string,
): Promise<{ session: string; reused: boolean; log: string }> {
  recordPath(dir);
  let existing = await readRecord(dir);
  if (existing && ['spent', 'creating', 'warming'].includes(existing.status)) {
    await reclaim(dir);
    existing = undefined;
  }

  const input = await warmInput(config);
  if (existing?.status === 'ready') {
    const result = await inspectReady(existing, input);
    if (result === 'ready' && existing.log) {
      return { session: existing.session, reused: true, log: existing.log };
    }
    if (result === 'human') throw new Error('The warmed client is controlled by a human');
    await reclaim(dir);
  } else if (existing) {
    await reclaim(dir);
  }

  const record: PoolRecord = {
    ...newRecord(input.project, 'warming'),
    fingerprint: input.fingerprint,
  };
  await writeRecord(dir, record);
  let created = false;
  try {
    await createSession(input.project, record.session, input.project.runtime.backend);
    created = true;
    await markSession(record);
    const started = await startClient(input.project, record.session, TARGET);
    await writeRecord(dir, { ...record, log: started.log, clientStartedAt: started.startedAt });
    await waitForGame({ config: input.config, session: record.session, target: TARGET }, 'menuReady');
    const client = await getClientStatus(input.project, record.session, TARGET);
    if (client.status !== 'ready' || client.startedAt !== started.startedAt) {
      throw new Error(`Warmed client changed during startup: ${client.status}`);
    }
    if ((await inputOwner(record)) !== 'agent') throw new Error('Warmed client is controlled by a human');
    const staged = await stagedJars(record);
    validateStaging(input.mods, staged);
    const ready: PoolRecord = {
      ...record,
      status: 'ready',
      log: client.log,
      clientStartedAt: client.startedAt,
      staged,
      instanceConfigSha256: await sha256(instanceConfig(record)),
    };
    await writeRecord(dir, ready);
    return { session: ready.session, reused: false, log: ready.log! };
  } catch (error) {
    await writeRecord(dir, { ...record, status: 'failed' });
    try {
      if (created && !(await ownsSession(record))) {
        await destroySession(input.project, record.session);
        await removeRecord(dir, record);
      } else {
        await releaseClient(dir);
      }
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'Warming and cleaning up the lab client failed');
    }
    throw error;
  }
}

/** Spend a matching ready client. This function never launches one. */
export async function consumeClient(dir: string, config: string): Promise<string | undefined> {
  recordPath(dir);
  const record = await readRecord(dir);
  if (!record) return undefined;
  if (record.status === 'spent' || record.status === 'creating' || record.status === 'warming') {
    await reclaim(dir);
    return undefined;
  }
  if (record.status === 'failed') {
    await reclaim(dir);
    return undefined;
  }

  let input: WarmInput;
  try {
    input = await warmInput(config);
  } catch {
    await reclaim(dir);
    return undefined;
  }
  const result = await inspectReady(record, input);
  if (result === 'human') throw new Error('The warmed client is controlled by a human');
  if (result !== 'ready') {
    await reclaim(dir);
    return undefined;
  }
  await writeRecord(dir, { ...record, status: 'spent' });
  let current: ClientRecord;
  try {
    current = await getClientStatus(input.project, record.session, TARGET);
  } catch {
    await reclaim(dir);
    return undefined;
  }
  if (current.status !== 'ready' || current.startedAt !== record.clientStartedAt) {
    await reclaim(dir);
    return undefined;
  }
  if ((await inputOwner(record)) !== 'agent') {
    throw new Error('The warmed client is controlled by a human');
  }
  return record.session;
}

export async function poolStatus(dir: string): Promise<LabPoolStatus | undefined> {
  recordPath(dir);
  const record = await readRecord(dir);
  if (!record || !(await ownsSession(record))) return undefined;
  let clientStatus: ClientStatus | undefined;
  try {
    clientStatus = (await getClientStatus({ projectRoot: record.projectRoot }, record.session, TARGET))
      .status;
  } catch {
    // An empty cold session and a failed start legitimately have no client record.
  }
  return {
    session: record.session,
    status: record.status,
    createdAt: record.createdAt,
    ...(record.log ? { log: record.log } : {}),
    ...(clientStatus ? { clientStatus } : {}),
  };
}

/** Destroy only the session carrying this job's private ownership marker. */
export async function releaseClient(dir: string): Promise<void> {
  recordPath(dir);
  const record = await readRecord(dir);
  if (!record) return;
  if (!(await ownsSession(record))) {
    await removeRecord(dir, record);
    return;
  }
  try {
    const client = await getClientStatus({ projectRoot: record.projectRoot }, record.session, TARGET);
    if (['preparing', 'launching', 'ready', 'stopping'].includes(client.status)) {
      let owner: InputOwnerState;
      try {
        owner = await inputOwner(record);
      } catch {
        // An active client with unreadable ownership state is not safe to terminate.
        return;
      }
      if (owner !== 'agent') return;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (!message.startsWith('Client does not exist:') && !message.startsWith('Session does not exist:')) {
      // Unknown client state is not safe to terminate.
      return;
    }
  }
  try {
    await destroySession({ projectRoot: record.projectRoot }, record.session);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('Session does not exist:')) throw error;
  }
  await removeRecord(dir, record);
}
