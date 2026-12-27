import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  scenarioCallStepSchema,
  scenarioSchema,
  scenarioTargetSchema as id,
  type ScenarioCallStep,
  type ProjectConfig,
  type Scenario,
} from '@mc-headless-debug/protocol';
import { stringify } from 'yaml';
import { z } from 'zod';
import { loadConfiguredAdapter, requireCapabilities } from './adapters.js';
import { installedMods } from './comparison.js';
import { readProjectConfig, readScenario } from './config.js';
import { minimizeConflict, type ConflictClassification } from './conflict.js';
import { waitForGame } from './interaction.js';
import {
  divergence,
  locate,
  traceSchema,
  traceSteps,
  watchField,
  ReplayStepError,
  type Trace,
} from './investigation-trace.js';
import { ownerState } from './ownership.js';
import { containsSecret } from './recording.js';
import { RpcClient } from './rpc-client.js';
import { executeCall, parseAssertionPath, runScenario, valueAtPath } from './scenario-runner.js';
import {
  createSession,
  destroySession,
  pruneSession,
  startClient,
  stopClient,
  writeJson,
} from './sessions.js';
import { createStoppedSnapshot, forkSnapshot } from './snapshot.js';
import { readTargetConfig } from './target.js';

const file = z.string().min(1);
export const investigationSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('run'),
    file,
    setup: file.optional(),
    target: id.default('alice'),
    budget: z.int().min(0).max(64).default(0),
  }),
  z.strictObject({ action: z.literal('recover'), file, branch: id }),
  z.strictObject({ action: z.literal('locate'), file }),
]);
const checkpointSchema = z.strictObject({
  schemaVersion: z.literal(1),
  source: id,
  snapshot: id,
  target: id,
  world: file.optional(),
  beforeStep: z.int().positive(),
  inputHash: z.string().length(64),
});
const digest = (scenario: Scenario) => createHash('sha256').update(JSON.stringify(scenario)).digest('hex');
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const name = () => `repro-${randomUUID()}`;

export function stepsOf(scenario: Scenario, target: string, project: ProjectConfig) {
  if (containsSecret(scenario)) throw new Error('Do not persist a scenario containing credentials');
  if (scenario.runtime?.adapter && scenario.runtime.adapter !== project.runtime.adapter)
    throw new Error('Investigation adapter mismatch');
  return scenario.steps.map((step) => {
    if (!('call' in step) || (step.target && step.target !== target))
      throw new Error('Investigation requires sequential calls for one client');
    if (step.call === 'clock.rate')
      throw new Error('Use clock.freeze and clock.advance for reproducible timing instead of a live rate');
    if (['runtime.stop', 'execution.trace', 'world.publish', 'server.command'].includes(step.call))
      throw new Error(`Cannot investigate ${step.call}`);
    if ((step.call === 'gui.click' || step.call === 'gui.hover') && step.with.ref !== undefined)
      throw new Error('Use a stable widget text or slot instead of a live ref');
    if (step.assert) parseAssertionPath(step.assert.path);
    if (step.call === 'clock.capture' && (step.assert || step.saveAs))
      throw new Error('Timed captures automatically save a manifest; use an independent final probe');
    const { target: _, ...call } = step;
    return call;
  });
}

export function planInvestigation(scenario: Scenario, target: string, project: ProjectConfig) {
  const steps = stepsOf(scenario, target, project);
  const probe = steps.pop()!;
  watchField(probe);
  if (probe.saveAs || Object.keys(probe.with).length)
    throw new Error('The final state probe requires no parameters or saveAs');
  return { probe, actions: steps.map((input, i) => ({ input, step: i + 1 })) };
}

async function clientAt(config: string, session: string, target: string) {
  const options = { config, session, target };
  await waitForGame(options, 'menuReady');
  const instance = await readTargetConfig(options);
  const client = await RpcClient.fromEndpoint(instance.endpoint);
  return { options, client, mods: await installedMods(instance) };
}

async function openWorld(client: RpcClient, world?: string) {
  if (!world) return;
  await client.call('world.open', { name: world });
  for (const condition of ['worldReady', 'noScreen']) await client.call('wait.until', { condition }, 240000);
}

async function close(project: ProjectConfig, session: string, target: string) {
  const instance = await readTargetConfig({
    config: join(project.projectRoot, '.mchd', 'sessions', session, target, 'config.json'),
  });
  if ((await ownerState(instance.endpoint)) !== 'agent')
    throw new Error(`Input was taken over. Branch retained: ${session}`);
  const result = await stopClient(project, session, target);
  if (result.exitCode !== 0)
    throw new Error(`Unclean shutdown of ${session}; retained for diagnosis: ${result.log}`);
}

