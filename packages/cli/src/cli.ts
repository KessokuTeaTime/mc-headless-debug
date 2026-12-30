#!/usr/bin/env node

import { Command } from 'commander';
import { execa } from 'execa';
import { loadAdapter, silentAudioEnvironment } from '@mc-headless-debug/engine';
import { readFile, stat } from 'node:fs/promises';
import { diagnose } from './diagnosis.js';
import { explain } from './explain.js';
import { prefetch, warmup } from './warmup.js';
import { checkUpstreams, transferCache } from './distribution.js';
import { captureBurst } from './burst.js';
import {
  adapterIdSchema,
  rpcMethodSchema
} from '@mc-headless-debug/protocol';
import { bundledAdapters, loadConfiguredAdapter } from './adapters.js';
import { readProjectConfig, readScenario } from './config.js';
import { runDoctor } from './doctor.js';
import { initializeAdapter, initializeProject, smoke } from './init.js';
import { onboard, probe } from './probe.js';
import { RpcClient } from './rpc-client.js';
import { runRuntime } from './runtime.js';
import { runScenarioFile } from './scenario-runner.js';
import { registerInteraction } from './interaction.js';
import { experiment } from './network.js';
import { focus } from './focus.js';
import { registerExecution } from './execution.js';
import { startViewer } from './viewer.js';
import { registerDebug } from './debug.js';
import { regress } from './regression.js';
import { assist } from './assist.js';
import { registerLab } from './lab-commands.js';
import { registerAnimation } from './animation.js';
import { registerAudio } from './audio.js';
import { behavior } from './behavior.js';
import { network } from './network.js';
import { forkSnapshot, snapshot } from './snapshot.js';
import { investigate } from './investigate.js';
import { conflict } from './conflict-run.js';
import { verifyConflict } from './verify-conflict.js';
import { registerCause } from './cause.js';
import { registerRepro } from './repro.js';
import { inquire } from './inquiry.js';
import {serve,service} from './service.js';
import { recording } from './recording.js';
import { registerSessions } from './session-commands.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const program = new Command()
  .name('mchd')
  .description('Headless Minecraft client control for developers and coding agents')
  .addHelpText('before', `First run in a trusted mod project:
  mchd onboard         Check prerequisites without launching
  mchd onboard --run   Run the selected smoke suite or external probe
  mchd mcp             Start the agent server on stdio
`)
  .version(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);

program.command('mcp').description('Start the bundled MCP server on stdio').action(async () => {
  // Only the distribution provides this host. It imports the CLI itself and takes over stdio on load.
  await import(import.meta.resolve('@mc-headless-debug/mcp/dist/server.js'));
});

program.command('skill').description('Print the agent workflow shipped with this CLI').action(async()=>{
  process.stdout.write(await readFile(new URL(import.meta.url.endsWith('.ts') ? '../../../skills/minecraft-headless-debug/SKILL.md' : './SKILL.md', import.meta.url),'utf8'));
});

program.command('silent <executable> [args...]')
  .description('Run a local command with OpenAL and SDL output discarded (not a desktop sandbox)')
  .action(async (executable: string, args: string[]) => {
    const result = await execa(executable, args, {
      env: silentAudioEnvironment, stdio: 'inherit', reject: false
    });
    if (result.failed && result.exitCode === undefined) throw result;
    process.exitCode = result.exitCode;
  });

