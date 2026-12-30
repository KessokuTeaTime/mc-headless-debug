import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { createConnection } from 'node:net';
import { basename as pathBasename, dirname, join, resolve } from 'node:path';
import yauzl from 'yauzl';
import { createServer, type Socket } from 'node:net';
import { stageInstallation, stageJar, templateKey } from './cache.js';
import { runInstaller } from './host-backends.js';
import { gameCacheDirectory } from '@mc-headless-debug/engine';
import { seedMinecraft, type ResourcePlan, type SeedStats } from './seed.js';
import { configureClientOptions } from './client-options.js';
import {
  resolveHostBackend,
  type BackendOptions
} from './host-backends.js';
import { silentAudioEnvironment } from '@mc-headless-debug/engine';
import type {
  AdapterContext,
  PreparedRuntime,
  RuntimeAdapter,
  RuntimeProcess
} from '@mc-headless-debug/engine';

const HMC_VERSION = '2.10.0';
const HMC_FILENAME = `headlessmc-launcher-${HMC_VERSION}.jar`;
const HMC_URL = `https://github.com/3arthqu4ke/headlessmc/releases/download/${HMC_VERSION}/${HMC_FILENAME}`;
export const MINECRAFT_CAPABILITIES = [
  'runtime.status',
  'runtime.metrics',
  'audio.inspect',
  'audio.status',
  'audio.record',
  'audio.start',
  'audio.stop',
  'runtime.lifecycle',
  'runtime.stop',
  'execution.status',
  'execution.pause',
  'execution.resume',
  'execution.step',
  'execution.break',
  'execution.wait',
  'execution.changes',
  'execution.trace',
  'execution.clear',
  'clock.status',
  'clock.freeze',
  'clock.advance',
  'clock.rate',
  'clock.resume',
  'clock.break',
  'clock.wait',
  'clock.clear',
  'clock.capture',
  'world.create',
  'world.open',
  'world.leave',
  'resources.reload',
  'world.configure',
  'world.publish',
  'world.inspect',
  'block.inspect',
  'command.execute',
  'player.get',
  'player.list',
  'player.configure',
  'player.input',
  'player.useBlock',
  'chat.send',
  'player.inventory',
  'entity.query',
  'entity.spawn',
  'entity.configure',
  'entity.remove',
  'gui.inspect',
  'gui.trace',
  'gui.observe',
  'gui.hover',
  'gui.scale',
  'gui.open',
  'gui.click',
  'gui.slot',
  'gui.key',
  'gui.type',
  'input.dispatch',
  'input.burst',
  'input.state',
  'window.resize',
  'screenshot.capture',
  'wait.ticks',
  'wait.until',
  'wait.frames'
];


export interface MinecraftLoaderSpec {
  id: string;
  displayName: string;
  version: string;
  installCommand: string;
  installerUrl?: string;
  installerArguments?: string[];
  profileRegex: string;
  metadata: string;
  bridgeArtifact: string;
  bridgeTask: string;
}

export interface MinecraftAdapterSpec {
  gameVersion: string;
  javaVersion: number;
  packageDirectory: string;
  bridgeSourceDirectory: string;
  dockerPlatform?: BackendOptions['dockerPlatform'];
  loaders: Record<string, MinecraftLoaderSpec>;
}

interface AdapterOptions extends BackendOptions {
  debugMappings?: string;
  cacheDirectory?: string;
  build?: boolean;
  bridgeOnly?: boolean;
  audioCapture?: boolean;
  buildCommand?: string[];
  mods?: string[];
  username?: string;
  language?: string;
  guiScale?: number;
  server?: string;
}

