import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { rejectSymlinkPath } from './sessions.js';
import { persistAudio } from './audio-artifact.js';
import { captureLayer } from './hud-capture.js';
import { inquiry } from './inquiry-budget.js';
import { inspect, isDeepStrictEqual } from 'node:util';
import {
  scenarioSchema,
  type Scenario,
  type ScenarioAssertion,
  type ScenarioCallStep,
} from '@mc-headless-debug/protocol';
import { readProjectConfig, readScenario } from './config.js';
import { loadConfiguredAdapter, requireCapabilities, resolveScenarioRuntime } from './adapters.js';
import { RpcClient } from './rpc-client.js';
import { readTargetConfig, type TargetOptions } from './target.js';

export type ResolveScenarioTarget = (target: string) => Promise<RpcClient>;
export type ScenarioProgress = (line: string) => void;

type PathSegment = string | number;

const writeProgress: ScenarioProgress = (line) => process.stdout.write(`${line}\n`);

export function parseAssertionPath(path: string | undefined): PathSegment[] {
  if (path === undefined || path === '$') return [];
  if (path.startsWith('/')) {
    return path
      .slice(1)
      .split('/')
      .map((segment) => {
        const decoded = segment.replaceAll('~1', '/').replaceAll('~0', '~');
        return /^(0|[1-9][0-9]*)$/.test(decoded) ? Number(decoded) : decoded;
      });
  }
  const normalized = path.startsWith('$.') ? path.slice(2) : path;
  if (normalized.length === 0) {
    throw new Error(`Invalid assertion path: ${path}`);
  }
  const segments = normalized.split('.');
  if (segments.some((segment) => segment.length === 0)) {
    throw new Error(`Invalid assertion path: ${path}`);
  }
  return segments.map((segment) => (/^(0|[1-9][0-9]*)$/.test(segment) ? Number(segment) : segment));
}

export function valueAtPath(result: unknown, path: PathSegment[]): unknown {
  let value = result;
  for (const segment of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, segment)) {
      return undefined;
    }
    value = (value as Record<PropertyKey, unknown>)[segment];
  }
  return value;
}

export class ScenarioAssertionError extends Error {}

function assertResult(
  assertion: ScenarioAssertion,
  path: PathSegment[],
  result: unknown,
  label: string,
): void {
  let actual = valueAtPath(result, path);
  if (assertion.where) {
    if (!Array.isArray(actual)) throw new ScenarioAssertionError(`Expected an array at ${assertion.path ?? 'result'} for where`);
    const fields = Object.entries(assertion.where);
    let count = 0;
    for (const row of actual) {
      if (row && typeof row === 'object' && fields.every(([key, value]) => Object.hasOwn(row, key) && row[key] === value)) count++;
    }
    actual = count;
  }
  if (!isDeepStrictEqual(actual, assertion.equals)) {
    const location = assertion.path === undefined ? 'result' : `result.${assertion.path}`;
    throw new ScenarioAssertionError(
      `Scenario assertion failed for ${label} at ${location}${assertion.where ? ` matching ${JSON.stringify(assertion.where)}` : ''}: expected ` +
        `${inspect(assertion.equals, { depth: 8 })}, received ${inspect(actual, { depth: 8 })}`,
    );
  }
}

function callSteps(scenario: Scenario): ScenarioCallStep[] {
  return scenario.steps.flatMap((step) => {
    if ('parallel' in step) return step.parallel;
    if ('call' in step) return [step];
    return [];
  });
}

async function resolvedClients(
  scenario: Scenario,
  client: RpcClient | undefined,
  resolveTarget: ResolveScenarioTarget | undefined,
): Promise<Map<string, RpcClient>> {
  const calls = callSteps(scenario);
  if (client === undefined && calls.some((step) => step.target === undefined)) {
    throw new Error('Scenario step is missing a target and no default client was provided');
  }

  const targets = new Set<string>();
  for (const step of calls) {
    if (step.target !== undefined) targets.add(step.target);
  }
  for (const step of scenario.steps) {
    if ('barrier' in step) {
      for (const target of step.barrier.targets) targets.add(target);
    }
  }
  if (targets.size > 0 && resolveTarget === undefined) {
    throw new Error('Scenario uses named targets but no target resolver was provided');
  }

  const entries = await Promise.all(
    [...targets].map(async (target) => {
      const resolved = await resolveTarget!(target);
      if (resolved === undefined || typeof resolved.call !== 'function') {
        throw new Error(`Target resolver did not return an RPC client for: ${target}`);
      }
      return [target, resolved] as const;
    }),
  );
  return new Map(entries);
}