registerSessions(program);
registerExecution(program);
registerDebug(program);
registerLab(program);
registerAnimation(program);
registerAudio(program);
registerCause(program);
registerRepro(program);
program.command('serve').description('Run the private local investigation broker').option('--jvms <n>','JVM slots',Number,2).option('--containers <n>','container slots',Number,2).option('--memory-mi-b <n>','memory reservation budget in MiB',Number,8192).action(async ({jvms,containers,memoryMiB})=>serve({jvms,containers,memoryMiB}));
program.command('service <request>').description('Send a JSON request to the local broker').action(async request=>console.log(JSON.stringify(await service(JSON.parse(request)),null,2)));
const iterate = program.command('iterate').description('Reuse an isolated Docker game through mchd serve');
for (const action of ['warm', 'run', 'stop', 'status'] as const) {
  const command = iterate.command(action === 'run' ? 'run <scenario>' : action);
  if (action !== 'status') command
    .option('-c, --config <file>', 'configured project with prebuilt mods')
    .option('--project <directory>', 'detect a Gradle project without writing into it');
  if (action === 'run') command.option('--matrix <file>', 'expand YAML parameter axes and compare saved artifacts');
  if (action === 'run') command.option('--row <number>', 'run one recorded row from a matrix report (1-based)', Number);
  if (action === 'run') command.option('--reset <file>', 'keep the world open and run this reset scenario before each test');
  if (action === 'run') command.option('--checkpoint <scopes>', 'restore player,inventory,region:x:y:z:width:height:depth before repeats');
  if (action === 'warm' || action === 'run') command
    .option('--loader <name>', 'fabric or neoforge with --project')
    .option('--setup <file>', 'in-world scenario to prepare the clean save before testing')
    .option('--build', 'run the trusted configured build before comparing JARs')
    .option('--debug', 'enable JDI HotSwap on this client')
    .option('--offline', 'require a cached Docker runtime with no external network')
    .option('--restart', 'discard the entire JVM and create a new baseline')
    .option('--idle-seconds <seconds>', 'idle lifetime (default 300)', Number)
    .option('--memory-mib <MiB>', 'Docker memory cap and service reservation (default 4096)', Number);
  command.action(async (...args) => {
    const scenario = action === 'run' ? args[0] : undefined;
    const { memoryMib, ...options } = command.opts();
    const result = await service({ action: 'iterate', request: { action, scenario, memoryMiB: memoryMib, ...options } });
    console.log(JSON.stringify(result, null, 2));
    if (result && typeof result === 'object' && 'passed' in result && !result.passed) process.exitCode = 1;
  });
}

program.command('inquire <file>').description('Plan or run a bounded investigation from a trusted YAML file')
  .option('--run','execute the selected strategies')
  .action(async(file,{run})=>{
    const result=await inquire({file,run});
    console.log(JSON.stringify(result,null,2));
    if('passed' in result&&!result.passed)process.exitCode=1;
  });

program.command('behavior <action> <file>')
  .description('Locate HUD elements in a PNG, or plan/run a trusted mod experiment (locate, plan, run)')
  .action(async (action, file) => {
    const result = await behavior({ action, file });
    console.log(JSON.stringify(result, null, 2));
    if ('passed' in result && !result.passed) process.exitCode = 1;
  });

program.command('assist <action>').description('Inspect a mod, plan or verify a feature, diff reports, or refresh code')
  .option('-c, --config <file>', 'project configuration')
  .option('--session <name>', 'use a prepared session; otherwise verify in a disposable client')
  .option('--target <name>', 'client name', 'alice')
  .option('--peer <name>', 'second client for a network probe', 'bob')
  .option('--feature <kind>', 'auto, hud, vertical-hotbar, inventory, config, network or world', 'auto')
  .option('--changed <files...>', 'changed paths relative to the project instead of Git detection')
  .option('--stack <file>', 'Java stack trace or crash report')
  .option('--label <text>', 'exact configuration button text')
  .option('--temporal <json>', 'HUD transition checks, e.g. {"frames":12}', text => JSON.parse(text))
  .option('--duration-ms <ms>', 'HUD virtual milliseconds per direction', Number)
  .option('--frames <n>', 'HUD intervals per direction', Number)
  .option('--before <file>', 'earlier report.json for verify or diff')
  .option('--after <file>', 'later report.json for diff')
  .option('--build', 'refresh: run the configured incremental build before loading')
  .option('--restart', 'refresh: perform a full restart instead of method HotSwap')
  .action(async (action, {durationMs,frames,...options}) => {
    if(durationMs!==undefined || frames!==undefined){
      if(options.temporal!==undefined)throw new Error('Choose --temporal or --duration-ms / --frames');
      if(options.feature!=='hud' || !['plan','verify'].includes(action))throw new Error('Use --feature hud with assist plan or verify');
      options.temporal={durationMs,frames};
    }
    const result = await assist({ action, ...options });
    console.log(JSON.stringify(result, null, 2));
    if ('passed' in result && result.passed === false) process.exitCode = 1;
  });

