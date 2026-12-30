import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { rpcRequestSchema } from '@mc-headless-debug/protocol';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve
} from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { loadConfiguredAdapter } from './adapters.js';
import type { RuntimeOptions } from './runtime.js';
import { DedicatedServerClock } from './server-clock.js';

const COMMAND_TIMEOUT_MS = 30_000;
const GRACEFUL_STOP_MS = 10_000;

interface DedicatedOptions {
  jar: string;
  network: string;
  alias: string;
  eula: boolean;
  port: number;
  mods: string[];
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`runtime.options.dedicated.${name} must be a non-empty string`);
  }
  return value;
}

function readDedicatedOptions(config: ProjectConfig): DedicatedOptions {
  const value = config.runtime.options.dedicated;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('runtime.options.dedicated must be an object');
  }
  const options = value as Record<string, unknown>;
  const jar = requiredString(options.jar, 'jar');
  if (!isAbsolute(jar)) {
    throw new Error('runtime.options.dedicated.jar must be an absolute path');
  }
  if (options.eula !== true && options.eula !== false) {
    throw new Error('runtime.options.dedicated.eula must be a boolean');
  }
  if (!Number.isInteger(options.port) || (options.port as number) < 1 || (options.port as number) > 65_535) {
    throw new Error('runtime.options.dedicated.port must be an integer from 1 to 65535');
  }
  if (options.mods !== undefined && (!Array.isArray(options.mods)
    || options.mods.some((entry) => typeof entry !== 'string' || entry.length === 0))) {
    throw new Error('runtime.options.dedicated.mods must be an array of paths');
  }
  return {
    jar,
    network: config.runtime.backend === 'docker' ? requiredString(options.network, 'network') : '',
    alias: requiredString(options.alias, 'alias'),
    eula: options.eula,
    port: options.port as number,
    mods: (options.mods ?? []) as string[]
  };
}

async function requireRegularFile(path: string, description: string): Promise<void> {
  let metadata: Stats;
  try {
    metadata = await stat(path);
    await access(path, constants.R_OK);
  } catch {
    throw new Error(`${description} is not a readable local file: ${path}`);
  }
  if (!metadata.isFile()) {
    throw new Error(`${description} is not a readable local file: ${path}`);
  }
}

async function acceptedEula(path: string): Promise<boolean> {
  try {
    return /^\s*eula\s*=\s*true\s*$/mi.test(await readFile(path, 'utf8'));
  } catch {
    return false;
  }
}

async function rejectSymlink(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      throw new Error(`Dedicated game path must not be a symlink: ${path}`);
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

function properties(options: DedicatedOptions, backend: string): string {
  return [
    'allow-flight=true',
    'difficulty=peaceful',
    'spawn-protection=0',
    'pause-when-empty-seconds=-1',
    'enable-rcon=false',
    'enforce-secure-profile=false',
    'force-gamemode=true',
    'gamemode=creative',
    'generate-structures=false',
    'level-name=world',
    'level-type=minecraft:flat',
    'max-players=20',
    'motd=mc-headless-debug fixture',
    'online-mode=false',
    'simulation-distance=2',
    `server-ip=${backend === 'native' ? '127.0.0.1' : ''}`,
    `server-port=${options.port}`,
    'spawn-animals=false',
    'spawn-monsters=false',
    'spawn-npcs=false',
    'view-distance=2',
    'white-list=false',
    ''
  ].join('\n');
}

async function stageGame(
  gameDirectory: string,
  projectRoot: string,
  options: DedicatedOptions,
  backend: string
): Promise<void> {
  await requireRegularFile(options.jar, 'Dedicated server jar');
  if (!options.jar.toLowerCase().endsWith('.jar')) {
    throw new Error('runtime.options.dedicated.jar must name a .jar file');
  }
  await Promise.all(options.mods.map((mod) => requireRegularFile(
    isAbsolute(mod) ? mod : resolve(projectRoot, mod),
    'Dedicated server mod'
  )));
  const modNames = options.mods.map((mod) => basename(mod).toLowerCase());
  if (new Set(modNames).size !== modNames.length) {
    throw new Error('Dedicated server mods must have unique basenames');
  }

  await rejectSymlink(gameDirectory);
  await mkdir(gameDirectory, { recursive: true, mode: 0o700 });
  const eulaFile = join(gameDirectory, 'eula.txt');
  const serverJar = join(gameDirectory, 'server.jar');
  const serverProperties = join(gameDirectory, 'server.properties');
  const modsDirectory = join(gameDirectory, 'mods');
  await Promise.all([
    rejectSymlink(eulaFile),
    rejectSymlink(serverJar),
    rejectSymlink(serverProperties),
    rejectSymlink(modsDirectory)
  ]);
  if (!options.eula && !(await acceptedEula(eulaFile))) {
    throw new Error(
      'Minecraft EULA acceptance is required. Read https://www.minecraft.net/eula before using --accept-eula.'
    );
  }
  if (options.eula) await writeFile(eulaFile, 'eula=true\n', { mode: 0o600 });

  if (resolve(options.jar) !== resolve(serverJar)) await copyFile(options.jar, serverJar);
  await writeFile(serverProperties, properties(options, backend), { mode: 0o600 });
  await rm(modsDirectory, { recursive: true, force: true });
  if (options.mods.length > 0) {
    await mkdir(modsDirectory, { recursive: true, mode: 0o700 });
    for (const configuredPath of options.mods) {
      const source = isAbsolute(configuredPath)
        ? configuredPath
        : resolve(projectRoot, configuredPath);
      await copyFile(source, join(modsDirectory, basename(source)));
    }
  }
}

function constantTimeEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes);
}

