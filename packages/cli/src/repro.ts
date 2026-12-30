import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { stringify } from 'yaml';
import { z } from 'zod';
import { loadConfiguredAdapter } from './adapters.js';
import { variants } from './cause.js';
import { installedMods, sha256 } from './comparison.js';
import { readProjectConfig } from './config.js';
import { minimizeConflict } from './conflict.js';
import { readServerSlots, slotReplaced } from './container-authority.js';
import { replayLayout } from './container-layout.js';
import { observe, waitForGame } from './interaction.js';
import { chestScenario, extractRepro, gestureSteps, replacement, restoreStack, type Actions, type Plan } from './repro-plan.js';
import { network } from './network.js';
import { replayMods, withReplayCapacity, type replayCapacity } from './repro-preflight.js';
import { componentData } from './component-data.js';
import { RpcClient } from './rpc-client.js';
import { runScenario } from './scenario-runner.js';
import { createSession, destroySession, startClient, writeJson } from './sessions.js';
import { readTargetConfig } from './target.js';

const path = z.string().min(1);
const inputs = { file: path, timeline: path.optional(), observed: z.boolean().optional() };
const launch = { ...inputs, jar: path, eulaFile: path, replace: path, repeats: z.int().min(1).max(30).optional(),
  minHits: z.int().min(1).max(30).optional(), delayMs: z.int().min(0).max(500).optional(),
  tickGaps: z.array(z.int().min(0).max(20)).min(1).max(8).refine(gaps => new Set(gaps).size === gaps.length,
    'Specify distinct tick gaps').optional() };
export const reproSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('plan'), ...inputs }),
  z.strictObject({ action: z.literal('reduce'), ...launch }),
  z.strictObject({ action: z.literal('verify'), ...launch, candidate: path }),
]).superRefine((request, ctx) => {
  if (request.action === 'plan') return;
  const repeats = request.repeats ?? 1;
  if ((request.minHits ?? 1) > repeats) ctx.addIssue({ code: 'custom', message: 'minHits cannot exceed repeats' });
  if (repeats * (request.tickGaps?.length ?? 1) > 30) ctx.addIssue({ code: 'custom', message: 'At most 30 attempts per input across all tick gaps' });
});

type Slots = Plan['initial'];
type Variant = Awaited<ReturnType<typeof variants>>['before'];
type State = { control: Slots; subject: Slots; server: Slots; personal?: Record<string, Slots> };

export function classifyReplay(plan: Plan, expected: Slots, state: State, initial = false) {
  if (!isDeepStrictEqual(state.server, state.control)) return 'inconclusive';
  if (!isDeepStrictEqual(state.server, expected)) return plan.inventory ? 'different-state' : 'inconclusive';
  if (plan.inventory && !isDeepStrictEqual(state.personal, initial ? plan.inventory.initial : plan.inventory.final)) return 'regressed';
  if (isDeepStrictEqual(state.subject, expected)) return 'pass';
  let matched = 0;
  for (const [index, value] of expected.entries()) {
    if (isDeepStrictEqual(value, state.subject[index])) continue;
    const recorded = plan.mismatches.find(m => m.slot === index);
    if (!recorded || !isDeepStrictEqual(recorded.expected, value) ||
        !isDeepStrictEqual(recorded.actual, state.subject[index])) return 'regressed';
    matched++;
  }
  return matched === plan.mismatches.length ? 'fail' : 'partial';
}

type Trial = { phase: string; operations: string[]; tickGap: number; outcome: ReturnType<typeof classifyReplay>; state: State };

type Verdict = Trial['outcome'];

export function summarizeReplays(outcomes: Verdict[], minHits = 1, offset = 0) {
  const counts: Partial<Record<Verdict, number>> = {};
  const examples: Partial<Record<Verdict, number>> = {};
  for (const [index, value] of outcomes.entries()) {
    counts[value] = (counts[value] ?? 0) + 1;
    examples[value] ??= offset + index;
  }
  // Never accept a deletion based on a mixture of valid and invalid end states.
  const outcome: Verdict = counts.inconclusive || !outcomes.length ? 'inconclusive'
    : counts.regressed ? 'regressed'
    : counts['different-state'] ? (counts['different-state'] === outcomes.length ? 'different-state' : 'inconclusive')
    : counts.fail ? (counts.fail >= minHits ? 'fail' : 'inconclusive') : counts.partial ? 'partial' : 'pass';
  const valid = (counts.pass ?? 0) + (counts.partial ?? 0) + (counts.fail ?? 0);
  // One-sided exact upper bound after zero adverse outcomes, assuming independent identical runs.
  const iidFailureUpper95 = outcome === 'pass' ? 1 - 0.05 ** (1 / outcomes.length) : null;
  return { outcome, counts, examples, attempts: outcomes.length, iidFailureUpper95,
    reproductionRate: valid ? (counts.fail ?? 0) / valid : null } as const;
}