program.command('explain <files...>').description('Locate draw and stack origins, or contrast compatible regression cases without launching Minecraft')
  .option('--source <directories...>', 'Gradle source roots for Java and Kotlin locations')
  .option('--mod <id>', 'filter GUI evidence by renderer or injecting mod')
  .option('--compact', 'omit unchecked injections and unchanged comparisons')
  .option('--jar <path>', 'check declared target methods against a matching-namespace game JAR using javap')
  .option('--dependencies <paths...>', 'additional loader and mod JARs')
  .option('--mappings <file>', 'Tiny v2 runtime-to-named mappings')
  .option('--namespace <name>', 'runtime namespace (default intermediary)')
  .action(async (files, options) => {
    console.log(JSON.stringify(await explain({ files, ...options }), null, 2));
  });

program.command('regress <file>').description('Run a regression suite and write JSON and JUnit reports')
  .option('--offline', 'run a fresh, network-isolated client for each case')
  .option('-c, --config <file>', 'project configuration')
  .option('--session <name>', 'reuse an existing session instead of starting a disposable client')
  .option('--target <name>', 'default client', 'alice')
  .option('--update-baselines', 'replace visual baselines with observed PNGs')
  .action(async (file, options) => {
    const report = await regress({ file, ...options });
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  });

program.command('network <action>').description('Apply, reset, disconnect or reconnect a managed multiplayer client')
  .option('-c, --config <file>', 'project configuration', 'mchd.config.yaml')
  .requiredOption('--session <name>').requiredOption('--target <name>')
  .option('--delay-ms <ms>', 'outgoing delay', Number).option('--jitter-ms <ms>', 'delay variation', Number)
  .option('--loss-percent <percent>', 'outgoing packet loss', Number)
  .option('--profiles <names>', 'experiment: normal,slow,lossy', value => value.split(','))
  .option('--server-block <xyz>', 'experiment: disposable chest x,y,z', value => value.split(',').map((v: string) => /^-?\d+$/.test(v) ? Number(v) : NaN))
  .option('--slot <index>', 'experiment: reserved empty slot', Number)
  .option('--repeat <n>', 'experiment: trials per profile', Number)
  .option('--timeout-ms <ms>', 'experiment: per-trial observation budget', Number)
  .action(async (action, { config, session, target, ...spec }) => {
    const options = { config, session, target };
    const result = action === 'experiment' ? await experiment(options, spec) : await network(options, { action, ...spec });
    console.log(JSON.stringify(result, null, 2));
  });

program.command('viewer').description('Serve a local live debugger for a managed session')
  .requiredOption('--session <name>')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--port <number>', 'loopback port (0 selects a free port)', Number, 0)
  .action(async options => {
    const { url } = await startViewer(options);
    console.log(url);
  });
registerInteraction(program);
program.command('focus').description('Capture the actual crosshair target. --at aims; --block and --item replace world and inventory contents.')
  .option('-c, --config <file>', 'project config', 'mchd.config.yaml')
  .requiredOption('--session <name>').requiredOption('--target <name>')
  .option('--at <x,y,z>', 'face the center of a reachable block', text=>text.split(',').map(n=>n.trim()?Number(n):NaN))
  .option('--block <id>', 'replace the block at --at')
  .option('--item <id>', 'replace the current main-hand stack')
  .option('--size <WxH>', 'window size, e.g. 1280x720', text=>text.split(/x/i).map(Number))
  .option('--scale <n>', 'GUI scale',Number)
  .option('--ticks <n>', 'settle before each shot',Number,28)
  .option('--shots <n>', 'number of screenshots (1–12)',Number,1)
  .option('--sneak', 'hold sneak while capturing detailed HUD labels')
  .option('--cycle <key>', 'tap a letter or GLFW key code between shots',text=>/^\d{2,}$/.test(text)?Number(text):text)
  .action(async({config,session,target,...spec})=>console.log(JSON.stringify(await focus({config,session,target},spec),null,2)));

program.command('doctor')
  .description('Check local headless runtime prerequisites')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--json', 'print structured checks')
  .action(async options => {
    const checks = await runDoctor(options.config);
    if (options.json) console.log(JSON.stringify(checks,null,2));
    else for (const check of checks) {
      process.stdout.write(`${check.status.padEnd(5)} ${check.name}: ${check.detail}\n`);
    }
    if (checks.some((check) => check.status === 'error')) {
      process.exitCode = 1;
    }
  });

program.command('cache <action> <directory>').description('Export completed game templates or import into an unused cache directory')
  .option('--sha256 <digest>', 'trusted directory digest required for import')
  .action(async (action, directory, options) => {
    console.log(JSON.stringify(await transferCache(action, directory, options.sha256), null, 2));
  });

