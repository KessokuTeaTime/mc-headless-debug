import { randomUUID } from 'node:crypto';
import { jarHashes, sha256 } from './comparison.js';
import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import {
  scenarioTargetSchema as id,
  type ProjectConfig,
  type ScenarioCallStep,
} from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { loadConfiguredAdapter, requireCapabilities } from './adapters.js';
import { planCause } from './cause-plan.js';
import { traceWrites } from './cause-trace.js';
import { assessFix, type Guard } from './cause-verdict.js';
import { readProjectConfig, readScenario } from './config.js';
import { baseCheckpoint, onBranch, planInvestigation, stepsOf } from './investigate.js';
import { locate, traceSteps } from './investigation-trace.js';
import type { RpcClient } from './rpc-client.js';
import { parseAssertionPath, valueAtPath } from './scenario-runner.js';
import { rejectSymlinkPath, writeJson } from './sessions.js';

const path = z.string().min(1);
const common = { file: path, target: id.default('alice'), source: z.array(path).default([]) };
const execution = { ...common, setup: path.optional(), from: path.optional(), guards: path.optional() };
export const causeSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...common, action: z.literal('plan') }),
  z.strictObject({ ...execution, action: z.literal('trace') }),
  z.strictObject({ ...execution, action: z.literal('verify'), replace: path, candidate: path }),
]);
const baseSchema = z.object({ source: id, snapshot: id, target: id, world: path.optional() });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function hashJar(file: string) {
  if (!file.endsWith('.jar') || !(await stat(file)).isFile()) throw new Error(`Expected a JAR: ${file}`);
  return sha256(file);
}

export async function variants(project: ProjectConfig, swap?: { replace: string; candidate: string }) {
  const { bridgeOnly, mods } = project.runtime.options;
  if (bridgeOnly && swap) throw new Error('Cannot replace a mod in a bridge-only project');
  if (!bridgeOnly && (!Array.isArray(mods) || !mods.length))
    throw new Error('Specify prebuilt runtime.options.mods or bridgeOnly');
  const original = bridgeOnly
    ? []
    : z
        .array(path)
        .parse(mods)
        .map((file) => resolve(project.projectRoot, file));
  const paths = [...original];
  if (swap) {
    const index = paths.findIndex((file) => basename(file) === swap.replace);
    if (index < 0) throw new Error(`Unknown mod filename: ${swap.replace}`);
    paths[index] = resolve(swap.candidate);
  }
  const hashes = new Map<string, string>();
  async function describe(files: string[]) {
    const entries: Record<string, string> = {};
    const used = new Set(['mchd-bridge.jar']);
    for (const file of files) {
      const key = basename(file).toLowerCase();
      if (used.has(key)) throw new Error(`Duplicate mod JAR filename: ${key}`);
      used.add(key);
      const sha = hashes.get(file) ?? (await hashJar(file));
      hashes.set(file, sha);
      entries[basename(file)] = sha;
    }
    return { mods: files, hashes: entries };
  }
  const before = await describe(original);
  if (!swap) return { before };
  const after = await describe(paths);
  if (before.hashes[swap.replace] === after.hashes[basename(swap.candidate)])
    throw new Error('Candidate JAR bytes are unchanged');
  return { before, after };
}

const readOnly = new Set([
  'runtime.lifecycle',
  'player.get',
  'player.list',
  'player.inventory',
  'world.inspect',
  'gui.inspect',
  'input.state',
  'entity.query',
  'world.getBlock',
  'clock.status',
  'execution.status',
]);
async function evaluate(client: RpcClient, guards: ScenarioCallStep[]) {
  const results: Guard[] = [];
  for (const [index, guard] of guards.entries()) {
    const assertion = guard.assert!;
    const result = await client.call(guard.call, guard.with, guard.timeoutMs);
    const actual = valueAtPath(result, parseAssertionPath(assertion.path));
    results.push({
      name: guard.name ?? `${index + 1}: ${guard.call}.${assertion.path}`,
      actual,
      expected: assertion.equals,
      passed: isDeepStrictEqual(actual, assertion.equals),
    });
  }
  return results;
}