async function replay(config: string, session: string, plan: Plan, directory: string) {
  const client = async (target: string) => RpcClient.fromEndpoint((await readTargetConfig({ config, session, target })).endpoint);
  const server = await client('server');
  const setup = chestScenario(plan);
  await runScenario(setup, undefined, directory, client, () => {});
  const inventory = plan.inventory;
  const stack = z.object({ index: z.int(), item: z.string(), count: z.int(), components: z.record(z.string(), z.string()),
    componentData: z.string().optional() });
  const decode = (s: z.infer<typeof stack>) => plan.componentData ? restoreStack(s, true) : s;
  const layout = replayLayout(plan.layout);
  const snapshot = async (target: string) => {
    const { gui } = await observe({ config, session, target, components: true, inventory: !!inventory, componentData: plan.componentData });
    const slots = z.array(stack).length(layout.size).parse(gui.slots?.filter(s => s.playerInventory === false))
      .sort((a, b) => a.index - b.index).map(decode);
    const personal = inventory ? z.array(stack).length(37).parse([
      ...gui.slots!.filter(s => s.playerInventory === true), gui.cursor
    ]).map(decode) : [];
    return { slots, personal };
  };
  const read = async (): Promise<State> => {
    const [control, subject, items] = await Promise.all([snapshot(plan.control), snapshot(plan.subject), readServerSlots(server, layout, plan.componentData)]);
    const authority = plan.initial.map(({ index }) => {
      const value = items.get(index);
      const components = componentData(value?.componentData ?? '{}');
      if (!plan.componentData && value?.damage !== undefined) components['minecraft:damage'] = String(value.damage);
      return { index, item: value?.item ?? 'minecraft:air', count: value?.count ?? 0, components };
    });
    return { control: control.slots, subject: subject.slots, server: authority,
      ...(inventory && { personal: { [plan.control]: control.personal, [plan.subject]: subject.personal } }) };
  };
  const set = async (stack: Plan['expected']) => {
    const lines = z.array(z.string()).parse(await server.call('server.command', { command: replacement(stack) }));
    if (!slotReplaced(lines, layout.blocks[Math.floor(stack.index / 27)]!)) {
      throw new Error(`Server rejected slot ${stack.index}: ${lines.join('; ')}`);
    }
  };
  const touched = new Set(plan.actions.flatMap(a => 'index' in a ? [a.index] : []));
  async function settle(expected: Slots, initial = false): Promise<Pick<Trial, 'outcome' | 'state'>> {
    const deadline = performance.now() + 8000;
    let previous: State | undefined;
    let stable = 0;
    let since = 0;
    do {
      const state = await read();
      const outcome = classifyReplay(plan, expected, state, initial);
      stable = isDeepStrictEqual(previous, state) ? stable + 1 : 1;
      if (stable === 1) since = performance.now();
      if (outcome !== 'inconclusive' && stable >= 3 &&
          (plan.evidence.kind !== 'observed' || performance.now() - since >= 1000)) return { outcome, state };
      previous = state;
      await delay(200);
    } while (performance.now() < deadline);
    return { outcome: 'inconclusive' as const, state: previous };
  }
  let first = true;
  return async (actions: Actions, gap: number) => {
    if (inventory && !first) {
      // Closing returns carried stacks. Recreate the menus and both players' inventory
      // before deletion trials, including those that ended mid-drag or after a drop.
      for (const target of [plan.control, plan.subject]) {
        const player = await client(target);
        await player.call('gui.key', { key: 256 });
        await player.call('wait.until', { condition: 'noScreen' });
      }
      await runScenario(setup, undefined, directory, client, () => {});
    } else if (!inventory) {
      const { server: current } = await read();
      for (const i of touched) if (!isDeepStrictEqual(current[i], plan.initial[i])) await set(plan.initial[i]!);
    }
    first = false;
    const initial = await settle(plan.initial, true);
    if (initial.outcome !== 'pass') throw new Error('Cannot restore the recorded initial chest on both clients');
    const expected = plan.initial.slice();
    if (inventory) {
      await runScenario({ ...setup, steps: gestureSteps(actions, gap) }, undefined, directory, client, () => {});
    } else {
      for (const { id, ...action } of actions) {
        if ('params' in action) throw new Error('Expected server writes');
        await set(action);
        expected[action.index] = action;
      }
    }
    return settle(inventory?.reference ?? expected);
  };
}