function clientFor(
  step: ScenarioCallStep,
  client: RpcClient | undefined,
  targets: ReadonlyMap<string, RpcClient>,
): RpcClient {
  if (step.target === undefined) return client!;
  const targetClient = targets.get(step.target);
  if (targetClient === undefined) {
    throw new Error(`Scenario target was not resolved: ${step.target}`);
  }
  return targetClient;
}

export interface TraceSummary {
  name: string;
  text: string[];
  screenshot?: string;
  evidence?: string;
  truncated: boolean;
}

export async function executeCall(
  step: ScenarioCallStep,
  client: RpcClient,
  outputDirectory: string,
  assertionPath: PathSegment[] | undefined = step.assert ? parseAssertionPath(step.assert.path) : undefined,
  traces?: TraceSummary[],
): Promise<unknown> {
  let params = step.with;
  if ((step.call === 'gui.click' || step.call === 'gui.hover') && ('text' in params || 'slot' in params)) {
    const gui = (await client.call('gui.inspect')) as {
      widgets: Record<string, unknown>[];
      slots?: Record<string, unknown>[];
    };
    const slots = 'slot' in params;
    const matches = (slots ? (gui.slots ?? []) : gui.widgets).filter(
      (item) =>
        item.active !== false &&
        item.visible !== false &&
        (slots ? item.index === params.slot : item.message === params.text),
    );
    if (matches.length !== 1 || typeof matches[0]?.ref !== 'string')
      throw new Error('Replay selector missing or ambiguous');
    const { text, slot, ...rest } = params;
    params = { ...rest, ref: matches[0].ref };
  }
  const sampled = step.call === 'screenshot.capture' && ['layer', 'region', 'samples', 'stableFrames'].some(key => key in params);
  if (sampled && !step.saveAs) throw new Error('Sampled captures require saveAs');
  if (sampled) {
    await rejectSymlinkPath(outputDirectory, resolve(outputDirectory, `${step.saveAs}.png`));
    await rejectSymlinkPath(outputDirectory, resolve(outputDirectory, `${step.saveAs}.png.motion`));
  }
  let result = sampled
    ? await captureLayer(client, params, resolve(outputDirectory, `${step.saveAs}.png`), step.timeoutMs)
    : await client.call(step.call, params, step.timeoutMs);
  if (step.saveAs && (step.call === 'audio.record' || step.call === 'audio.stop') && client.managedGame) {
    result = await persistAudio(result, client.managedGame, outputDirectory, step.saveAs);
  }
  if (step.saveAs !== undefined) {
    let saved = result;
    const traceImage = step.call === 'gui.trace' && params.screenshot === true;
    if (!sampled && (step.call === 'screenshot.capture' || traceImage) && client.managedScreenshots) {
      // The worker's game directory is removed on disposable session cleanup.
      // Rebase guest paths on the known instance rather than trusting the RPC path.
      const capture = z.looseObject({ path: z.string() }).parse(result);
      const name = basename(capture.path);
      if (!name.endsWith('.png')) throw new Error('Expected a PNG screenshot');
      const source = resolve(client.managedScreenshots, name);
      const path = resolve(outputDirectory, `${step.saveAs}${traceImage ? '.trace' : ''}.png`);
      await rejectSymlinkPath(client.managedScreenshots, source);
      await rejectSymlinkPath(outputDirectory, path);
      await copyFile(source, path);
      saved = { ...capture, path };
    }
    await writeFile(resolve(outputDirectory, `${step.saveAs}.json`), `${JSON.stringify(saved, null, 2)}\n`);
  }
  if (traces && step.call === 'gui.trace') {
    const trace = result as { draws: { text?: string }[]; truncated: boolean; path?: string };
    traces.push({ name: step.saveAs ?? step.name ?? step.call, truncated: trace.truncated,
      text: trace.draws.flatMap(draw => draw.text === undefined ? [] : [draw.text]),
      ...(step.saveAs ? { evidence: pathToFileURL(resolve(outputDirectory, `${step.saveAs}.json`)).href } : {}),
      ...(step.saveAs && client.managedScreenshots && trace.path ? { screenshot: pathToFileURL(resolve(outputDirectory, `${step.saveAs}.trace.png`)).href } : {}),
    });
  }
  if (step.assert !== undefined) {
    assertResult(step.assert, assertionPath!, result, step.name ?? step.call);
  }
  return result;
}

export function scenarioOutput(artifacts: string, name: string) {
  return resolve(artifacts, name.replaceAll(/[^a-z0-9-]+/gi, '-') || 'scenario');
}