export function createMinecraftJavaAdapter(
  spec: MinecraftAdapterSpec,
  loaderId: string
): RuntimeAdapter {
  const loader = spec.loaders[loaderId];
  if (!loader) {
    throw new Error(`Unknown Minecraft ${spec.gameVersion} loader: ${loaderId}`);
  }
  return {
    manifest: {
      schemaVersion: 1,
      id: `minecraft-java/${spec.gameVersion}/${loader.id}`,
      displayName: `Minecraft Java ${spec.gameVersion} + ${loader.displayName}`,
      engineApi: 1,
      target: {
        game: 'minecraft-java',
        gameVersion: spec.gameVersion,
        loader: loader.id,
        loaderVersion: loader.version
      },
      capabilities: MINECRAFT_CAPABILITIES,
      requirements: {
        java: spec.javaVersion,
        display: 'xvfb-or-container'
      }
    },
    async doctor(context) {
      return doctor(context, spec.javaVersion);
    },
    async detect(context) {
      const options = readOptions(context);
      if (options.bridgeOnly) {
        return { score: 100, reason: 'Bridge-only runtime is configured' };
      }
      if (options.mods && options.mods.length > 0) {
        return { score: 100, reason: 'Explicit mod artifacts are configured' };
      }
      const gradle = join(context.projectRoot, gradleExecutable());
      return await exists(gradle)
        ? { score: 80, reason: 'Gradle wrapper found' }
        : { score: 0, reason: 'No mod artifacts or Gradle wrapper found' };
    },
    async prefetch(context, checkOnly) {
      if (checkOnly) return inspectInstallation(context, spec, loader);
      const { report } = await prepareInstallation(context, spec, loader, true);
      return report;
    },
    async prepare(context) {
      return prepare(context, spec, loader);
    },
    async launch(context, runtime) {
      return launch(context, runtime);
    }
  };
}

async function stageClient(context: AdapterContext, options: AdapterOptions, spec: MinecraftAdapterSpec,
  loader: MinecraftLoaderSpec, gameDirectory: string, hmcDirectory: string) {
  const modsDirectory = join(gameDirectory, 'mods');
  await clearStaleSession(context);
  await rm(modsDirectory, { recursive: true, force: true });
  await Promise.all([
    mkdir(modsDirectory, { recursive: true }),
    mkdir(hmcDirectory, { recursive: true }),
    mkdir(context.artifactsDirectory, { recursive: true }),
    mkdir(dirname(context.endpoint.tokenFile), { recursive: true })
  ]);

  await configureClientOptions(gameDirectory, options);
  if (spec.gameVersion === '1.21.1' && loader.id === 'fabric') {
    const target = join(gameDirectory, 'mchd-trace.tiny');
    await rm(target, { force: true });
    const source = options.debugMappings
      ? resolve(context.projectRoot, options.debugMappings)
      : await localLoomMappings(spec.gameVersion);
    if (source) await copyFile(source, target, constants.COPYFILE_EXCL);
  }

  if (!options.bridgeOnly && options.build !== false && !options.mods) {
    const command = options.buildCommand
      ?? [join(context.projectRoot, gradleExecutable()), 'build'];
    await run(command[0]!, command.slice(1), context.projectRoot, silentAudioEnvironment);
  }

  const modArtifacts = options.bridgeOnly ? [] : options.mods?.map((path) => resolve(context.projectRoot, path))
    ?? await discoverModArtifacts(context.projectRoot, loader.metadata);
  if (modArtifacts.length === 0 && !options.bridgeOnly) {
    throw new Error(`No ${loader.id} mod artifacts were found`);
  }
  const names = new Set(['mchd-bridge.jar']);
  for (const path of modArtifacts) {
    const name = pathBasename(path).toLowerCase();
    if (names.has(name)) throw new Error(`Duplicate mod JAR filename: ${name}. Select one artifact per mod.`);
    names.add(name);
  }
  for (const artifact of modArtifacts) {
    await copyFile(artifact, join(modsDirectory, pathBasename(artifact)));
  }

  const bridge = await prepareBridge(spec, loader);
  await copyFile(bridge, join(modsDirectory, 'mchd-bridge.jar'));
}

