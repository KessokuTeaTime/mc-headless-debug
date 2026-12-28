import { constants } from 'node:fs';
import { cp, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ProjectConfig, Scenario } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { loadConfiguredAdapter, requireCapabilities } from './adapters.js';
import { buildMod } from './assist.js';
import { readProjectConfig, readScenario } from './config.js';
import { initSchema, planProject, requireDependencies } from './init.js';
import { waitForGame } from './interaction.js';
import { refreshIteration } from './iteration-refresh.js';
import { evidenceHashes, matrixCases } from './iteration-matrix.js';
import { analyzeMatrix } from './matrix-analysis.js';
import { createLabSession, poolStatus, releaseClient } from './lab-pool.js';
import { ownerState } from './ownership.js';
import { RpcClient } from './rpc-client.js';
import { runScenario, scenarioOutput, ScenarioAssertionError, type TraceSummary } from './scenario-runner.js';
import { grant, iterationLease, revoke } from './service-lease.js';
import { getClientStatus, rejectSymlinkPath, startClient, writeJson } from './sessions.js';
import { readTargetConfig } from './target.js';

const path = z.string().min(1);
export const iterationSchema = z.strictObject({
  action: z.enum(['warm', 'run', 'status', 'stop']),
  config: path.optional(),
  project: path.optional(),
  loader: initSchema.shape.loader,
  scenario: path.optional(),
  matrix: path.optional(),
  row: z.int().min(1).max(128).optional(),
  setup: path.optional(),
  reset: path.optional(),
  checkpoint: z.string().max(100).refine(value => {
    const scopes = value.split(',');
    return new Set(scopes.map(scope => scope.split(':')[0])).size === scopes.length &&
      scopes.every(scope => /^(?:player|inventory|region(?::-?\d{1,8}){3}(?::(?:[1-9]|1[0-6])){3})$/.test(scope));
  }, 'Expected distinct player, inventory or region:x:y:z:width:height:depth scopes (dimensions 1–16)').optional(),
  debug: z.boolean().optional(),
  offline: z.boolean().optional(),
  build: z.boolean().optional(),
  restart: z.boolean().optional(),
  idleSeconds: z.int().min(1).max(3600).optional(),
  memoryMiB: z.int().min(1024).optional(),
});
export type IterationRequest = z.output<typeof iterationSchema>;
const target = 'alice';
const world = 'mchd-iteration';
const blocked = ['world.create', 'world.open', 'world.leave', 'world.publish', 'world.checkpoint', 'runtime.stop', 'resources.reload'];

function validateScenario(scenario: Scenario, project: ProjectConfig) {
  if (scenario.runtime && (scenario.runtime.adapter && scenario.runtime.adapter !== project.runtime.adapter ||
      scenario.runtime.backend && scenario.runtime.backend !== project.runtime.backend || scenario.runtime.options)) {
    throw new Error('Iteration runtime is controlled by the project, not the scenario');
  }
  let retire = false;
  for (const step of scenario.steps) {
    if ('barrier' in step) throw new Error('Iteration supports one integrated client');
    for (const call of 'parallel' in step ? step.parallel : [step]) {
      if (call.target && call.target !== target) throw new Error('Iteration targets alice only');
      if (blocked.includes(call.call)) throw new Error(`Iteration owns ${call.call}; supply only in-world steps`);
      // These actions can change client preferences, timing or pending recordings beyond the save.
      if (/^(gui\.scale|window\.resize|clock\.|execution\.|audio\.start)/.test(call.call)) retire = true;
    }
  }
  return retire;
}

async function projectFor(request: IterationRequest, directory: string) {
  if (!request.project) {
    const config = request.config!;
    return { config, project: await readProjectConfig(config) };
  }
  const options = initSchema.parse({ detect: true, backend: 'docker', loader: request.loader, debug: request.debug });
  const { config, detected } = await planProject(request.project, options);
  requireDependencies(detected);
  if (!detected?.mods.length) throw new Error('Build a runtime JAR before using --project');
  config.runtime.options.mods = detected.mods.map(file => resolve(request.project!, file));
  const file = join(directory, 'mchd.config.yaml');
  await writeJson(file, config);
  return { config: file, project: await readProjectConfig(file) };
}

class Timings {
  buildMs = 0;
  refreshMs = 0;
  shutdownMs = 0;
  launchMs = 0;
  prepareWorldMs = 0;
  restoreMs = 0;
  resetMs = 0;
  scenarioMs = 0;
  leaveMs = 0;
  totalMs = 0;