export async function runScenario(
  scenario: Scenario,
  client: RpcClient | undefined,
  artifacts: string,
  resolveTarget?: ResolveScenarioTarget,
  onProgress: ScenarioProgress = writeProgress,
  traces?: TraceSummary[],
): Promise<string> {
  const parsed = scenarioSchema.parse(scenario);
  const assertions = new Map<ScenarioCallStep, PathSegment[]>();
  for (const step of callSteps(parsed)) {
    if (step.assert !== undefined) {
      assertions.set(step, parseAssertionPath(step.assert.path));
    }
  }
  const targets = await resolvedClients(parsed, client, resolveTarget);
  const outputDirectory = scenarioOutput(artifacts, parsed.name);
  await mkdir(outputDirectory, { recursive: true });

  for (const [index, step] of parsed.steps.entries()) {
    inquiry()?.check();
    const number = String(index + 1).padStart(2, '0');
    if ('call' in step) {
      await executeCall(step, clientFor(step, client, targets), outputDirectory, assertions.get(step), traces);
      onProgress(`${number} ${step.name ?? step.call}`);
      continue;
    }
    if ('parallel' in step) {
      const parallelTraces = traces && step.parallel.map((): TraceSummary[] => []);
      await Promise.all(
        step.parallel.map((call, index) =>
          executeCall(call, clientFor(call, client, targets), outputDirectory, assertions.get(call), parallelTraces?.[index]),
        ),
      );
      if (parallelTraces) traces?.push(...parallelTraces.flat());
      for (const [parallelIndex, call] of step.parallel.entries()) {
        onProgress(`${number}.${String(parallelIndex + 1).padStart(2, '0')} ${call.name ?? call.call}`);
      }
      continue;
    }

    await Promise.all(
      step.barrier.targets.map(async (target) => {
        const targetClient = targets.get(target)!;
        await targetClient.call(
          'wait.until',
          { ...step.barrier.with, condition: step.barrier.condition },
          step.barrier.timeoutMs,
        );
      }),
    );
    onProgress(`${number} ${step.name ?? `barrier ${step.barrier.condition}`}`);
  }
  return outputDirectory;
}

export async function runScenarioFile(
  file: string,
  options: TargetOptions,
  onProgress: ScenarioProgress = writeProgress,
  traces?: TraceSummary[],
): Promise<string> {
  if (options.target !== undefined && options.session === undefined) {
    throw new Error('Specify both session and target to select a managed client');
  }

  const [scenario, project] = await Promise.all([readScenario(file), readProjectConfig(options.config)]);
  async function validatedClient(config: typeof project, target?: string) {
    const client = await RpcClient.fromEndpoint(config.endpoint);
    const steps = callSteps(scenario).filter((step) => (step.target ?? options.target) === target);
    const barriers = scenario.steps.filter(
      (step) => 'barrier' in step && target && step.barrier.targets.includes(target),
    );
    if (config.runtime.options.dedicated) {
      if (
        barriers.length ||
        steps.some(
          (step) =>
            step.call !== 'server.command' && !/^execution\.(status|pause|resume|step)$/.test(step.call),
        )
      ) {
        throw new Error(
          `Dedicated target ${target} only supports server.command and simulation clock controls`,
        );
      }
      return client;
    }
    const runtime = resolveScenarioRuntime(config, scenario);
    const adapter = await loadConfiguredAdapter(config, runtime);
    requireCapabilities(adapter, { ...scenario, steps: [...steps, ...barriers] });
    const status = (await client.call('runtime.status')) as { adapter?: string };
    if (status.adapter && status.adapter !== runtime.adapter) {
      throw new Error(
        `Scenario requires ${runtime.adapter}, but ${target ?? 'the connected runtime'} is ${status.adapter}`,
      );
    }
    return client;
  }
  if (options.session === undefined) {
    const client = await validatedClient(project);
    return runScenario(scenario, client, project.artifacts, undefined, onProgress, traces);
  }

  const managed = new Map<string, Promise<{ client: RpcClient; artifacts: string }>>();
  const resolveManaged = (target: string) => {
    let pending = managed.get(target);
    if (pending === undefined) {
      pending = readTargetConfig({
        config: options.config,
        session: options.session,
        target,
      }).then(async (config) => ({
        client: await validatedClient(config, target),
        artifacts: config.artifacts,
      }));
      managed.set(target, pending);
    }
    return pending;
  };
  const defaultManaged = options.target === undefined ? undefined : await resolveManaged(options.target);
  return runScenario(
    scenario,
    defaultManaged?.client,
    defaultManaged?.artifacts ?? project.artifacts,
    async (target) => (await resolveManaged(target)).client,
    onProgress,
    traces,
  );
}