function cleanConsoleLine(line: string): string {
  const plain = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  // Modern dedicated servers wrap command feedback in a system chat log entry.
  return plain.replace(/^\[[^\]]+\]\s*(?:\[[^\]]+\]\s*)?(?::\s*)?/, '').replace(/^System chat: /, '').trim();
}

class ConsoleCommands {
  private active: {
    marker: string;
    lines: string[];
    resolve: (lines: string[]) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
  } | undefined;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly input: NodeJS.WritableStream) {}

  accept(line: string): void {
    const active = this.active;
    if (!active) return;
    if (line.includes(active.marker)) {
      clearTimeout(active.timeout);
      this.active = undefined;
      active.resolve(active.lines);
      return;
    }
    const cleaned = cleanConsoleLine(line);
    if (cleaned.length > 0) active.lines.push(cleaned);
  }

  execute(command: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<string[]> {
    if (command.length === 0 || command.includes('\n') || command.includes('\r')) {
      return Promise.reject(new Error('Server command must be one non-empty line'));
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(new Error('Server command timeout must be a positive integer'));
    }

    const deadline = performance.now() + timeoutMs;
    const { promise, resolve, reject } = Promise.withResolvers<string[]>();
    let expired = false;
    const queueTimeout = setTimeout(() => {
      expired = true;
      reject(new Error(`Dedicated server command timed out: ${command}`));
    }, timeoutMs);
    queueTimeout.unref();
    const operation = this.queue.then(async () => {
      if (expired) return;
      clearTimeout(queueTimeout);
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        reject(new Error(`Dedicated server command timed out: ${command}`));
        return;
      }
      try {
        resolve(await this.executeNow(command, remaining));
      } catch (error) {
        reject(error);
      }
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return promise;
  }

  close(error = new Error('Dedicated server exited before the command completed')): void {
    this.closed = true;
    if (this.active) {
      clearTimeout(this.active.timeout);
      const active = this.active;
      this.active = undefined;
      active.reject(error);
    }
  }

  private executeNow(command: string, timeoutMs: number): Promise<string[]> {
    if (this.closed) return Promise.reject(new Error('Dedicated server is not running'));
    const { promise, resolve, reject } = Promise.withResolvers<string[]>();
    const marker = `mchd_${randomBytes(4).toString('hex')}`;
    const timeout = setTimeout(() => {
      if (this.active?.marker === marker) this.active = undefined;
      reject(new Error(`Dedicated server command timed out: ${command}`));
    }, timeoutMs);
    timeout.unref();
    this.active = {
      marker,
      lines: [],
      resolve,
      reject,
      timeout
    };
    this.input.write(
      `${command}\nscoreboard players list ${marker}\n`,
      (error?: Error | null) => {
        if (!error || this.active?.marker !== marker) return;
        clearTimeout(timeout);
        this.active = undefined;
        reject(error);
      }
    );
    return promise;
  }
}

function consumeLines(
  stream: NodeJS.ReadableStream,
  destination: NodeJS.WritableStream,
  onLine: (line: string) => void,
  onReady: () => void
): void {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    destination.write(chunk);
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf('\n');
      if (newline < 0) break;
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (/Done \([^)]*\)! For help/i.test(line)) onReady();
      onLine(line);
    }
  });
}

async function listen(server: Server, port: number, host: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onError = (error: Error) => reject(error);
  server.once('error', onError);
  server.listen(port, host, () => {
    server.off('error', onError);
    resolve();
  });
  await promise;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  await promise;
}