  async measure<T>(phase: Exclude<keyof Timings, 'measure' | 'totalMs'>, task: () => Promise<T>) {
    const before = performance.now();
    try { return await task(); }
    finally { this[phase] += Math.round(performance.now() - before); }
  }
}

interface LiveClient {
  config: string;
  project: ProjectConfig;
  session: string;
  pid: number;
  startedAt: string;
  client: RpcClient;
  state: string;
  token: string;
  setup: Scenario | undefined;
  activeReset?: Scenario | string | undefined;
  restoredSave?: string;
  startupMs: number;
}

async function leave(client: RpcClient) {
  await client.call('world.leave', {}, 120_000);
  await client.call('wait.until', { condition: 'menuReady' }, 120_000);
}

async function ready(client: RpcClient) {
  for (const condition of ['worldReady', 'noScreen']) {
    await client.call('wait.until', { condition }, 180_000);
  }
  await client.call('wait.ticks', { ticks: 10 });
}

// The baseline lives outside the container mount. Never reuse a directory Minecraft has opened.
async function restore(live: LiveClient, baseline: string) {
  const saves = join(live.state, 'game', 'saves');
  await rejectSymlinkPath(live.state, saves);
  // A Docker file share can still expose the previous world's lock under a reused name.
  if (live.restoredSave) await rm(live.restoredSave, { recursive: true, force: true });
  const save = await mkdtemp(join(saves, `${world}-`));
  live.restoredSave = save;
  await cp(baseline, save, { recursive: true, mode: constants.COPYFILE_FICLONE });
  return basename(save);
}

export class IterationSlot {
  private live?: LiveClient | undefined;
  private pendingSession: string | undefined;
  private token?: { state: string; key: string } | undefined;
  private readonly baseline: string;
  private readonly directory: string;
  private readonly memoryMiB: number;

  constructor(directory: string, memoryMiB: number) {
    this.directory = directory;
    this.memoryMiB = memoryMiB;
    this.baseline = join(directory, 'baseline');
  }

  get session() { return this.live?.session ?? this.pendingSession; }

  async close() {
    if (this.token) {
      await revoke(this.token.state, this.token.key);
      this.token = undefined;
    }
    await releaseClient(this.directory);
    if (await poolStatus(this.directory)) throw new Error('Return manual control and observe the client before stopping');
    this.live = undefined;
    this.pendingSession = undefined;
    await rm(this.baseline, { recursive: true, force: true });
  }