export async function repro(config: string, input: z.input<typeof reproSchema>) {
  const request = reproSchema.parse(input);
  const plan = await extractRepro(request.file, request.timeline, request.observed);
  if (request.action === 'plan') return plan;
  if (request.tickGaps && !plan.inventory) throw new Error('Tick gaps require a player gesture capture');
  const { repeats = 1, minHits = 1, delayMs = 0, tickGaps = [plan.inventory ? 2 : 0] } = request;
  const project = await readProjectConfig(config);
  if (!['docker', 'macos'].includes(project.runtime.backend)) throw new Error('Chest replay requires Docker');
  const { before, after } = await variants(project, request.action === 'verify' ? request : undefined);
  const original = before.mods.find(file => basename(file) === request.replace);
  if (!original) throw new Error('Select an installed subject mod by filename');
  const reference = before.mods.filter(file => file !== original);
  const { manifest: { target } } = await loadConfiguredAdapter(project);
  const environment = await replayMods({ loader: target.loader, minecraftVersion: target.gameVersion,
    loaderVersion: target.loaderVersion }, reference, original, request.action === 'verify' ? resolve(request.candidate) : undefined);
  let capacity: ReturnType<typeof replayCapacity> | undefined;
  const referenceHashes = { ...before.hashes };
  delete referenceHashes[request.replace];
  const { eulaFile } = request;
  const jar = resolve(project.projectRoot, request.jar);
  const serverHash = await sha256(jar);
  const root = join(project.artifacts, 'repros');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'run-'));
  const report = join(directory, 'report.json');
  await writeJson(join(directory, 'plan.json'), plan);
  const trials: Trial[] = [];
  const batches: (ReturnType<typeof summarizeReplays> & Pick<Trial, 'phase' | 'operations' | 'tickGap'>)[] = [];
  const reproducingGaps: number[] = [];
  const scenarios: { tickGap: number; file: string }[] = [];
  const sessions: string[] = [];
  let bridge: string | undefined;
  let reduced: Actions | undefined;
  let scenario: string | undefined;
  const finish = async (outcome: string, error?: string) => {
    const result = { schemaVersion: 1, report, outcome, passed: outcome === 'verified' || outcome === 'reduced',
      evidence: plan.evidence, subject: plan.subject, control: plan.control, slot: plan.slot, layout: plan.layout,
      componentData: plan.componentData, changedComponents: plan.changedComponents, mismatches: plan.mismatches, flow: plan.flow,
      error, sessions, scenario, environment, capacity, original: before.hashes, candidate: after?.hashes, bridge, serverHash,
      repeats, minHits, delayMs, tickGaps, reproducingGaps, scenarios, batches,
      operations: plan.actions.length, retained: reduced?.length, trials: trials.map(({ state, ...trial }) => trial) };
    await writeJson(report, { ...result, trials });
    return result;
  };
  const launchProject = (mods: string[]): ProjectConfig => ({ ...project, runtime: { ...project.runtime,
    options: { ...project.runtime.options, build: false, debug: false, bridgeOnly: !mods.length, mods } } });
  async function branch(variant: Variant, candidate: boolean) {
    const session = `repro-${randomUUID()}`;
    const base = launchProject([]);
    const created = await createSession(base, session, 'docker');
    sessions.push(session);
    const target = { config, session, target: plan.subject };
    let shaped = false;
    try {
      const game = join(created.directory, 'server', 'game');
      await mkdir(game, { recursive: true });
      await copyFile(eulaFile, join(game, 'eula.txt'));
      await startClient(base, session, 'server', { server: { jar, eula: false } });
      const ready = (target: string, condition: string) => waitForGame({ config, session, target }, condition);
      await ready('server', 'ready');
      if (await sha256(join(game, 'server.jar')) !== serverHash) throw new Error('Server JAR changed');
      for (const [name, mods] of [[plan.control, reference], [plan.subject, variant.mods]] as const) {
        await startClient(launchProject(mods), session, name, { connect: 'server' });
      }
      for (const target of [plan.control, plan.subject]) {
        await ready(target, 'worldReady');
        await ready(target, 'noScreen');
        const { 'mchd-bridge.jar': installed, ...mods } = await installedMods(await readTargetConfig({ config, session, target }));
        const expected = target === plan.control ? referenceHashes : variant.hashes;
        if (!installed || (bridge && installed !== bridge) || !isDeepStrictEqual(mods, expected)) throw new Error(`Unexpected JARs for ${target}`);
        bridge = installed;
      }
      if (delayMs) {
        await network(target, { action: 'apply', delayMs });
        shaped = true;
      }
      const run = await replay(config, session, plan, directory);
      const trial = async (phase: string, actions: Actions, tickGap: number): Promise<Verdict> => {
        const operations = actions.map(a => a.id);
        const outcomes: Verdict[] = [];
        const offset = trials.length;
        for (let i = 0; i < repeats; i++) {
          const result = await run(actions, tickGap);
          trials.push({ phase, operations, tickGap, ...result });
          outcomes.push(result.outcome);
        }
        const summary = summarizeReplays(outcomes, candidate ? 1 : minHits, offset);
        batches.push({ phase, operations, tickGap, ...summary });
        return summary.outcome;
      };
      if (candidate) {
        for (const [phase, actions, gaps] of [['candidate-minimal', reduced!, reproducingGaps], ['candidate-full', plan.actions, tickGaps]] as const) {
          for (const gap of gaps) {
            const verdict = await trial(phase, actions, gap);
            if (verdict !== 'pass') return verdict === 'fail' || verdict === 'partial' ? 'still-failing' : verdict;
          }
        }
        return 'verified';
      }
      for (const gap of tickGaps) {
        const baseline = await trial('original-full', plan.actions, gap);
        if (baseline === 'fail') reproducingGaps.push(gap);
        else if (baseline !== 'pass') return 'inconclusive';
      }
      if (!reproducingGaps.length) return 'not-reproduced';
      const subset = (ids: string[]) => plan.actions.filter(a => ids.includes(a.id));
      const minimum = await minimizeConflict(plan.actions.map(a => a.id), async ids => {
        const actions = subset(ids);
        // Retain a deletion only if every timing that triggered the full fault still triggers it.
        for (const gap of reproducingGaps) {
          const verdict = await trial('deletion', actions, gap);
          if (verdict === 'inconclusive' || (!plan.inventory && verdict === 'regressed')) return 'inconclusive';
          if (verdict !== 'fail') return 'pass';
        }
        return 'fail';
      }, 64);
      if (!minimum.minimal) return 'inconclusive';
      reduced = subset(minimum.members);
      for (const gap of reproducingGaps) {
        if (await trial('original-minimal', reduced, gap) !== 'fail') return 'inconclusive';
      }
      for (const gap of reproducingGaps) {
        const file = join(directory, scenario ? `minimal-${gap}t.yaml` : 'minimal.yaml');
        await writeFile(file, stringify(chestScenario(plan, reduced, gap)));
        scenario ??= file;
        scenarios.push({ tickGap: gap, file });
      }
      return 'reduced';
    } finally {
      try { if (shaped) await network(target, { action: 'reset' }); }
      finally { await destroySession(project, session); }
    }
  }
  try {
    const outcome = await withReplayCapacity(async resources => {
      capacity = resources;
      const result = await branch(before, false);
      return result === 'reduced' && after ? branch(after, true) : result;
    });
    return await finish(outcome);
  } catch (error) {
    return finish('inconclusive', error instanceof Error ? error.message : String(error));
  }
}