function installation(context: AdapterContext, spec: MinecraftAdapterSpec, loader: MinecraftLoaderSpec, checkOnly: boolean) {
  const options = readOptions(context);
  const container = ['docker', 'macos'].includes(context.runtime.backend);
  const dockerPlatform = options.dockerPlatform ?? (container ? spec.dockerPlatform : undefined);
  const cache = options.cacheDirectory ? resolve(context.projectRoot, options.cacheDirectory) : gameCacheDirectory();
  const identity = [HMC_VERSION, spec.gameVersion, spec.javaVersion, loader.id, loader.version,
    loader.installerUrl, loader.installerArguments, context.runtime.backend,
    dockerPlatform, options.dockerImage, options.distribution, process.platform, process.arch];
  const platform = container || context.runtime.backend === 'wsl' ? 'linux'
    : process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'windows' : 'linux';
  const architecture = dockerPlatform?.split('/')[1] ?? process.arch;
  const resources: ResourcePlan = { platform, architecture, checkOnly, loaderManaged: [], missing: [], bytes: 0 };
  return { options, cache, dockerPlatform, identity, resources };
}

async function inspectInstallation(context: AdapterContext, spec: MinecraftAdapterSpec, loader: MinecraftLoaderSpec) {
  const { cache, identity, resources } = installation(context, spec, loader, true);
  const root = join(cache, templateKey(identity));
  const mc = join(root, 'minecraft');
  const versions = join(mc, 'versions');
  const blockers: string[] = [];
  for (const jar of [HMC_FILENAME, ...(spec.javaVersion >= 25 ? ['asm-9.11.jar'] : [])]) {
    if (!await exists(join(cache, 'launcher', jar))) blockers.push(jar);
  }
  if (!await exists(join(root, '.installed'))) blockers.push('template not prepared');
  const metadata = join(versions, spec.gameVersion, `${spec.gameVersion}.json`);
  if (!await exists(metadata)) blockers.push('missing version metadata');
  else {
    const profile = new RegExp(loader.profileRegex);
    const id = (await readdir(versions)).find(name => profile.test(name));
    if (!id || !await exists(join(versions, id, `${id}.json`))) blockers.push('missing loader profile');
    await seedMinecraft(mc, spec.gameVersion, context.signal, undefined, [], resources);
    if (resources.missing.length) blockers.push('missing or damaged game resources');
  }
  resources.missing.sort((a,b) => a.path.localeCompare(b.path));
  return { cache, offlineCacheReady: !blockers.length, blockers, resources,
    estimatedBytes: blockers.includes('missing version metadata') || resources.missing.some(f => f.path.startsWith('assets/indexes/')) ? null : resources.bytes };
}

