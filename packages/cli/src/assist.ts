import { execFile } from 'node:child_process';
import { silentAudioEnvironment } from '@mc-headless-debug/engine';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { scenarioSchema, scenarioTargetSchema as id } from '@mc-headless-debug/protocol';
import { stringify } from 'yaml';
import { z } from 'zod';
import { compareReports } from './comparison.js';
import { readProjectConfig } from './config.js';
import { debugJvm } from './debug.js';
import { diagnose } from './diagnosis.js';
import { inspectMod } from './intelligence.js';
import { waitForGame } from './interaction.js';
import { ownerState } from './ownership.js';
import { regress } from './regression.js';
import { getClientStatus, startClient, stopClient } from './sessions.js';
import { readTargetConfig } from './target.js';
import { temporalSchema } from './temporal.js';

const exec = promisify(execFile);
const feature = z.enum(['auto', 'hud', 'vertical-hotbar', 'inventory', 'network', 'config', 'world']);
export const assistSchema = z.strictObject({
  action: z.enum(['inspect', 'plan', 'verify', 'diff', 'refresh']),
  config: z.string().default('mchd.config.yaml'),
  session: id.optional(),
  target: id.default('alice'),
  changed: z.array(z.string().min(1)).default([]),
  stack: z.string().optional(),
  feature: feature.default('auto'),
  peer: id.default('bob'),
  label: z.string().min(1).optional(),
  temporal: temporalSchema.optional(),
  before: z.string().optional(),
  after: z.string().optional(),
  build: z.boolean().default(false),
  restart: z.boolean().default(false),
});
type Options = z.output<typeof assistSchema>;