program.command('upstreams').description('Check HTTP reachability of game and loader sources')
  .action(async () => { console.log(JSON.stringify(await checkUpstreams(), null, 2)); });

program.command('prefetch').description('Prepare Minecraft and its loader without building mods or starting a client')
  .option('-c, --config <file>', 'configured runtime (default mchd.config.yaml)')
  .option('--adapter <id>', 'bundled Docker adapter without a project')
  .option('--check', 'inspect cached resources without downloading or starting Docker')
  .action(async options => {
    if (options.adapter && options.config) throw new Error('Choose --adapter or --config');
    console.log(JSON.stringify(await prefetch(options.config ?? 'mchd.config.yaml', options.adapter, options.check), null, 2));
  });

program.command('warmup').description('Prepare dependencies and verify a disposable game launch')
  .option('--offline', 'launch using cached dependencies and Docker network isolation')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--timeout-ms <ms>', 'startup deadline', Number, 900000)
  .action(async options => {
    const result = await warmup(options.config, options.timeoutMs, options.offline);
    console.log(JSON.stringify(result,null,2));
    if (!result.ready) process.exitCode = 1;
  });

program.command('burst').description('Capture a reference and consecutive rendered frames after an optional keypress')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--session <name>').option('--target <name>')
  .option('--frames <count>', 'frames after the reference', Number, 8)
  .option('--key <code>', 'GLFW key code to press and release once', Number)
  .action(async ({ frames, key, ...options }) => console.log(JSON.stringify(await captureBurst(options,{frames,key}),null,2)));

program.command('diagnose').description('Explain the latest managed launch from logs and crash reports')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .requiredOption('--session <name>').requiredOption('--target <name>')
  .action(async options => console.log(JSON.stringify(await diagnose(options),null,2)));

program.command('run')
  .description('Prepare and launch the configured runtime adapter')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .action(async (options: { config: string }) => {
    const config = await readProjectConfig(options.config);
    process.exitCode = await runRuntime(config);
  });

const adapter = program.command('adapter')
  .description('Inspect configured runtime adapters');

adapter.command('list')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--bundled', 'list installed built-in adapters without a project')
  .option('--json', 'report version and adapter IDs for installation checks')
  .action(async (options: { config: string; bundled?: boolean; json?: boolean }) => {
    const config = options.bundled ? undefined : await readProjectConfig(options.config);
    const ids = Object.keys(config?.adapters ?? bundledAdapters).sort();
    for (const id of ids) {
      const { manifest } = config
        ? await loadConfiguredAdapter(config, { ...config.runtime, adapter: id })
        : await loadAdapter(bundledAdapters[id]!, import.meta.dirname);
      if (!config && options.json) {
        const entry = import.meta.resolve(bundledAdapters[id]!);
        const jar = new URL(`../bridge/${manifest.target.loader}.jar`, entry);
        if (manifest.id !== id || !(await stat(jar)).size) throw new Error(`Incomplete adapter ${id}`);
      }
      if (!options.json) process.stdout.write(`${manifest.id}\t${manifest.displayName}\n`);
    }
    if (options.json) console.log(JSON.stringify({ version: program.version(), adapters: ids }));
  });

adapter.command('inspect')
  .argument('<id>', 'adapter ID')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .action(async (id: string, options: { config: string }) => {
    const config = await readProjectConfig(options.config);
    const value = await loadConfiguredAdapter(config, {
      ...config.runtime,
      adapter: id
    });
    process.stdout.write(`${JSON.stringify(value.manifest, null, 2)}\n`);
  });

adapter.command('create')
  .description('Create a new runtime adapter package')
  .argument('<id>', 'adapter ID')
  .requiredOption('--game <id>', 'game family ID')
  .requiredOption('--game-version <version>', 'game version')
  .option('--loader <id>', 'ModLoader or launcher ID')
  .option('-d, --directory <path>', 'adapter directory')
  .action(async (
    id: string,
    options: {
      game: string;
      gameVersion: string;
      loader?: string;
      directory?: string;
    }
  ) => {
    const adapterId = adapterIdSchema.parse(id);
    const directory = options.directory
      ?? `mchd-adapter-${adapterId.replaceAll(/[^a-z0-9]+/g, '-')}`;
    await initializeAdapter(directory, {
      id: adapterId,
      game: options.game,
      gameVersion: options.gameVersion,
      ...(options.loader ? { loader: options.loader } : {})
    });
    process.stdout.write(`Created adapter ${adapterId} in ${directory}\n`);
  });