export async function baseCheckpoint(
  config: string,
  project: ProjectConfig,
  target: string,
  setup: ScenarioCallStep[],
  directory: string,
) {
  const source = name();
  const snapshotName = 'before-test';
  await createSession(project, source, project.runtime.backend);
  await writeJson(join(directory, 'source.json'), { source, snapshot: snapshotName, target });
  await startClient(project, source, target);
  let world: string | undefined;
  try {
    const { client } = await clientAt(config, source, target);
    if (setup.length) {
      await runScenario(
        { schemaVersion: 1, name: 'setup', steps: setup },
        client,
        directory,
        undefined,
        () => {},
      );
    }
  } catch (error) {
    await close(project, source, target);
    throw error;
  }
  const instance = await readTargetConfig({ config, session: source, target });
  if ((await ownerState(instance.endpoint)) !== 'agent')
    throw new Error(`Input taken over; source retained: ${source}`);
  await createStoppedSnapshot({ config, session: source }, snapshotName);
  if (setup.length) {
    const saves = join(dirname(instance.endpoint.tokenFile), 'game', 'saves');
    const folders = (await readdir(saves, { withFileTypes: true })).filter(
      (item) => item.isDirectory() && !item.name.startsWith('.'),
    );
    if (folders.length !== 1) throw new Error('Setup must create exactly one saved world');
    world = folders[0]!.name;
  }
  await pruneSession(project, source, true);
  const base = { source, snapshot: snapshotName, target, world };
  await writeJson(join(directory, 'source.json'), base);
  return base;
}

type Base = Awaited<ReturnType<typeof baseCheckpoint>>;
type Plan = ReturnType<typeof planInvestigation>;
export async function onBranch<T>(
  config: string,
  project: ProjectConfig,
  base: Base,
  session: string,
  directory: string,
  keep: boolean,
  run: (connection: Awaited<ReturnType<typeof clientAt>>) => Promise<T>,
  experiment?: { target: string; mods?: string[] | undefined },
) {
  await mkdir(directory, { recursive: true });
  await writeJson(join(directory, 'branch.json'), { session, base });
  await forkSnapshot({ config, session: base.source }, base.snapshot, session, experiment);
  let retained = false;
  try {
    const connection = await clientAt(config, session, base.target);
    await openWorld(connection.client, base.world);
    const result = await run(connection);
    retained = keep;
    return result;
  } finally {
    if (!retained) {
      await close(project, session, base.target);
      await destroySession(project, session);
    }
  }
}

async function recover(config: string, project: ProjectConfig, path: string, branch: string) {
  const checkpoint = checkpointSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  const { source, snapshot, target, world, beforeStep } = checkpoint;
  const folder = dirname(resolve(path));
  const scenario = await readScenario(join(folder, 'input.yaml'));
  if (digest(scenario) !== checkpoint.inputHash) throw new Error('Checkpoint input changed');
  const { actions, probe } = planInvestigation(scenario, target, project);
  const metadata = traceSchema
    .omit({ records: true })
    .parse(JSON.parse(await readFile(join(folder, 'reference.json'), 'utf8')));
  const records = (await readFile(join(folder, 'original', 'states.jsonl'), 'utf8'))
    .trimEnd()
    .split('\n')
    .slice(0, beforeStep)
    .map((line) => JSON.parse(line));
  const reference = traceSchema.parse({ ...metadata, records });
  if (beforeStep > actions.length + 1 || reference.records.length !== beforeStep)
    throw new Error('Invalid checkpoint prefix');
  const directory = await mkdtemp(join(dirname(resolve(path)), 'recovery-'));
  const trace = await onBranch(
    config,
    project,
    { source, snapshot, target, world },
    branch,
    directory,
    true,
    async (connection) => {
      if (!isDeepStrictEqual(connection.mods, reference.mods)) throw new Error('Checkpoint JARs changed');
      return traceSteps(
        connection.options,
        connection.client,
        directory,
        actions.slice(0, beforeStep - 1),
        probe,
        connection.mods,
      );
    },
  );
  const difference = divergence(reference, trace);
  return {
    session: branch,
    target,
    beforeStep,
    consistent: !difference,
    difference,
    trace: join(directory, 'trace.json'),
  };
}

// Confirm the exported YAML on a new client, without a fork, extra probes, or replay timing.
async function verifyExport(
  config: string,
  project: ProjectConfig,
  target: string,
  output: string,
  original: Trace,
) {
  const session = name();
  await createSession(project, session, project.runtime.backend);
  await startClient(project, session, target);
  try {
    const { client, mods } = await clientAt(config, session, target);
    if (!isDeepStrictEqual(mods, original.mods))
      return { session, confirmed: false, error: 'Installed JARs changed' };
    const { actions, probe } = planInvestigation(await readScenario(output), target, project);
    const directory = join(dirname(output), 'standalone');
    await mkdir(directory, { recursive: true });
    for (const action of actions) await executeCall(action.input, client, directory);
    const actual = valueAtPath(await client.call(probe.call, probe.with, probe.timeoutMs), [original.field]);
    return { session, confirmed: isDeepStrictEqual(actual, locate(original).actual), actual };
  } catch (error) {
    return { session, confirmed: false, error: message(error) };
  } finally {
    await close(project, session, target);
    await destroySession(project, session);
  }
}