async function prepareInstallation(context: AdapterContext, spec: MinecraftAdapterSpec, loader: MinecraftLoaderSpec, prefetch: boolean) {
  const start = performance.now();
  const timings = { prerequisitesMs: 0, metadataMs: 0, resourcesMs: 0, loaderMs: 0, resolveMs: 0, totalMs: 0 };
  let reused: SeedStats | undefined;
  let installed = false;
  const { options, cache, dockerPlatform, identity, resources } = installation(context, spec, loader, false);
  if (options.offline) {
    if (!['docker', 'macos'].includes(context.runtime.backend) || options.server || options.sessionNetwork || options.publishPorts?.length) {
      throw new Error('Offline mode requires an isolated Docker client without server or published ports');
    }
    if (!options.bridgeOnly && !options.mods) throw new Error('Offline mode requires prebuilt mods or bridgeOnly');
    if (!await exists(join(spec.packageDirectory, 'bridge', loader.bridgeArtifact))) throw new Error('Offline mode requires a packaged bridge');
    const audit = await inspectInstallation(context, spec, loader);
    if (!audit.offlineCacheReady) {
      const missing = [...audit.blockers, ...audit.resources.missing.slice(0, 5).map(f => f.path)];
      throw new Error(`Offline cache incomplete: ${missing.join(', ')}. Run prefetch --check for details.`);
    }
  }
  const backendOptions = {
    ...options,
    ...(dockerPlatform ? { dockerPlatform } : {}),
    javaVersion: spec.javaVersion
  };
  const backend = resolveHostBackend(context.runtime.backend);
  const runtimeDirectory = join(context.stateDirectory, 'runtime');
  const gameDirectory = join(context.stateDirectory, 'game');
  const hmcDirectory = join(runtimeDirectory, 'HeadlessMC');
  const backendContext = {
    projectRoot: context.projectRoot,
    runtimeDirectory,
    port: context.endpoint.port
  };
  if (prefetch) await mkdir(runtimeDirectory, { recursive: true });
  else await stageClient(context, options, spec, loader, gameDirectory, hmcDirectory);

  const hmcJar = join(runtimeDirectory, HMC_FILENAME);
  const launcherCache = join(cache, 'launcher');
  // HeadlessMC 2.10 reads every multi-release entry, including Java 27
  // bytecode in 26.x dependencies. Upgrade its reader, not the game classpath.
  const asm = spec.javaVersion >= 25 ? 'asm-9.11.jar' : undefined;
  async function launcherFile(url: string, path: string, name: string) {
    if (options.offline) await copyFile(join(launcherCache, pathBasename(path)), path, constants.COPYFILE_FICLONE);
    else await stageJar(launcherCache, url, path, name, context.signal);
  }
  async function prepareAsm(asm: string) {
    const path = join(runtimeDirectory, asm);
    await launcherFile(`https://repo.maven.apache.org/maven2/org/ow2/asm/asm/9.11/${asm}`, path, 'ASM');
    if (createHash('sha256').update(await readFile(path)).digest('hex') !== '5fe3b469b8646e5bc53a897840952d63b712d4923d2a7a26aebc585f1fec7676') {
      throw new Error(`ASM checksum mismatch; remove ${join(launcherCache, asm)} and retry`);
    }
  }
  const launcherArgs = (path: string) => asm
    ? ['-cp', `${asm}:${path}`, 'io.github.headlesshq.headlessmc.launcher.Main']
    : ['-jar', path];
  // Wait for all writers before allowing a failed session to be removed.
  const preparations = await Promise.allSettled([
    backend.prepare(backendOptions, backendContext),
    launcherFile(HMC_URL, hmcJar, 'HeadlessMC'),
    asm && prepareAsm(asm),
  ]);
  for (const result of preparations) if (result.status === 'rejected') throw result.reason;
  const guestBackend = ['docker', 'macos', 'wsl'].includes(context.runtime.backend);
  const java = options.java ?? (guestBackend ? 'java' : defaultJava());
  const backendJava = guestBackend ? java : await backend.mapPath(java, backendOptions);
  timings.prerequisitesMs = Math.round(performance.now() - start);
  const minecraftDirectory = await stageInstallation(cache, identity, prefetch ? undefined : context.stateDirectory, context.signal, async (root) => {
    if (options.offline) throw new Error('Offline template disappeared during launch');
    installed = true;
    const metadataStart = performance.now();
    const cwd = join(root, 'runtime');
    const installContext = { ...backendContext, runtimeDirectory: cwd };
    const mc = join(root, 'minecraft');
    const launcher = join(cwd, HMC_FILENAME);
    await mkdir(join(cwd, 'HeadlessMC'), { recursive: true });
    await copyFile(hmcJar, launcher, constants.COPYFILE_FICLONE);
    if (asm) await copyFile(join(runtimeDirectory, asm), join(cwd, asm), constants.COPYFILE_FICLONE);
    const [mappedGame, mappedMc, mappedLauncher] = await Promise.all([
      backend.mapPath(join(root, 'game'), backendOptions),
      backend.mapPath(mc, backendOptions),
      backend.mapPath(launcher, backendOptions)
    ]);
    await writeFile(join(cwd, 'HeadlessMC', 'config.properties'), [
      `hmc.java.versions=${escapeProperty(backendJava)}`,
      `hmc.gamedir=${escapeProperty(mappedGame)}`,
      `hmc.mcdir=${escapeProperty(mappedMc)}`,
      'hmc.offline=true',
      'hmc.rethrow.launch.exceptions=true',
      'hmc.exit.on.failed.command=true',
      ''
    ].join('\n'));
    const install = (args: string[]) => runInstaller(
      () => backend.runJava(backendJava, args, cwd, backendOptions, installContext), context.signal);
    const profilePattern = new RegExp(loader.profileRegex);
    const versions = join(mc, 'versions');
    if (!await exists(join(versions, spec.gameVersion, `${spec.gameVersion}.json`))) {
      await install([
        ...launcherArgs(mappedLauncher), '--command', 'download', spec.gameVersion, '-noredownload'
      ]);
    }
    const resourceStart = performance.now();
    timings.metadataMs = Math.round(resourceStart - metadataStart);
    reused = await seedMinecraft(mc, spec.gameVersion, context.signal, undefined, undefined, resources);
    const loaderStart = performance.now();
    timings.resourcesMs = Math.round(loaderStart - resourceStart);
    let profile = (await readdir(versions)).find(name => profilePattern.test(name));
    if (profile && !await exists(join(versions, profile, `${profile}.json`))) profile = undefined;
    if (!profile && loader.installerUrl) {
      await ensureLauncherProfile(mc);
      const installer = join(cwd, `${loader.id}-${loader.version}-installer.jar`);
      await stageJar(join(cache, 'installers', spec.gameVersion), loader.installerUrl,
        installer, loader.displayName, context.signal);
      const installerArguments = (loader.installerArguments ?? ['--install-client', '{minecraftDirectory}'])
        .map((argument) => argument.replaceAll('{minecraftDirectory}', mappedMc));
      await install([
        '-jar', await backend.mapPath(installer, backendOptions), ...installerArguments
      ]);
    } else if (!profile) {
      await install([
        ...launcherArgs(mappedLauncher), '--command', loader.installCommand, spec.gameVersion,
        '--uid', loader.version, '--java', String(spec.javaVersion)
      ]);
    }
    profile ??= (await readdir(versions)).find(name => profilePattern.test(name));
    if (!profile || !await exists(join(versions, profile, `${profile}.json`))) {
      throw new Error(`Missing ${loader.displayName} ${loader.version} profile after installation`);
    }
    // HeadlessMC resolves the inherited client through Fabric's own profile.
    if (loader.id === 'fabric') {
      await copyFile(join(versions, spec.gameVersion, `${spec.gameVersion}.jar`),
        join(versions, profile, `${profile}.jar`), constants.COPYFILE_FICLONE);
    }
    const resolveStart = performance.now();
    timings.loaderMs = Math.round(resolveStart - loaderStart);
    // `download` fetches only version metadata. Resolve assets, natives and
    // libraries before publishing the template, without starting the client.
    await install([...launcherArgs(mappedLauncher), '--command', 'launch', loader.profileRegex, '-regex', '-prepare']);
    timings.resolveMs = Math.round(performance.now() - resolveStart);
  });
  timings.totalMs = Math.round(performance.now() - start);
  const report = { cache, cacheHit: !installed, reused, timings, downloads: installed ? resources : undefined };
  return { options, backend, backendOptions, backendContext, runtimeDirectory, gameDirectory, hmcDirectory,
    hmcJar, minecraftDirectory, backendJava, launcherArgs, report };
}