program.command('init')
  .description('Create an mchd configuration and smoke scenario')
  .argument('[directory]', 'project directory', '.')
  .option('--adapter <id>', 'Minecraft Java adapter ID')
  .option('--backend <name>', 'native, docker, macos, actions or wsl')
  .option('--mods <paths...>', 'project-relative JARs; place the project directory before --mods')
  .option('--bridge-only', 'launch without a mod build')
  .option('--debug', 'enable JDI for managed clients')
  .option('--detect', 'infer adapter, built mod and dependencies from Gradle metadata')
  .option('--loader <name>', 'select fabric or neoforge and enable detection')
  .option('--preview', 'print proposed configuration without writing files')
  .action(async (directory: string, options) => {
    const result=await initializeProject(directory, options);
    if(options.preview)console.log(JSON.stringify(result,null,2));
    else console.log(`Initialized ${result.config.runtime.adapter} in ${result.directory}\nRun mchd doctor --json, then mchd smoke in the project directory.`);
  });

const onboarding = program.command('onboard [directory]')
  .description('Preflight a trusted project and select configured smoke or an external Docker probe')
  .option('-c, --config <file>', 'use this config relative to the project directory')
  .option('--probe', 'ignore any existing config and use an external workspace')
  .option('--run', 'launch only after successful preflight')
  .addHelpText('after', `
Examples:
  mchd onboard ../my-mod --loader fabric
  mchd onboard ../my-mod --loader fabric --run
  mchd onboard --probe --adapter minecraft-java/26.3/fabric --bridge-only

An existing mchd.config.yaml selects its smoke suite. Use --probe to ignore it.
Check ready before --run and passed afterwards. Use --build only for trusted projects.`)
  .action(async (directory, options) => {
    const result = await onboard({ directory, ...options });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready || ('passed' in result && !result.passed)) process.exitCode = 1;
  });

const probing = program.command('probe [directory]')
  .description('Test a mod from an external workspace without initializing the source project')
  .option('--backend <name>', 'docker (default), native, macos, actions or wsl');

for (const command of [onboarding, probing]) command
  .option('--loader <name>', 'select fabric or neoforge for Gradle detection')
  .option('--adapter <id>', 'explicit adapter for --mods or --bridge-only')
  .option('--mods <paths...>', 'prebuilt JARs relative to the source directory')
  .option('--dependencies <paths...>', 'additional trusted dependency JARs relative to the working directory or absolute')
  .option('--bridge-only', 'test an explicit adapter without a mod')
  .option('--build', 'run the trusted Gradle wrapper in a temporary source copy')
  .option('--scenario <file>', 'run an additional scenario after the HUD smoke, relative to the source')
  .option('--output <directory>', 'external parent for private workspaces (default: ~/.mchd/probes)')
  .option('--debug', 'enable JDI in the prepared workspace')
  .option('--audio', 'enable silent game audio capture');

probing.option('--preview', 'show the plan without writing files, building or launching')
  .option('--prepare-only', 'prepare a reusable external config without launching Minecraft')
  .action(async (directory, options) => {
    const result = await probe({ directory, ...options });
    console.log(JSON.stringify(result, null, 2));
    if (result.mode === 'run' && !result.passed) process.exitCode = 1;
  });

program.command('smoke').description('Check prerequisites, run the initialized smoke suite and clean up')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--offline', 'launch using cached dependencies and Docker network isolation')
  .action(async ({config, offline})=>{
    const result=await smoke(config, offline);
    console.log(JSON.stringify(result,null,2));
    if(!result.passed)process.exitCode=1;
  });

const scenario = program.command('scenario')
  .description('Validate or run deterministic Minecraft scenarios');

const snapshots = program.command('snapshot').description('Manage persistent game checkpoints');
snapshots.command('fork <name> <branch>').description('Launch a new isolated session from this checkpoint')
  .requiredOption('--session <name>', 'source session')
  .option('-c, --config <file>', 'project configuration', 'mchd.config.yaml')
  .action(async (name,branch,options)=>console.log(JSON.stringify(await forkSnapshot(options,name,branch),null,2)));