export function registerRepro(program: Command) {
  const command = program.command('repro').description('Reduce recorded two-client container mismatches and verify a replacement JAR');
  for (const action of ['plan', 'reduce', 'verify']) {
    const sub = command.command(`${action} <file>`).option('--timeline <file>', 'server timeline for a moved watch file')
      .option('--observed', 'Infer persistent slot differences from an untraced watch; no JVM attribution')
      .option('-c, --config <file>', 'subject client project', 'mchd.config.yaml');
    if (action !== 'plan') sub.requiredOption('--jar <file>', 'vanilla dedicated server JAR')
      .requiredOption('--eula-file <file>', 'existing accepted eula.txt')
      .option('--repeats <n>', 'runs per input per tick gap (1–30, default 1)', Number)
      .option('--min-hits <n>', 'complete matches required per failing original batch (default 1)', Number)
      .option('--tick-gaps <ticks>', 'comma-separated player input gaps (0–20 ticks, default 2)',
        value => value.split(',').map(n => /^\d+$/.test(n) ? Number(n) : NaN))
      .option('--delay-ms <ms>', 'Docker subject egress delay in both branches (0–500)', Number)
      .requiredOption('--replace <name>', 'subject-only mod JAR basename');
    if (action === 'verify') sub.requiredOption('--candidate <file>', 'replacement JAR');
    sub.action(async (file, { config, ...args }) => {
      const result = await repro(config, reproSchema.parse({ action, file, ...args }));
      console.log(JSON.stringify(result, null, 2));
      if ('passed' in result && !result.passed) process.exitCode = 1;
    });
  }
}