async function prepare(context: AdapterContext, spec: MinecraftAdapterSpec, loader: MinecraftLoaderSpec): Promise<PreparedRuntime> {
  const { options, backend, backendOptions, backendContext, runtimeDirectory, gameDirectory, hmcDirectory,
    hmcJar, minecraftDirectory, backendJava, launcherArgs } = await prepareInstallation(context, spec, loader, false);
  const [backendGame, backendMinecraft, backendToken, backendHmc] = await Promise.all([
    backend.mapPath(gameDirectory, backendOptions),
    backend.mapPath(minecraftDirectory, backendOptions),
    backend.mapPath(context.endpoint.tokenFile, backendOptions),
    backend.mapPath(hmcJar, backendOptions)
  ]);
  const gameArgs = options.server
    ? `--quickPlayMultiplayer ${options.server}`
    : '';
  const debugPort = context.runtime.options.jdwpPort;
  const audio = options.audioCapture === true ? ' -Dmchd.audioCapture=true' : '';
  const debug = Number.isInteger(debugPort)
    ? ` -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${debugPort}` : '';
  await writeFile(join(hmcDirectory, 'config.properties'), [
    `hmc.java.versions=${escapeProperty(backendJava)}`,
    `hmc.gamedir=${escapeProperty(backendGame)}`,
    `hmc.mcdir=${escapeProperty(backendMinecraft)}`,
    'hmc.offline=true',
    ...(options.username ? [`hmc.offline.username=${escapeProperty(options.username)}`] : []),
    ...(gameArgs ? [`hmc.gameargs=${escapeProperty(gameArgs)}`] : []),
    'hmc.rethrow.launch.exceptions=true',
    'hmc.exit.on.failed.command=true',
    `hmc.jvmargs=-Djava.awt.headless=true -Dmchd.tokenFileBase64=${Buffer.from(backendToken).toString('base64url')} -Dmchd.host=${context.endpoint.host} -Dmchd.port=${context.endpoint.port}${debug}${audio}`,
    ''
  ].join('\n'));

  return {
    ...await backend.launchJava(
      backendJava,
      [
        ...launcherArgs(backendHmc), '--command', 'launch', loader.profileRegex, '-regex'
      ],
      runtimeDirectory,
      { LIBGL_ALWAYS_SOFTWARE: '1', SDL_VIDEO_FORCE_EGL: '1' },
      backendOptions,
      backendContext
    ),
    endpoint: context.endpoint
  };
}