export async function investigate(config: string, input: z.input<typeof investigationSchema>) {
  const request = investigationSchema.parse(input);
  if (request.action === 'locate')
    return locate(traceSchema.parse(JSON.parse(await readFile(request.file, 'utf8'))));
  const project = await readProjectConfig(config);
  if (project.runtime.options.server || project.runtime.options.dedicated)
    throw new Error('Automatic investigation needs a local client; fork multiplayer snapshots explicitly');
  if (request.action === 'recover') return recover(config, project, request.file, request.branch);
  const { file, target, budget } = request;
  const scenario = await readScenario(file);
  const { probe, actions } = planInvestigation(scenario, target, project);
  const setup = request.setup ? stepsOf(await readScenario(request.setup), target, project) : [];
  if (setup.length && setup.filter((s) => s.call === 'world.create').length !== 1)
    throw new Error('Setup must create a single world');
  const adapter = await loadConfiguredAdapter(project);
  requireCapabilities(adapter, {
    ...scenario,
    steps: [...setup, ...scenario.steps, scenarioCallStepSchema.parse({ call: 'execution.trace' })],
  });
  const root = join(project.artifacts, 'investigations');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'run-'));
  const report = join(directory, 'report.json');
  await writeFile(join(directory, 'input.yaml'), stringify(scenario), { mode: 0o600 });
  const inputHash = digest(scenario);
  const base = await baseCheckpoint(config, project, target, setup, directory);
  const checkpoints: string[] = [];
  const trials: { label: string; session: string; steps: number[]; trace?: string; error?: string }[] = [];
  async function trial(label: string, selected: Plan['actions'], record = false) {
    const folder = join(directory, label);
    const entry: (typeof trials)[number] = { label, session: name(), steps: selected.map((s) => s.step) };
    trials.push(entry);
    try {
      const trace = await onBranch(
        config,
        project,
        base,
        entry.session,
        folder,
        false,
        async (connection) => {
          const save = async (beforeStep: number, reference: Trace) => {
            const path = join(directory, `before-${beforeStep}.json`);
            if (!checkpoints.length) {
              const { records, ...metadata } = reference;
              await writeJson(join(directory, 'reference.json'), metadata);
            }
            await writeJson(path, { schemaVersion: 1, ...base, beforeStep, inputHash });
            checkpoints.push(path);
          };
          return traceSteps(
            connection.options,
            connection.client,
            folder,
            selected,
            probe,
            connection.mods,
            record ? save : undefined,
          );
        },
      );
      entry.trace = join(folder, 'trace.json');
      return trace;
    } catch (error) {
      entry.error = message(error);
      throw error;
    } finally {
      await writeJson(join(directory, 'trials.json'), trials);
    }
  }
  const original = await trial('original', actions, true);
  const replay = await trial('replay', actions);
  const location = locate(original);
  const difference = divergence(original, replay);
  let reduction;
  if (location.failed && !difference && budget > 0) {
    let attempts = 0;
    const classify = async (ids: string[]): Promise<ConflictClassification> => {
      let trace: Trace;
      try {
        trace = await trial(
          `trial-${++attempts}`,
          ids.map((id) => actions[Number(id) - 1]!),
        );
      } catch (error) {
        if (!(error instanceof ReplayStepError)) throw error;
        return 'inconclusive';
      }
      if (!isDeepStrictEqual(trace.mods, original.mods)) return 'inconclusive';
      const { actual, failed } = locate(trace);
      return !failed ? 'pass' : isDeepStrictEqual(actual, location.actual) ? 'fail' : 'inconclusive';
    };
    const all = actions.map((a) => String(a.step));
    const empty = all.length ? await classify([]) : 'fail';
    const result =
      empty === 'pass'
        ? await minimizeConflict(all, classify, budget - attempts)
        : {
            members: empty === 'fail' ? [] : all,
            minimal: empty === 'fail',
            inconclusive: empty === 'fail' ? [] : [[]],
          };
    const members = result.members.map(Number);
    const reduced = scenarioSchema.parse({
      schemaVersion: 1,
      name: `Reproduce ${scenario.name}`,
      steps: [...setup, ...members.map((i) => actions[i - 1]!.input), probe],
    });
    const output = join(directory, 'reproduce.yaml');
    await writeFile(output, stringify(reduced), { mode: 0o600 });
    const standalone = await verifyExport(config, project, target, output, original);
    reduction = {
      members,
      minimal: result.minimal && standalone.confirmed,
      inconclusive: result.inconclusive,
      attempts,
      output,
      standalone,
    };
  }
  const result = {
    schemaVersion: 1,
    report,
    base,
    location,
    checkpoints,
    trials,
    consistent: !difference,
    difference,
    reduction,
    outcome: difference ? 'diverged' : location.failed ? 'reproduced' : 'passed',
  };
  await writeJson(report, result);
  return result;
}