const investigation = program.command('investigate').description('Reconstruct a failed assertion in isolated branches');
investigation.command('verify').description('Replay the original conflict and check a replacement in reduced and full sets')
  .requiredOption('--conflict <directory>', 'trusted local conflict workspace')
  .requiredOption('--replace <pair>', 'original.jar=path/to/replacement.jar')
  .option('--guards <files...>', 'additional standalone scenarios on the repaired full set')
  .option('--offline')
  .action(async options => {
    const result = await verifyConflict(options);
    console.log(JSON.stringify(result, null, 2));
    if (result.outcome !== 'verified') process.exitCode = 1;
  });
investigation.command('conflict').description('Reduce a reproducible injection or assertion failure using fresh clients')
  .option('-c, --config <file>', 'base runtime configuration', 'mchd.config.yaml')
  .requiredOption('--mods <files...>', 'complete set of candidate JARs')
  .requiredOption('--scenario <file>', 'standalone world setup and assertions')
  .option('--offline').option('--source <roots...>').option('--jar <file>')
  .option('--budget <count>', 'total launch limit including verification', Number, 12)
  .action(async options => {
    const result = await conflict(options);
    console.log(JSON.stringify(result, null, 2));
    if (result.outcome !== 'verified') process.exitCode = 1;
  });
for (const action of ['run','recover','locate'] as const) {
  const cmd = investigation.command(`${action} <file>`);
  if(action!=='locate')cmd.option('-c, --config <file>', 'project configuration', 'mchd.config.yaml');
  if(action==='run')cmd.option('--target <name>','recorded client name','alice')
    .option('--setup <file>','scenario creating the singleplayer world before checkpointing')
    .option('--budget <count>','extra candidate launches for reduction, excluding the final fresh verification',Number,0);
  if(action==='recover')cmd.requiredOption('--branch <name>','fresh session to keep for inspection');
  cmd.action(async(file,{config,...options})=>{
    const result=await investigate(config,{action,file,...options});
    console.log(JSON.stringify(result,null,2));
    if(('outcome' in result && result.outcome!=='passed') || ('consistent' in result && !result.consistent)) process.exitCode=1;
  });
}

const record = program.command('record').description('Record successful session actions');
for (const action of ['create', 'restore', 'list', 'start', 'stop', 'export', 'replay'] as const) {
  const command = action === 'export' ? scenario.command('export')
    : action === 'replay' ? program.command('replay')
    : action === 'start' || action === 'stop' ? record.command(action)
    : snapshots.command(action);
  command.requiredOption('--session <name>', 'managed session')
    .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml');
  if (action === 'export') command.option('-o, --output <file>', 'scenario YAML destination');
  const named = action === 'create' || action === 'restore';
  if (named) command.argument('<name>');
  command.action(async (...args) => {
    const options = command.opts<{ config: string; session: string; output?: string }>();
    const result = action === 'create' || action === 'restore' || action === 'list'
      ? await snapshot(options, action, named ? args[0] : undefined)
      : await recording(options, action, options.output);
    console.log(JSON.stringify(result, null, 2));
  });
}

scenario.command('validate')
  .argument('<files...>', 'scenario YAML files')
  .action(async (files: string[]) => {
    for (const file of files) {
      const value = await readScenario(file);
      process.stdout.write(`ok ${file}: ${value.name} (${value.steps.length} steps)\n`);
    }
  });

scenario.command('run')
  .argument('<file>', 'scenario YAML file')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--session <name>', 'managed session')
  .option('--target <name>', 'client in the session')
  .action(async (file: string, options: TargetOptions) => {
    await runScenarioFile(file, options);
  });

program.command('call')
  .description('Call one bridge method directly')
  .argument('<method>', 'bridge RPC method')
  .argument('[params]', 'JSON object', '{}')
  .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
  .option('--session <name>', 'managed session')
  .option('--target <name>', 'client in the session')
  .option('--timeout-ms <ms>', 'RPC deadline', Number, 30000)
  .action(async (method: string, params: string, options: TargetOptions & {timeoutMs: number}) => {
    const config = await readTargetConfig(options);
    const client = await RpcClient.fromEndpoint(config.endpoint);
    const result = await client.call(
      rpcMethodSchema.parse(method),
      JSON.parse(params) as Record<string, unknown>, options.timeoutMs
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  });

try {
  if (process.argv.length === 2) program.help();
  await program.parseAsync();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`mchd: ${message}\n`);
  process.exitCode = 1;
}