function createControlServer(
  token: string,
  dispatch: (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ) => Promise<unknown>
): Server {
  return createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.setTimeout(COMMAND_TIMEOUT_MS + 2_000, () => socket.destroy());
    let input = '';
    socket.on('data', (chunk: string) => {
      input += chunk;
      if (input.length > 1_048_576) {
        socket.destroy(new Error('Dedicated control request is too large'));
        return;
      }
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      socket.pause();
      void (async () => {
        let id = 'invalid';
        try {
          const request = rpcRequestSchema.parse(JSON.parse(input.slice(0, newline)));
          id = request.id;
          if (!constantTimeEqual(request.token, token)) throw new Error('Dedicated control authentication failed');
          socket.setTimeout(request.timeoutMs + 2_000, () => socket.destroy());
          const result = await dispatch(request.method, request.params, request.timeoutMs);
          socket.end(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          socket.end(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } })}\n`);
        }
      })();
    });
  });
}

function childExit(child: ChildProcessWithoutNullStreams): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  child.once('error', reject);
  child.once('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  return promise;
}

async function runAndWait(command: string, args: string[]): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const child = spawn(command, args, { stdio: 'ignore' });
  child.once('error', () => resolve());
  child.once('exit', () => resolve());
  await promise;
}

function dockerImage(config: ProjectConfig, javaVersion: number): string {
  const platform = config.runtime.options.dockerPlatform;
  if (platform !== undefined && platform !== 'linux/amd64' && platform !== 'linux/arm64') {
    throw new Error('runtime.options.dockerPlatform must be linux/amd64 or linux/arm64');
  }
  // The server can be the first instance; don't depend on a client-built image.
  const configured = config.runtime.options.dockerImage;
  return configured === undefined ? `eclipse-temurin:${javaVersion}-jre-noble` : requiredString(configured, 'dockerImage');
}

async function launchArguments(
  config: ProjectConfig,
  options: DedicatedOptions,
  gameDirectory: string
): Promise<{ command: string; args: string[]; containerName?: string }> {
  const port = config.runtime.options.jdwpPort;
  const debug = Number.isInteger(port)
    ? [`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${port}`] : [];
  if (config.runtime.backend === 'native') {
    const configuredJava = config.runtime.options.java;
    const java = configuredJava === undefined
      ? (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java')
      : requiredString(configuredJava, 'java');
    return { command: java, args: [...debug, '-jar', 'server.jar', 'nogui'] };
  }
  if (config.runtime.backend !== 'docker') {
    throw new Error(
      `Dedicated servers only support local native or private Docker mode, not ${config.runtime.backend}`
    );
  }

  const adapter = await loadConfiguredAdapter(config);
  const java = adapter.manifest.requirements.java;
  if (!Number.isInteger(java) || (java as number) < 1) {
    throw new Error(`Adapter ${adapter.manifest.id} does not declare requirements.java`);
  }
  const containerName = `mchd-dedicated-${randomBytes(12).toString('hex')}`;
  const args = [
    'run', '--rm', '--init', '--interactive',
    '--name', containerName,
    '--network', options.network,
    '--network-alias', options.alias,
    '--mount', `type=bind,src=${gameDirectory},dst=/game`,
    '--workdir', '/game',
    '--entrypoint', 'java'
  ];
  const platform = config.runtime.options.dockerPlatform;
  if (typeof platform === 'string') args.push('--platform', platform);
  args.push(dockerImage(config, java as number), ...debug, '-jar', 'server.jar', 'nogui');
  return { command: 'docker', args, containerName };
}

/** Supervise an isolated Minecraft Java dedicated server. */
export async function runDedicated(
  config: ProjectConfig,
  options: RuntimeOptions = {}
): Promise<number> {
  if (config.endpoint.host !== '127.0.0.1' && config.endpoint.host !== '::1') {
    throw new Error('Dedicated control endpoint must be loopback-only');
  }
  if (config.runtime.backend !== 'native' && config.runtime.backend !== 'docker') {
    throw new Error(
      `Dedicated servers only support local native or private Docker mode, not ${config.runtime.backend}`
    );
  }
  const dedicated = readDedicatedOptions(config);
  if (config.runtime.backend === 'docker'
    && ['host', 'none'].includes(dedicated.network.toLowerCase())) {
    throw new Error('Dedicated Docker servers require a private Docker network');
  }
  if (config.runtime.backend === 'native' && dedicated.port === config.endpoint.port) {
    throw new Error('Dedicated game and control ports must be different in native mode');
  }
  const stateDirectory = resolve(options.stateDirectory ?? join(config.projectRoot, '.mchd'));
  const gameDirectory = join(stateDirectory, 'game');
  await stageGame(gameDirectory, config.projectRoot, dedicated, config.runtime.backend);

  const token = randomBytes(32).toString('hex');
  await mkdir(dirname(config.endpoint.tokenFile), { recursive: true, mode: 0o700 });
  await writeFile(config.endpoint.tokenFile, `${token}\n`, { mode: 0o600 });
  await chmod(config.endpoint.tokenFile, 0o600);
  let child: ChildProcessWithoutNullStreams | undefined;
  let commands: ConsoleCommands | undefined;
  let clock: DedicatedServerClock | undefined;
  let ready = false;
  let stopRequested = false;
  let stopPromise: Promise<void> | undefined;
  let exited: Promise<number> | undefined;
  let containerName: string | undefined;

  const control = createControlServer(token, async (method, params, timeoutMs) => {
    if (!ready || !commands || !clock) throw new Error('Dedicated server is not ready');
    if (method === 'server.command') {
      if (typeof params.command !== 'string') {
        throw new Error('Dedicated server expects server.command with a command string');
      }
      return await commands.execute(params.command, timeoutMs);
    }
    if (method === 'execution.status') return await clock.status(timeoutMs);
    if (method === 'execution.pause') return await clock.pause(params, timeoutMs);
    if (method === 'execution.resume') return await clock.resume(params, timeoutMs);
    if (method === 'execution.step') return await clock.step(params, timeoutMs);
    throw new Error(`Dedicated server does not support RPC method ${method}`);
  });
  await listen(control, config.endpoint.port, config.endpoint.host);

  const stop = (): Promise<void> => {
    stopRequested = true;
    if (!child || !exited) return Promise.resolve();
    stopPromise ??= (async () => {
      if (child!.exitCode !== null) return;
      child!.stdin.write('stop\n');
      const gracefulDeadline = Promise.withResolvers<false>();
      const gracefulTimer = setTimeout(
        () => gracefulDeadline.resolve(false),
        GRACEFUL_STOP_MS
      );
      gracefulTimer.unref();
      const graceful = await Promise.race([
        exited!.then(() => true, () => true),
        gracefulDeadline.promise
      ]);
      clearTimeout(gracefulTimer);
      if (graceful) return;
      if (containerName) {
        await runAndWait('docker', ['stop', '--time', '5', containerName]);
        if (child!.exitCode === null) {
          await runAndWait('docker', ['kill', containerName]);
        }
      } else {
        child!.kill('SIGTERM');
      }
      const terminationDeadline = Promise.withResolvers<false>();
      const terminationTimer = setTimeout(
        () => terminationDeadline.resolve(false),
        5_000
      );
      terminationTimer.unref();
      const terminated = await Promise.race([
        exited!.then(() => true, () => true),
        terminationDeadline.promise
      ]);
      clearTimeout(terminationTimer);
      if (!terminated && child!.exitCode === null) child!.kill('SIGKILL');
    })();
    return stopPromise;
  };
  const handleStop = () => { void stop().catch(() => undefined); };
  process.once('SIGINT', handleStop);
  process.once('SIGTERM', handleStop);

  try {
    const launch = await launchArguments(config, dedicated, gameDirectory);
    containerName = launch.containerName;
    if (containerName && config.runtime.options.jdwpPort) config.runtime.options.debugContainer = containerName;
    await options.onState?.('launching');
    child = spawn(launch.command, launch.args, {
      cwd: gameDirectory,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    exited = childExit(child);
    child.stdin.on('error', () => undefined);
    if (child.pid === undefined) return await exited;
    commands = new ConsoleCommands(child.stdin);
    clock = new DedicatedServerClock((command, timeoutMs) => commands!.execute(command, timeoutMs));
    const { promise: becameReady, resolve: resolveReady } = Promise.withResolvers<void>();
    const markReady = () => resolveReady();
    consumeLines(child.stdout, process.stdout, (line) => commands?.accept(line), markReady);
    consumeLines(child.stderr, process.stderr, (line) => commands?.accept(line), markReady);
    await options.onProcess?.(child.pid);
    if (stopRequested) void stop();

    const first = await Promise.race([
      becameReady.then(() => ({ kind: 'ready' as const })),
      exited.then((exitCode) => ({ kind: 'exit' as const, exitCode }))
    ]);
    if (first.kind === 'exit') return first.exitCode;
    ready = true;
    if (!stopRequested) await options.onState?.('ready');
    if (stopRequested) void stop();
    return await exited;
  } finally {
    ready = false;
    commands?.close();
    process.off('SIGINT', handleStop);
    process.off('SIGTERM', handleStop);
    if (child && child.exitCode === null) await stop();
    await closeServer(control);
  }
}