async function ensureLauncherProfile(minecraftDirectory: string): Promise<void> {
  const profile = join(minecraftDirectory, 'launcher_profiles.json');
  if (await exists(profile)) {
    return;
  }
  await mkdir(minecraftDirectory, { recursive: true });
  await writeFile(profile, '{}\n');
}

async function clearStaleSession(context: AdapterContext): Promise<void> {
  const stoppedFile = join(dirname(context.endpoint.tokenFile), 'stopped');
  if (!await exists(context.endpoint.tokenFile)) {
    await rm(stoppedFile, { force: true });
    return;
  }
  if (await bridgeIsActive(context)) {
    throw new Error(
      `An MC Headless Debug runtime is already active on `
      + `${context.endpoint.host}:${context.endpoint.port}`
    );
  }
  await Promise.all([
    rm(context.endpoint.tokenFile, { force: true }),
    rm(join(dirname(context.endpoint.tokenFile), 'port'), { force: true }),
    rm(stoppedFile, { force: true })
  ]);
}

async function bridgeIsActive(context: AdapterContext): Promise<boolean> {
  let token: string;
  try {
    token = (await readFile(context.endpoint.tokenFile, 'utf8')).trim();
  } catch {
    return false;
  }
  if (!/^[0-9a-f]{64}$/.test(token)) {
    return false;
  }

  return new Promise((resolveActive) => {
    const socket = createConnection({
      host: context.endpoint.host,
      port: context.endpoint.port
    });
    let settled = false;
    let response = '';
    const finish = (active: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolveActive(active);
    };
    const timeout = setTimeout(() => finish(false), 1_000);
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 'adapter-session-probe',
        token,
        method: 'runtime.status',
        params: {}
      })}\n`);
    });
    socket.on('data', (chunk) => {
      response += chunk;
      const newline = response.indexOf('\n');
      if (newline < 0) {
        return;
      }
      try {
        const value = JSON.parse(response.slice(0, newline)) as {
          id?: string;
          result?: { ready?: boolean };
        };
        finish(
          value.id === 'adapter-session-probe'
          && value.result?.ready === true
        );
      } catch {
        finish(false);
      }
    });
    socket.once('error', () => finish(false));
    socket.once('end', () => finish(false));
  });
}

async function doctor(context: AdapterContext, javaVersion: number) {
  const options = { ...readOptions(context), javaVersion };
  return await resolveHostBackend(context.runtime.backend).doctor(options);
}

// Docker --network none cannot publish ports. Keep the existing loopback RPC protocol
// on both sides, carrying only the bridge connection over docker exec stdio.
async function offlineBridge(port: number, container: string) {
  const connections = new Set<Socket>();
  const server = createServer(socket => {
    connections.add(socket);
    const relay = spawn('docker', ['exec', '-i', container, 'socat', '-', `TCP:127.0.0.1:${port}`],
      { stdio: ['pipe', 'pipe', 'ignore'] });
    socket.pipe(relay.stdin);
    relay.stdout.pipe(socket);
    relay.stdin.on('error', () => socket.destroy());
    relay.once('error', () => socket.destroy());
    relay.once('close', () => socket.end());
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { connections.delete(socket); relay.stdin.end(); });
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
  await promise;
  return () => {
    server.close();
    for (const socket of connections) socket.destroy();
  };
}

async function launch(
  context: AdapterContext,
  runtime: PreparedRuntime
): Promise<RuntimeProcess> {
  const closeRelay = context.runtime.options.offline
    ? await offlineBridge(context.endpoint.port, runtime.args[runtime.args.indexOf('--name') + 1]!) : undefined;
  const child = spawn(runtime.command, runtime.args, {
    cwd: runtime.cwd,
    env: {
      ...process.env,
      ...runtime.env
    },
    stdio: 'inherit',
    detached: true
  });
  if (closeRelay) child.once('close', closeRelay);
  if (child.pid === undefined) {
    child.once('error', () => {});
    throw new Error('Headless runtime did not provide a process ID');
  }

  const exited = new Promise<number>((resolveExit, reject) => {
    child.once('error', reject);
    // The stopped marker means the bridge closed, not that the JVM saved and exited.
    child.once('exit', (code, signal) => resolveExit(code ?? (signal ? 128 : 1)));
  });
  return {
    pid: child.pid,
    exited,
    async stop() {
      if (child.exitCode === null && !child.killed) {
        if (runtime.stopCommand) {
          await run(
            runtime.stopCommand.command,
            runtime.stopCommand.args,
            runtime.stopCommand.cwd,
            runtime.stopCommand.env
          );
        } else {
          await signalProcessTree(child.pid!, false);
        }
      }
      const completed = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolveTimeout) => {
          setTimeout(() => resolveTimeout(false), 5_000).unref();
        })
      ]);
      if (!completed && child.exitCode === null) {
        await signalProcessTree(child.pid!, true);
      }
      await Promise.race([
        exited,
        new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 2_000).unref())
      ]);
    }
  };
}

async function signalProcessTree(pid: number, force: boolean): Promise<void> {
  if (process.platform === 'win32') {
    const { promise, resolve } = Promise.withResolvers<void>();
    const killer = spawn('taskkill', [
      '/PID', String(pid), '/T', ...(force ? ['/F'] : [])
    ], { stdio: 'ignore' });
    killer.once('error', () => resolve());
    killer.once('exit', () => resolve());
    await promise;
    return;
  }
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
  }
}

async function prepareBridge(
  spec: MinecraftAdapterSpec,
  loader: MinecraftLoaderSpec
): Promise<string> {
  const packagedBridge = join(spec.packageDirectory, 'bridge', loader.bridgeArtifact);
  if (await exists(packagedBridge)) {
    return packagedBridge;
  }

  const gradle = join(spec.bridgeSourceDirectory, gradleExecutable());
  if (!await exists(gradle)) {
    throw new Error(`Bridge source is unavailable: ${spec.bridgeSourceDirectory}`);
  }
  await chmod(gradle, 0o755);
  await run(gradle, [loader.bridgeTask, '--console=plain'], spec.bridgeSourceDirectory);
  const outputDirectory = join(spec.bridgeSourceDirectory, 'build', 'libs');
  const files = await readdir(outputDirectory);
  const output = files.find((name) => (
    name.includes(`-${loader.id}.${spec.gameVersion}`)
    && name.endsWith('.jar')
    && !name.includes('-sources')
    && !name.includes('-dev-shadow')
    && !name.includes('-raw')
  ));
  if (!output) {
    throw new Error(`Built bridge artifact was not found for ${loader.id}`);
  }
  return join(outputDirectory, output);
}

async function discoverModArtifacts(
  projectRoot: string,
  metadata: string
): Promise<string[]> {
  const directories = [join(projectRoot, 'build', 'libs')];
  for (const entry of await readdir(projectRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      directories.push(join(projectRoot, entry.name, 'build', 'libs'));
    }
  }

  const artifacts: string[] = [];
  for (const directory of directories) {
    if (!await exists(directory)) {
      continue;
    }
    for (const name of await readdir(directory)) {
      if (name.endsWith('.jar')
          && !name.includes('-sources')
          && !name.includes('-raw')
          && !name.includes('-dev-shadow')
          && !name.endsWith('-dev.jar')
          && !name.endsWith('-javadoc.jar')
          && await containsLoaderMetadata(join(directory, name), metadata)) {
        artifacts.push(join(directory, name));
      }
    }

    function containsLoaderMetadata(path: string, expected: string): Promise<boolean> {
      return new Promise((resolveMetadata, reject) => {
        yauzl.open(path, { lazyEntries: true }, (error, zip) => {
          if (error || !zip) {
            reject(error ?? new Error(`Could not open JAR: ${path}`));
            return;
          }
          let settled = false;
          const finish = (result: boolean) => {
            if (settled) {
              return;
            }
            settled = true;
            zip.close();
            resolveMetadata(result);
          };
          zip.on('entry', (entry) => {
            if (entry.fileName === expected) {
              finish(true);
            } else {
              zip.readEntry();
            }
          });
          zip.once('end', () => finish(false));
          zip.once('error', (zipError) => {
            if (!settled) {
              settled = true;
              zip.close();
              reject(zipError);
            }
          });
          zip.readEntry();
        });
      });
    }
  }
  return [...new Set(artifacts)].sort();
}

function readOptions(context: AdapterContext): AdapterOptions {
  return context.runtime.options as AdapterOptions;
}

async function run(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {}
): Promise<void> {
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: 'inherit'
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveRun();
      } else {
        reject(new Error(
          `Command failed (${code ?? signal ?? 'unknown'}): `
          + [command, ...args].join(' ')
        ));
      }
    });
  });
}

async function localLoomMappings(version: string) {
  const home = process.env.GRADLE_USER_HOME || join(homedir(), '.gradle');
  const root = join(home, 'caches', 'fabric-loom', version);
  if (!await exists(root)) return;
  const prefix = `loom.mappings.${version.replaceAll('.', '_')}.layered+`;
  const entries = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name.startsWith(prefix));
  // Never guess between different mapping layers for the same game.
  if (entries.length !== 1) return;
  const file = join(root, entries[0]!.name, 'mappings.tiny');
  if (await exists(file)) return file;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}



function defaultJava(): string {
  const executable = process.platform === 'win32' ? 'java.exe' : 'java';
  return process.env.JAVA_HOME
    ? join(process.env.JAVA_HOME, 'bin', executable)
    : executable;
}

function gradleExecutable(): string {
  return process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
}

function escapeProperty(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll(':', '\\:');
}