export async function buildMod(project: ProjectConfig, artifacts: string) {
  const [command, ...argv] = z.array(z.string().min(1)).min(1).parse(
    project.runtime.options.buildCommand ?? [join(project.projectRoot, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'), 'build'],
  );
  const dir = await mkdtemp(join(artifacts, 'build-'));
  const log = join(dir, 'build.log');
  const result = await exec(command!, argv, {
    cwd: project.projectRoot,
    env: { ...process.env, ...silentAudioEnvironment },
    timeout: 900000,
    maxBuffer: 16 * 1024 * 1024,
  }).catch(async (error) => {
    await writeFile(log, `${error.stdout ?? ''}\n${error.stderr ?? error.message}`);
    throw new Error(`Build failed; client left running. See ${log}`);
  });
  await writeFile(log, `${result.stdout}\n${result.stderr}`);
  return log;
}

async function refresh(options: Options) {
  const { session, target } = options;
  if (!session) throw new Error('Refresh requires --session');
  const project = await readProjectConfig(options.config);
  const instance = await readTargetConfig(options);
  const record = await getClientStatus(project, session, target);
  if (record.role === 'server' || record.status !== 'ready')
    throw new Error('Refresh requires a ready client');
  if ((await ownerState(instance.endpoint)) !== 'agent')
    throw new Error('Return control and observe this client before refreshing');
  const args = project.runtime.options;
  if (
    !options.restart &&
    (!instance.runtime.options.jdwpPort ||
      !Array.isArray(args.mods) ||
      !args.mods.length ||
      JSON.stringify(args.mods) !== JSON.stringify(instance.runtime.options.mods))
  ) {
    throw new Error(
      'HotSwap requires debug: true and unchanged explicit mods paths. Use --restart for a full client restart.',
    );
  }
  const log = options.build ? await buildMod(project, instance.artifacts) : undefined;
  if (Array.isArray(args.mods))
    for (const mod of args.mods) {
      const info = await stat(resolve(project.projectRoot, mod));
      if (!info.isFile() || !info.size) throw new Error(`Missing mod artifact: ${mod}`);
    }
  const current = await getClientStatus(project, session, target);
  if (
    current.startedAt !== record.startedAt ||
    current.status !== 'ready' ||
    (await ownerState(instance.endpoint)) !== 'agent'
  )
    throw new Error('Client changed during build');
  if (!options.restart) return { mode: 'hotswap', log, ...(await debugJvm(options, { action: 'reload' })) };
  const stopped = await stopClient(project, session, target);
  if (stopped.exitCode !== 0) throw new Error(`Unclean exit; inspect ${stopped.log} before relaunching`);
  const runtime = options.build
    ? { ...project.runtime, options: { ...args, build: false } }
    : project.runtime;
  const started = await startClient({ ...project, runtime }, session, target);
  await waitForGame(options, record.connect ? 'worldReady' : 'menuReady');
  return { mode: 'restart', log, pid: started.pid, session, target };
}

export function survivalSteps(existing: boolean) {
  const steps: Record<string, unknown>[] = [];
  if (!existing)
    steps.push({
      call: 'world.create',
      with: {
        name: 'mchd-check',
        seed: '1',
        gameMode: 'survival',
        difficulty: 'peaceful',
        allowCommands: true,
      },
      timeoutMs: 240000,
    });
  steps.push(
    { call: 'wait.until', with: { condition: 'worldReady' }, timeoutMs: 120000 },
    { call: 'wait.until', with: { condition: 'noScreen' }, timeoutMs: 120000 },
    { call: 'wait.ticks', with: { ticks: 20 } },
    { call: 'runtime.lifecycle', assert: { path: 'worldReady', equals: true } },
  );
  return steps;
}

function scenario(kind: string, options: Options) {
  const steps: Record<string, unknown>[] = [];
  if (kind === 'network') {
    if (options.peer === options.target) throw new Error('Choose two different client targets');
    steps.push({
      barrier: { targets: [options.target, options.peer], condition: 'worldReady', timeoutMs: 120000 },
    });
  } else if (kind === 'config') {
    if (!options.label)
      throw new Error('Supply --label with the exact config button text on the current screen');
    steps.push(
      { call: 'gui.click', with: { text: options.label }, assert: { path: 'handled', equals: true } },
      { call: 'wait.frames', with: { frames: 3 } },
      { call: 'gui.inspect', saveAs: 'config-screen' },
    );
  } else {
    steps.push(...survivalSteps(!!options.session));
    if (kind === 'inventory')
      steps.push(
        { call: 'gui.open', with: { screen: 'inventory' } },
        { call: 'wait.frames', with: { frames: 3 } },
        { call: 'gui.inspect', saveAs: 'inventory', assert: { path: 'slots.0.index', equals: 0 } },
        { call: 'gui.open', with: { screen: 'none' } },
      );
    if (kind === 'world')
      steps.push({
        call: 'world.inspect',
        saveAs: 'world',
        ...(!options.session ? { assert: { path: 'seed', equals: 1 } } : {}),
      });
  }
  return scenarioSchema.parse({ schemaVersion: 1, name: `Check ${kind}`, steps });
}

export async function assist(input: z.input<typeof assistSchema>) {
  const options = assistSchema.parse(input);
  if (options.action === 'diff') {
    if (!options.before || !options.after)
      throw new Error('Diff requires --before and --after report.json files');
    return compareReports(options.before, options.after);
  }
  if (options.action === 'refresh') return refresh(options);
  if (options.restart || options.build) throw new Error('--build and --restart require refresh');
  const project = await readTargetConfig(options.session ? options : { config: options.config });
  let stack = '';
  if (options.stack) {
    if ((await stat(options.stack)).size > 4 * 1024 * 1024) throw new Error('Stack file exceeds 4 MiB');
    stack = await readFile(options.stack, 'utf8');
  }
  if (options.action === 'inspect' && options.session) {
    const diagnosis = await diagnose(options);
    const record = await getClientStatus(project, options.session, options.target);
    const namedFrames = [];
    if (
      record.status === 'ready' &&
      project.runtime.options.jdwpPort &&
      (await debugJvm(options, { action: 'status' })).paused
    ) {
      const frames = z
        .array(
          z.object({
            className: z.string(),
            method: z.string(),
            line: z.int(),
            source: z.string().optional(),
          }),
        )
        .parse((await debugJvm(options, { action: 'stack' })).stack);
      for (const { className, method, line, source } of frames) {
        namedFrames.push({
          className,
          method,
          line: line > 0 ? line : undefined,
          file: source ? basename(source) : undefined,
          source: source && isAbsolute(source) ? source : undefined,
        });
      }
    }
    namedFrames.push(...diagnosis.frames.filter((frame) => frame.source));
    return { diagnosis, ...(await inspectMod(project, options.changed, stack, namedFrames)) };
  }
  const inspection = await inspectMod(project, options.changed, stack);
  if (options.action === 'inspect') return inspection;
  const inferred =
    inspection.behavior.checks.includes('vertical-hotbar') && inspection.features[0] === 'hud'
      ? 'vertical-hotbar'
      : inspection.features[0];
  const kind = options.feature === 'auto' ? inferred : options.feature;
  if (!kind)
    throw new Error(
      'No matching test inferred. Choose --feature hud, vertical-hotbar, inventory, network, config or world.',
    );
  if (options.temporal && kind !== 'hud') throw new Error('Temporal options require the hud feature');
  if (kind === 'network' && !options.session && options.action === 'verify')
    throw new Error('Network verification requires a prepared multiplayer session');
  const probe = scenario(kind, options);
  const base = join(project.artifacts, 'plans');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, `${kind}-`));
  const steps: unknown[] = [{ scenario: 'probe.yaml' }];
  if (kind === 'hud') steps.push({ temporal: options.temporal ?? {} });
  if (kind === 'vertical-hotbar')
    steps.push({ hud: { toggle: true, orientation: 'vertical', minHearts: 1 } });
  if (kind === 'network')
    steps.push({ compare: { kind: 'players', targets: [options.target, options.peer], timeoutMs: 5000 } });
  const file = join(directory, 'suite.yaml');
  await Promise.all([
    writeFile(join(directory, 'probe.yaml'), stringify(probe)),
    writeFile(file, stringify({ schemaVersion: 1, name: probe.name, steps })),
    writeFile(join(directory, 'inspection.json'), JSON.stringify(inspection, null, 2)),
  ]);
  const plan = {
    feature: kind,
    file,
    changed: inspection.changed,
    targets: inspection.targets.slice(0, 12),
    breakpoints: inspection.targets
      .filter((t) => t.method && ['exception', 'injection'].includes(t.kind))
      .map((t) => ({ action: 'method', className: t.className, method: t.method }))
      .slice(0, 12),
    features: inspection.features,
    behavior: inspection.behavior,
    requires: kind === 'network' ? 'multiplayer' : options.session ? 'prepared client' : 'disposable client',
  };
  if (options.action === 'plan') return plan;
  const report = await regress({
    config: options.config,
    file,
    target: options.target,
    session: options.session,
  });
  const comparison = options.before
    ? await compareReports(options.before, join(report.directory, 'report.json'))
    : undefined;
  return { plan, report, comparison, passed: report.passed };
}