export async function cause(config: string, input: z.input<typeof causeSchema>) {
  const request = causeSchema.parse(input);
  const project = await readProjectConfig(config);
  const scenario = await readScenario(request.file);
  const { target } = request;
  const { actions, probe } = planInvestigation(scenario, target, project);
  const normalized = { ...scenario, steps: [...actions.map((a) => a.input), probe] };
  const plan = await planCause(
    project,
    normalized,
    request.source.map((root) => resolve(root)),
  );
  if (request.action === 'plan') return plan;
  if (request.setup && request.from) throw new Error('Use --setup or --from, not both');
  if (
    project.runtime.options.server ||
    project.runtime.options.dedicated ||
    project.runtime.backend === 'wsl'
  )
    throw new Error('Causal debugging requires a local JDI-capable client');
  const { before, after } = await variants(project, request.action === 'verify' ? request : undefined);
  const setup = request.setup ? stepsOf(await readScenario(request.setup), target, project) : [];
  if (setup.length && setup.filter((s) => s.call === 'world.create').length !== 1)
    throw new Error('Setup must create one world');
  const guards = request.guards ? stepsOf(await readScenario(request.guards), target, project) : [];
  if (guards.some((step) => !readOnly.has(step.call) || !step.assert?.path || step.saveAs))
    throw new Error('Guards must be read-only calls with an asserted path, without saveAs');
  requireCapabilities(await loadConfiguredAdapter(project), {
    ...scenario,
    steps: [...setup, ...scenario.steps, ...guards],
  });
  const root = join(project.artifacts, 'causes');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'run-'));
  const report = join(directory, 'report.json');
  const base = request.from
    ? baseSchema.parse(JSON.parse(await readFile(request.from, 'utf8')).base)
    : await baseCheckpoint(config, project, target, setup, directory);
  if (base.target !== target) throw new Error('Checkpoint target differs from the requested target');
  const origin = { ...base, world: base.world };
  await writeJson(join(directory, 'plan.json'), { plan, base, scenario, guards, before, after });
  const snapshotMods = join(
    project.projectRoot,
    '.mchd',
    'snapshots',
    base.source,
    base.snapshot,
    'targets',
    target,
    'game',
    'mods',
  );
  await rejectSymlinkPath(project.projectRoot, snapshotMods);
  const { 'mchd-bridge.jar': bridge, ...pinned } = await jarHashes(snapshotMods);
  if (!bridge || !isDeepStrictEqual(pinned, before.hashes))
    throw new Error('Original JARs differ from the checkpoint');
  async function sample(label: string, variant: typeof before) {
    const folder = join(directory, label),
      session = `cause-${randomUUID()}`;
    return onBranch(
      config,
      project,
      origin,
      session,
      folder,
      false,
      async ({ options, client, mods }) => {
        const { 'mchd-bridge.jar': installed, ...staged } = mods;
        if (bridge !== installed || !isDeepStrictEqual(variant.hashes, staged))
          throw new Error('Staged JARs differ from the pinned inputs');
        const evidence = await traceWrites(options, plan, folder, actions, (observer) =>
          traceSteps(options, client, folder, actions, probe, mods, undefined, observer),
        );
        const checks = await evaluate(client, guards);
        return { ...evidence, guards: checks };
      },
      { target, mods: variant.mods.length ? variant.mods : undefined },
    );
  }
  const results: Awaited<ReturnType<typeof sample>>[] = [];
  try {
    const original = await sample('original', before);
    results.push(original);
    if (after) results.push(await sample('candidate', after));
    const verdict = results[1]
      ? assessFix(original, results[1])
      : {
          outcome: locate(original.trace).failed ? 'reproduced' : 'not-reproduced',
          original: locate(original.trace),
          passed:
            locate(original.trace).failed &&
            !original.overflow &&
            original.guards.every((g) => g.passed) &&
            original.bindings.some((b) => b.bound),
        };
    const runs = results.map(({ trace, states, ...evidence }) => ({
      session: trace.session,
      mods: trace.mods,
      ...evidence,
    }));
    const summary = { schemaVersion: 1, report, base, runs, ...verdict };
    await writeJson(report, summary);
    return summary;
  } catch (error) {
    const summary = {
      schemaVersion: 1,
      report,
      base,
      passed: false,
      outcome: 'inconclusive',
      completed: results.map((r) => r.eventsFile),
      error: message(error),
    };
    await writeJson(report, summary);
    return summary;
  }
}

export function registerCause(program: Command) {
  const group = program
    .command('cause')
    .description('Trace JVM field writes and compare checkpoint branches');
  for (const action of ['plan', 'trace', 'verify'] as const) {
    const command = group
      .command(`${action} <file>`)
      .option('-c, --config <file>', 'project config', 'mchd.config.yaml')
      .option('--target <name>', 'scenario client', 'alice')
      .option('--source <roots...>', 'Gradle source roots');
    if (action !== 'plan')
      command
        .option('--setup <file>', 'world setup scenario')
        .option('--from <report>', 'reuse a previous checkpoint report')
        .option('--guards <file>', 'read-only postconditions');
    if (action === 'verify')
      command
        .requiredOption('--replace <name>', 'original JAR basename')
        .requiredOption('--candidate <path>', 'trusted replacement JAR');
    command.action(async (file, { config, ...args }) => {
      const result = await cause(config, { action, file, ...args });
      console.log(JSON.stringify(result, null, 2));
      if ('passed' in result && !result.passed) process.exitCode = 1;
    });
  }
}