  private async launch(config: string, project: ProjectConfig, setup: Scenario | undefined, evidence: string, timings: Timings) {
    const session = await createLabSession(this.directory, project);
    this.pendingSession = session;
    await rm(this.baseline, { recursive: true, force: true });
    const options = { config, session, target };
    const worker = await timings.measure('launchMs', async () => {
      const started = await startClient(project, session, target);
      await waitForGame(options, 'menuReady');
      return started;
    });
    const instance = await readTargetConfig(options);
    const client = await RpcClient.fromEndpoint(instance.endpoint);
    const state = dirname(instance.endpoint.tokenFile);
    const key = await grant(state, Date.now() + 86_400_000);
    this.token = { state, key };
    await timings.measure('prepareWorldMs', () => iterationLease.run(key, async () => {
      await client.call('world.create', { name: world, seed: '1', gameMode: 'creative', allowCommands: true }, 240_000);
      await ready(client);
      if (setup) await runScenario(setup, client, join(evidence, 'setup'), async () => client, () => {});
      await leave(client);
      const save = join(state, 'game', 'saves', world);
      await rejectSymlinkPath(state, join(save, 'level.dat'));
      await stat(join(save, 'level.dat'));
      await rename(save, this.baseline).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EXDEV') throw error;
        await cp(save, this.baseline, { recursive: true });
      });
    }));
    this.live = { config, project, session, setup, pid: worker.pid!, startedAt: worker.startedAt,
      client, state, token: key, startupMs: timings.launchMs + timings.prepareWorldMs };
  }

  private async refresh(project: ProjectConfig, setup: Scenario | undefined, restart: boolean, reset?: Scenario | string) {
    const live = this.live;
    if (!live) return { mode: 'cold' };
    if (restart || !isDeepStrictEqual(project, live.project) || !isDeepStrictEqual(setup, live.setup)) {
      return { mode: 'restart', reason: restart ? 'requested' : 'configuration or setup changed' };
    }
    const record = await getClientStatus(project, live.session, target);
    if (record.status !== 'ready' || record.startedAt !== live.startedAt || record.pid !== live.pid) {
      return { mode: 'restart', reason: 'worker changed or exited' };
    }
    const options = { config: live.config, session: live.session, target };
    const instance = await readTargetConfig(options);
    if (await ownerState(instance.endpoint) !== 'agent') throw new Error('Iteration client is not agent-owned');
    const status = await live.client.call('runtime.lifecycle', {}, 5000) as { menuReady: boolean; worldLoaded: boolean };
    const disconnect = async () => {
      if (!live.activeReset) return;
      await leave(live.client);
      live.activeReset = undefined;
    };
    if (live.activeReset && status.worldLoaded) {
      if (!isDeepStrictEqual(reset, live.activeReset)) await iterationLease.run(live.token, disconnect);
    } else if (status.menuReady) live.activeReset = undefined;
    else return { mode: 'restart', reason: 'unexpected game state' };
    if (project.runtime.options.bridgeOnly) return { mode: 'unchanged' };
    const delta = await iterationLease.run(live.token, () => refreshIteration(options, project, disconnect));
    if (setup && delta.mode !== 'unchanged' && delta.mode !== 'restart') {
      return { mode: 'restart', reason: 'Regenerate mod-dependent setup after a change' };
    }
    return delta;
  }

  async execute(request: IterationRequest) {
    const start = performance.now();
    const { config, project } = await projectFor(request, this.directory);
    const { runtime } = project;
    const args = runtime.options;
    if (!['docker', 'macos'].includes(runtime.backend) || args.server || args.dedicated) {
      throw new Error('Iteration requires a Docker-backed integrated client');
    }
    if (!args.bridgeOnly && (!Array.isArray(args.mods) || !args.mods.length)) {
      throw new Error('Iteration needs explicit runtime.options.mods or bridgeOnly');
    }
    args.build = false;
    if (request.offline) args.offline = true;
    if (args.offline && request.build) throw new Error('Build mods before offline iteration');
    args.containerMemoryMiB = this.memoryMiB;
    if (request.debug !== undefined) args.debug = request.debug;
    const adapter = await loadConfiguredAdapter(project);
    const cases = request.matrix ? await matrixCases(request.scenario!, request.matrix) : undefined;
    const setup = request.setup ? await readScenario(request.setup) : undefined;
    const reset = request.reset ? await readScenario(request.reset) : undefined;
    const policy = request.checkpoint ?? reset;
    if (reset) {
      requireCapabilities(adapter, reset);
      if (!request.scenario || !reset.steps.length || validateScenario(reset, project)) {
        throw new Error('Use a nonempty in-world reset scenario with iterate run');
      }
    }
    if (setup) {
      requireCapabilities(adapter, setup);
      if (validateScenario(setup, project)) throw new Error('Setup must change only saved world state');
    }
    const root = join(project.artifacts, 'iterations');
    await mkdir(root, { recursive: true });
    if (!cases) {
      const scenario = request.scenario ? await readScenario(request.scenario) : undefined;
      if (scenario) requireCapabilities(adapter, scenario);
      return this.runCase(request, config, project, root, start, scenario, setup, policy);
    }
    for (const { scenario } of cases) {
      requireCapabilities(adapter, scenario);
      validateScenario(scenario, project);
    }
    const batch = await mkdtemp(join(root, 'matrix-'));
    const report = join(batch, 'report.json');
    const replay = { setup: !!setup, reset: !!reset, checkpoint: request.checkpoint };
    if (setup) await writeJson(join(batch, 'setup.json'), setup);
    if (reset) await writeJson(join(batch, 'reset.json'), reset);
    const rows = [];
    let baseline: Record<string, string> | undefined;
    const repeat = { ...request, build: false, restart: false };
    for (const [index, { params, scenario }] of cases.entries()) {
      const row = index + 1;
      await writeJson(join(batch, `case-${row}.json`), scenario);
      const result = await this.runCase(index ? repeat : request, config, project, batch,
        performance.now(), scenario, setup, policy);
      const hashes = result.output ? await evidenceHashes(result.output) : undefined;
      if (result.passed) baseline ??= hashes;
      const reference = baseline;
      const changed = hashes && reference && [...new Set([...Object.keys(reference), ...Object.keys(hashes)])]
        .filter(name => hashes[name] !== reference[name]);
      rows.push({ row, params, files: Object.keys(hashes ?? {}), passed: result.passed, assertionFailed: result.assertionFailed, traces: result.traces,
        report: result.report, output: result.output,
        errors: result.errors, worldReused: result.worldReused, ms: result.timings.totalMs, changed });
      if (!result.passed && !result.assertionFailed) break;
    }
    const failed = rows.filter(row => !row.passed).length;
    const analysis = await analyzeMatrix(batch, rows);
    const summary = { ...analysis, replay, passed: !failed && rows.length === cases.length, report, total: cases.length,
      failed, skipped: cases.length - rows.length, totalMs: Math.round(performance.now() - start), rows };
    await writeJson(report, summary);
    return summary;
  }

  private async runCase(request: IterationRequest, config: string, project: ProjectConfig, root: string,
    start: number, scenario: Scenario | undefined, setup: Scenario | undefined, policy: Scenario | string | undefined) {
    const args = project.runtime.options;
    const reset = typeof policy === 'string' ? undefined : policy;
    let retire = scenario && validateScenario(scenario, project);
    const directory = await mkdtemp(join(root, 'run-'));
    const report = join(directory, 'report.json');
    const progress: string[] = [];
    const errors: string[] = [];
    const timings = new Timings();
    const result = { passed: false, report, config, adapter: project.runtime.adapter, session: '', pid: 0,
      output: undefined as string | undefined, assertionFailed: false, traces: [] as TraceSummary[],
      reused: false, worldReused: false, refresh: 'none', reason: '', startupAvoidedMs: 0, timings, progress, errors };
    let touched = false;
    try {
      if (request.build) await timings.measure('buildMs', () => buildMod(project, directory));
      if (Array.isArray(args.mods)) {
        for (const file of args.mods) {
          const info = await stat(resolve(project.projectRoot, file));
          if (!info.isFile() || !info.size) throw new Error(`Invalid JAR: ${basename(file)}`);
        }
      }
      touched = true;
      const delta = await timings.measure('refreshMs', () => this.refresh(project, setup, !!request.restart, policy));
      result.refresh = delta.mode;
      result.reason = 'reason' in delta ? delta.reason ?? '' : '';
      if (delta.mode === 'restart') await timings.measure('shutdownMs', () => this.close());
      result.reused = !!this.live;
      if (!this.live) await this.launch(config, project, setup, directory, timings);
      const live = this.live!;
      result.session = live.session;
      result.pid = live.pid;
      result.startupAvoidedMs = result.reused ? live.startupMs : 0;
      if (scenario) {
        await iterationLease.run(live.token, async () => {
          result.worldReused = !!live.activeReset;
          if (!live.activeReset) await timings.measure('restoreMs', async () => {
            const name = await restore(live, this.baseline);
            await live.client.call('world.open', { name });
            await ready(live.client);
          });
          if (request.checkpoint) {
            await timings.measure('resetMs', async () => {
              await live.client.call('world.checkpoint', result.worldReused ? {} : { capture: request.checkpoint });
              if (result.worldReused) await live.client.call('wait.ticks', { ticks: 4 });
            });
          } else if (reset) {
            await timings.measure('resetMs', () => runScenario(
              reset, live.client, join(directory, 'reset'), async () => live.client, line => progress.push(`reset: ${line}`),
            ));
          }
          try {
            result.output = await timings.measure('scenarioMs', () => runScenario(
              scenario, live.client, directory, async () => live.client, line => progress.push(line), result.traces,
            ));
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
            // Parallel sibling RPCs may still be pending. Never race them against a world transition.
            result.assertionFailed = error instanceof ScenarioAssertionError;
            if (result.assertionFailed) result.output = scenarioOutput(directory, scenario.name);
            if (!result.assertionFailed || scenario.steps.some(step => 'parallel' in step)) retire = true;
          }
          live.activeReset = errors.length || retire ? undefined : policy;
          if (!retire && !live.activeReset) await timings.measure('leaveMs', () => leave(live.client));
        });
      }
      touched = !!retire;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    result.session ||= this.session ?? '';
    if (touched) {
      try { await timings.measure('shutdownMs', () => this.close()); }
      catch (error) { errors.push(`Cleanup failed: ${error}`); }
    }
    timings.totalMs = Math.round(performance.now() - start);
    result.passed = errors.length === 0;
    if (errors.length > 1) result.assertionFailed = false;
    await writeJson(report, result);
    return result;
  }
}
