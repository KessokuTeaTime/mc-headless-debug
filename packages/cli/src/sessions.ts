import { spawn } from 'node:child_process';
import { inquiry } from './inquiry-budget.js';
import { assertLease,brokerJob } from './service-lease.js';
import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile
} from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { dedicatedSettings, removeSessionNetwork, type LaunchOptions } from './multiplayer.js';

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const LOCK_RETRY_MS = 20;
const LOCK_STALE_MS = 30_000;
const STOP_TIMEOUT_MS = 65_000;

export type SessionRecord = {
  session: string;
  backend: string;
  createdAt: string;
};

export type ClientStatus =
  | 'preparing'
  | 'launching'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'crashed';

export type ClientError = {
  name: string;
  message: string;
  stack?: string;
  code?: string;
};

export type ClientRecord = {
  role?: 'server' | 'client';
  connect?: string;
  username?: string;
  gamePort?: number;
  debugPort?: number;
  session: string;
  target: string;
  status: ClientStatus;
  pid?: number;
  runtimePid?: number;
  port: number;
  config: string;
  log: string;
  startedAt: string;
  logOffset?: number;
  readyAt?: string;
  stoppingAt?: string;
  stoppedAt?: string;
  exitCode?: number;
  error?: ClientError;
};

function isActive(status: ClientStatus): boolean {
  return status === 'preparing'
    || status === 'launching'
    || status === 'ready'
    || status === 'stopping';
}

function checkedName(value: string, kind: string): string {
  if (!NAME.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid ${kind} name: ${value}`);
  }
  return value;
}

type ProjectRoot = Pick<ProjectConfig, 'projectRoot'>;

function sessionsRoot(config: ProjectRoot): string {
  return resolve(config.projectRoot, '.mchd', 'sessions');
}

function sessionDirectory(config: ProjectRoot, session: string): string {
  return join(sessionsRoot(config), checkedName(session, 'session'));
}

export async function rejectSymlinkPath(root: string, target: string): Promise<void> {
  let current = root;
  try {
    if ((await lstat(current)).isSymbolicLink()) {
      throw new Error(`Session path must not contain symlinks: ${current}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const segment of target.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error(`Session path must not contain symlinks: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

export async function instanceConfigPath(
  config: ProjectConfig,
  session: string,
  target: string
): Promise<string> {
  const directory = sessionDirectory(config, session);
  checkedName(target, 'target');
  const path = join(directory, target, 'config.json');
  await rejectSymlinkPath(sessionsRoot(config), path);
  await requireSession(config, session);
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Instance config is not a file: ${session}/${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Client does not exist: ${session}/${target}`);
    }
    throw error;
  }
  return path;
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function withRecordLock<T>(recordPath: string, action: () => Promise<T>): Promise<T> {
  return exclusive(`${recordPath}.lock`, action);
}

// A contender may reap only the specific dead owner's file. A recursive rm
// here could delete a replacement lock acquired by another worker.
export async function exclusive<T>(lock: string, action: () => Promise<T>, wait = true): Promise<T> {
  const owner = `${process.pid}-${randomUUID()}`;
  const pending = `${lock}.${owner}`;
  await mkdir(pending);
  async function release(name: string) {
    await rm(join(lock,name), {force:true});
    await rmdir(lock).catch((error:NodeJS.ErrnoException) => {
      if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code ?? '')) throw error;
    });
  }
  try {
    await writeFile(join(pending,owner),'');
    for (;;) {
      try { await rename(pending,lock); break; }
      catch (error) {
        if (!['EEXIST','ENOTEMPTY','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      try {
        const [entry] = await readdir(lock);
        if (entry && /^\d+-[a-f0-9-]+$/.test(entry) && !processAlive(Number(entry.split('-')[0]))) {
          await release(entry);
          continue;
        }
        if (entry === 'owner' && Date.now() - (await stat(lock)).mtimeMs > LOCK_STALE_MS &&
            !processAlive(Number(await readFile(join(lock,entry),'utf8')))) await release(entry);
        if (!entry) await rmdir(lock);
        else if (!wait) throw new Error(`Resource is busy: ${lock}. Retry after the current operation finishes.`);
      } catch (error) {
        if (!['ENOENT','ENOTEMPTY','EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      await delay(LOCK_RETRY_MS);
    }
  } catch (error) {
    await rm(pending,{recursive:true,force:true});
    throw error;
  }
  try { return await action(); }
  finally { await release(owner); }
}

export async function updateOwnedClientRecord(
  recordPath: string,
  pid: number,
  update: (record: ClientRecord) => ClientRecord
): Promise<ClientRecord | undefined> {
  return withRecordLock(recordPath, async () => {
    const record = await readJson<ClientRecord>(recordPath);
    if (record.pid !== pid) return undefined;
    const next = update(record);
    await writeJson(recordPath, next);
    return next;
  });
}

async function withLock<T>(config: ProjectRoot, action: () => Promise<T>): Promise<T> {
  const root = sessionsRoot(config);
  const lock = join(root, '.lifecycle.lock');
  await rejectSymlinkPath(join(config.projectRoot, '.mchd'), root);
  await mkdir(root, { recursive: true });
  return exclusive(lock, action);
}

async function requireSession(config: ProjectRoot, session: string): Promise<SessionRecord> {
  await rejectSymlinkPath(sessionsRoot(config), sessionDirectory(config, session));
  try {
    return await readJson<SessionRecord>(join(sessionDirectory(config, session), 'session.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Session does not exist: ${session}`);
    }
    throw error;
  }
}

function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function reconciledClient(recordPath: string): Promise<ClientRecord> {
  return withRecordLock(recordPath, async () => {
    const record = await readJson<ClientRecord>(recordPath);
    if (!isActive(record.status) || processAlive(record.pid)) return record;
    const stoppedAt = new Date().toISOString();
    const terminal: ClientRecord = record.status === 'stopping'
      ? { ...record, status: 'stopped', stoppedAt }
      : {
          ...record,
          status: 'crashed',
          stoppedAt,
          error: record.error ?? {
            name: 'ClientProcessError',
            code: 'CLIENT_PROCESS_DIED',
            message: `Client worker process ${record.pid ?? 'unknown'} exited without reporting a result`
          }
        };
    delete terminal.pid;
    await writeJson(recordPath, terminal);
    return terminal;
  });
}

export async function getClientStatus(
  config: ProjectRoot,
  session: string,
  target: string
): Promise<ClientRecord> {
  checkedName(target, 'target');
  return withLock(config, async () => {
    await requireSession(config, session);
    const recordPath = join(sessionDirectory(config, session), target, 'client.json');
    await rejectSymlinkPath(sessionsRoot(config), recordPath);
    try {
      return await reconciledClient(recordPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Client does not exist: ${session}/${target}`);
      }
      throw error;
    }
  });
}

async function availablePort(host: string, occupied: Set<number>): Promise<number> {
  for (;;) {
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    const server = createServer();
    server.once('error', reject);
    server.listen({ host, port: 0, exclusive: true }, () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
    const port = await promise;
    if (!occupied.has(port)) return port;
  }
}

async function usedPorts(root: string): Promise<Set<number>> {
  const ports = new Set<number>();
  let sessions;
  try { sessions = await readdir(root, { withFileTypes: true }); } catch { return ports; }
  for (const session of sessions) {
    if (!session.isDirectory() || session.name.startsWith('.')) continue;
    let targets;
    try { targets = await readdir(join(root, session.name), { withFileTypes: true }); } catch { continue; }
    for (const target of targets) {
      if (!target.isDirectory()) continue;
      try {
        const record = await readJson<ClientRecord>(join(root, session.name, target.name, 'client.json'));
        if (isActive(record.status) && processAlive(record.pid)) {
          ports.add(record.port);
          if (record.gamePort) ports.add(record.gamePort);
          if (record.debugPort) ports.add(record.debugPort);
        }
      } catch { /* incomplete instance */ }
    }
  }
  return ports;
}

export async function createSession(
  config: ProjectConfig,
  session: string,
  backend: string
): Promise<SessionRecord & { directory: string }> {
  checkedName(session, 'session');
  if (!backend.trim()) throw new Error('Backend must not be empty');
  return withLock(config, async () => {
    const directory = sessionDirectory(config, session);
    const path = join(directory, 'session.json');
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Session already exists: ${session}`);
      throw error;
    }
    const record = { session, backend, createdAt: new Date().toISOString() };
    await writeJson(path, record);
    return { ...record, directory };
  });
}

export async function startClient(
  config: ProjectConfig,
  session: string,
  target: string,
  launch: LaunchOptions = {}
): Promise<ClientRecord> {
  inquiry()?.take('launches');
  checkedName(target, 'target');
  await assertLease(join(sessionDirectory(config,session),target));
  return withLock(config, async () => {
    const parent = sessionDirectory(config, session);
    const sessionRecord = await requireSession(config, session);
    for (const [marker, operation] of [['.destroying', 'destroyed'], ['.snapshotting', 'snapshotted']] as const) {
      try {
        await stat(join(parent, marker));
        throw new Error(`Session is being ${operation}: ${session}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const directory = join(parent, target);
    await rejectSymlinkPath(sessionsRoot(config), directory);
    const recordPath = join(directory, 'client.json');
    const role = launch.server ? 'server' : 'client';
    let old: ClientRecord | undefined;
    try {
      old = await reconciledClient(recordPath);
      if ((old.role ?? 'client') !== role) throw new Error(`${target} is not a ${role}`);
      if (isActive(old.status)) {
        throw new Error(`Client is already active: ${session}/${target} (${old.status})`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }

    const artifacts = join(config.artifacts, 'sessions', session, target);
    const occupied = await usedPorts(sessionsRoot(config));
    occupied.add(config.endpoint.port);
    const port = await availablePort('127.0.0.1', occupied);
    const options = { ...config.runtime.options };
    if (launch.audioCapture === true) options.audioCapture = true;
    if ('dedicated' in options || 'sessionNetwork' in options) {
      throw new Error('Use server start or client start --connect to configure a managed server');
    }
    const connect = launch.connect ?? old?.connect;
    const username = launch.username ?? old?.username ?? (connect ? target : undefined);
    let gamePort: number | undefined;
    let backend = sessionRecord.backend;
    if (launch.server) {
      if (connect || username) throw new Error('Dedicated servers cannot join another server');
      occupied.add(port);
      if (backend === 'macos') backend = 'docker';
      if (backend === 'actions') backend = 'native';
      const settings = await dedicatedSettings(config, parent, target, backend,
        backend === 'docker' ? 25565 : await availablePort('127.0.0.1', occupied), launch.server);
      options.dedicated = settings;
      gamePort = settings.port;
    } else if (username !== undefined) {
      if (!/^[A-Za-z0-9_]{1,16}$/.test(username)) throw new Error('Use a player name of 1–16 letters, digits or underscores');
      options.username = username;
      if (connect) {
        checkedName(connect, 'server');
        const serverDir = join(parent, connect);
        await rejectSymlinkPath(parent, serverDir);
        const server = await reconciledClient(join(serverDir, 'client.json'));
        if (server.role !== 'server' || server.status !== 'ready') throw new Error(`Dedicated server ${connect} is not ready`);
        const host = await readJson<ProjectConfig>(join(serverDir, 'config.json'));
        const { alias, network, port: game } = host.runtime.options.dedicated as { alias: string; network: string; port: number };
        options.server = `${network ? alias : '127.0.0.1'}:${game}`;
        if (network) options.sessionNetwork = network;
        for (const entry of await readdir(parent, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name === target) continue;
          const other = await reconciledClient(join(parent, entry.name, 'client.json'));
          if (other.connect === connect && isActive(other.status) && other.username?.toLowerCase() === username.toLowerCase()) {
            throw new Error(`Player ${username} is already connected to ${connect}`);
          }
        }
      }
    }
    if ('jdwpPort' in options) throw new Error('Use runtime.options.debug instead of jdwpPort');
    if (options.debug === true) {
      if (backend === 'wsl') throw new Error('JVM debugging requires native, actions, macos or docker');
      occupied.add(port);
      if (gamePort) occupied.add(gamePort);
      options.jdwpPort = await availablePort('127.0.0.1', occupied);
    }
    await mkdir(directory, { recursive: true });
    await mkdir(artifacts, { recursive: true });
    await rm(join(directory, 'stop.request'), { force: true });
    const instanceConfig: ProjectConfig = {
      ...config,
      artifacts,
      runtime: { ...config.runtime, options, backend },
      endpoint: {
        host: '127.0.0.1',
        port,
        tokenFile: join(directory, 'token')
      }
    };
    const configPath = join(directory, 'config.json');
    const log = join(artifacts, 'runtime.log');
    await writeJson(configPath, instanceConfig);
    const record: ClientRecord = {
      session,
      role,
      ...(connect ? { connect } : {}),
      ...(username ? { username } : {}),
      ...(gamePort ? { gamePort } : {}),
      ...(typeof options.jdwpPort === 'number' ? { debugPort: options.jdwpPort } : {}),
      target,
      status: 'preparing',
      port,
      config: configPath,
      log,
      startedAt: new Date().toISOString()
    };
    await writeJson(recordPath, record);

    const logHandle = await open(log, 'a');
    try {
      const jsWorker = fileURLToPath(new URL('./session-worker.js', import.meta.url));
      const sourceWorker = fileURLToPath(new URL('./session-worker.ts', import.meta.url));
      let worker = jsWorker;
      try { await stat(worker); } catch { worker = sourceWorker; }
      const args = worker.endsWith('.ts')
        ? ['--import', import.meta.resolve('tsx'), worker, configPath, recordPath]
        : [worker, configPath, recordPath];
      const child = spawn(process.execPath, args, {
        cwd: config.projectRoot,
        detached: true,
        stdio: ['ignore', logHandle.fd, logHandle.fd],
        env: { ...process.env, MCHD_LEASE:undefined, MCHD_BROKER_PID:brokerJob.getStore()?String(process.pid):undefined, MCHD_SESSION_DIRECTORY: directory }
      });
      child.unref();
      if (!child.pid) throw new Error(`Failed to start client: ${session}/${target}`);
      const owned = { ...record, pid: child.pid, logOffset: (await logHandle.stat()).size };
      await withRecordLock(recordPath, () => writeJson(recordPath, owned));
      return owned;
    } finally {
      await logHandle.close();
    }
  });
}

async function requestClientStop(
  config: ProjectRoot,
  session: string,
  target: string
): Promise<ClientRecord> {
  return withLock(config, async () => {
    checkedName(target, 'target');
    await requireSession(config, session);
    const directory = join(sessionDirectory(config, session), target);
    const recordPath = join(directory, 'client.json');
    await rejectSymlinkPath(sessionsRoot(config), recordPath);
    let record: ClientRecord;
    try {
      record = await reconciledClient(recordPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Client does not exist: ${session}/${target}`);
      }
      throw error;
    }
    if (!isActive(record.status)) return record;

    const stopping = await withRecordLock(recordPath, async () => {
      const current = await readJson<ClientRecord>(recordPath);
      if (!isActive(current.status) || current.status === 'stopping') return current;
      const next: ClientRecord = {
        ...current,
        status: 'stopping',
        stoppingAt: new Date().toISOString()
      };
      await writeJson(recordPath, next);
      return next;
    });
    await writeFile(join(directory, 'stop.request'), 'stop\n', { mode: 0o600 });
    return stopping;
  });
}

export async function stopClient(config: ProjectRoot, session: string, target: string): Promise<ClientRecord> {
  await assertLease(join(sessionDirectory(config,session),checkedName(target,'target')));
  const requested = await requestClientStop(config, session, target);
  if (!isActive(requested.status)) return requested;
  const workerPid = requested.pid;
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  const recordPath = join(sessionDirectory(config, session), target, 'client.json');
  while (Date.now() < deadline) {
    const current = await readJson<ClientRecord>(recordPath);
    if (!isActive(current.status) && !processAlive(workerPid)) return current;
    if (!processAlive(workerPid)) return getClientStatus(config, session, target);
    await delay(LOCK_RETRY_MS);
  }

  throw new Error(
    `Client did not stop within ${STOP_TIMEOUT_MS}ms: ${session}/${target}; `
    + `see ${requested.log}`
  );
}

async function checkLeases(config:ProjectRoot,session:string){
  const root=sessionDirectory(config,session);
  for(const entry of await readdir(root,{withFileTypes:true}))if(entry.isDirectory())await assertLease(join(root,entry.name));
}

export async function beginSessionSnapshot(config: ProjectConfig, session: string): Promise<void> {
  await checkLeases(config,session);
  await withLock(config, async () => {
    const directory = sessionDirectory(config, session);
    await requireSession(config, session);
    try {
      await writeFile(join(directory, '.snapshotting'), `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`Session is already being snapshotted: ${session}`);
      }
      throw error;
    }
  });
}

export async function endSessionSnapshot(config: ProjectConfig, session: string): Promise<void> {
  await withLock(config, () => rm(join(sessionDirectory(config, session), '.snapshotting'), { force: true }));
}

export async function stopSession(config: ProjectRoot, session: string): Promise<{ session: string; stopped: ClientRecord[] }> {
  await checkLeases(config,session);
  const targets = await withLock(config, async () => {
    await requireSession(config, session);
    return (await readdir(sessionDirectory(config, session), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  });
  const stopped = await Promise.all(targets.map((target) => stopClient(config, session, target)));
  await withLock(config, async () => {
    const directory = sessionDirectory(config, session);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const record = await reconciledClient(join(directory, entry.name, 'client.json'));
      if (isActive(record.status)) return;
    }
    await removeSessionNetwork(directory);
  });
  return { session, stopped };
}

export async function listSessions(config: ProjectConfig): Promise<Array<SessionRecord & { clients: ClientRecord[] }>> {
  return withLock(config, async () => {
    let entries;
    try { entries = await readdir(sessionsRoot(config), { withFileTypes: true }); } catch { return []; }
    const result: Array<SessionRecord & { clients: ClientRecord[] }> = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try {
        const session = await readJson<SessionRecord>(join(sessionsRoot(config), entry.name, 'session.json'));
        const children = await readdir(join(sessionsRoot(config), entry.name), { withFileTypes: true });
        const clients: ClientRecord[] = [];
        for (const child of children) {
          if (!child.isDirectory()) continue;
          try {
            const recordPath = join(sessionsRoot(config), entry.name, child.name, 'client.json');
            clients.push(await reconciledClient(recordPath));
          } catch { /* incomplete target */ }
        }
        result.push({ ...session, clients: clients.sort((a, b) => a.target.localeCompare(b.target)) });
      } catch { /* incomplete session */ }
    }
    return result;
  });
}

// Only the private installation copies are reproducible. Never prune game/,
// snapshots, artifacts, or the shared installer cache.
export async function pruneSession(config: ProjectConfig, session: string, apply = false) {
  if(apply)await checkLeases(config,session);
  return withLock(config, async () => {
    await requireSession(config, session);
    const root = sessionDirectory(config, session);
    for (const marker of ['.snapshotting', '.destroying']) {
      if (await markerExists(join(root, marker))) throw new Error(`Session busy: ${session}`);
    }
    const paths: string[] = [];
    for (const entry of await readdir(root, {withFileTypes:true})) {
      if (!entry.isDirectory()) continue;
      const directory = join(root, checkedName(entry.name, 'target'));
      const record = await reconciledClient(join(directory,'client.json'));
      if (record.session !== session || record.target !== entry.name || record.status !== 'stopped' || record.runtimePid) {
        throw new Error(`Pruning requires stopped targets: ${entry.name} (${record.status})`);
      }
      for (const copy of await readdir(directory, {withFileTypes:true})) {
        if (copy.isDirectory() && /^minecraft-[a-f0-9]{24}(?:\.partial)?$/.test(copy.name)) {
          paths.push(join(directory,copy.name));
        }
      }
    }
    if (apply) for (const path of paths) await rm(path,{recursive:true});
    return {session, applied:apply, paths};
  });
}

async function markerExists(path: string) {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function destroySession(config: ProjectRoot, session: string): Promise<{ session: string; destroyed: true; artifacts: string[] }> {
  await checkLeases(config,session);
  const marker = join(sessionDirectory(config, session), '.destroying');
  await withLock(config, async () => {
    await requireSession(config, session);
    try {
      await stat(join(sessionDirectory(config, session), '.snapshotting'));
      throw new Error(`Session is being snapshotted: ${session}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await writeFile(marker, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`Session is already being destroyed: ${session}`);
      }
      throw error;
    }
  });
  try {
    const { stopped } = await stopSession(config, session);
    return await withLock(config, async () => {
      await requireSession(config, session);
      await rm(sessionDirectory(config, session), { recursive: true });
      return {
        session,
        destroyed: true,
        artifacts: stopped.map((client) => dirname(client.log))
      };
    });
  } catch (error) {
    await withLock(config, () => rm(marker, { force: true }));
    throw error;
  }
}
