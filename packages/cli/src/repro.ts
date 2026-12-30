import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { stringify } from 'yaml';
import { z } from 'zod';
import { variants } from './cause.js';
import { installedMods, sha256 } from './comparison.js';
import { readProjectConfig } from './config.js';
import { minimizeConflict } from './conflict.js';
import { readServerSlots } from './container-authority.js';
import { replayLayout } from './container-layout.js';
import { observe, waitForGame } from './interaction.js';
import { chestScenario, extractRepro, replacement, restoreStack, type Actions, type Plan } from './repro-plan.js';
import { componentData } from './component-data.js';
import { RpcClient } from './rpc-client.js';
import { runScenario } from './scenario-runner.js';
import { createSession, destroySession, startClient, writeJson } from './sessions.js';
import { readTargetConfig } from './target.js';

const path = z.string().min(1);
const inputs = { file: path, timeline: path.optional(), observed: z.boolean().optional() };
const launch = { ...inputs, jar: path, eulaFile: path, replace: path, repeats: z.int().min(1).max(30).optional() };
export const reproSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('plan'), ...inputs }),
  z.strictObject({ action: z.literal('reduce'), ...launch }),
  z.strictObject({ action: z.literal('verify'), ...launch, candidate: path }),
]);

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

type Trial = { phase: string; operations: string[]; outcome: ReturnType<typeof classifyReplay>; state: State };

type Verdict = Trial['outcome'];

export function summarizeReplays(outcomes: Verdict[]) {
  const counts: Partial<Record<Verdict, number>> = {};
  for (const value of outcomes) counts[value] = (counts[value] ?? 0) + 1;
  // Never accept a deletion based on a mixture of valid and invalid end states.
  const outcome: Verdict = counts.inconclusive || !outcomes.length ? 'inconclusive'
    : counts.regressed ? 'regressed'
    : counts['different-state'] ? (counts['different-state'] === outcomes.length ? 'different-state' : 'inconclusive')
    : counts.fail ? 'fail' : counts.partial ? 'partial' : 'pass';
  const valid = (counts.pass ?? 0) + (counts.partial ?? 0) + (counts.fail ?? 0);
  return { outcome, counts, attempts: outcomes.length, reproductionRate: valid ? (counts.fail ?? 0) / valid : null } as const;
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
    if (!lines.some(line => line.includes('Replaced a slot'))) throw new Error(`Server rejected slot ${stack.index}: ${lines.join('; ')}`);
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
  return async (actions: Actions) => {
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
    for (const { id, ...action } of actions) {
      if ('params' in action) {
        const player = await client(action.target);
        await player.call('gui.slot', action.params);
        await player.call('wait.ticks', { ticks: 2 });
      } else {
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
  const project = await readProjectConfig(config);
  if (!['docker', 'macos'].includes(project.runtime.backend)) throw new Error('Chest replay requires Docker');
  const { before, after } = await variants(project, request.action === 'verify' ? request : undefined);
  if (!Object.hasOwn(before.hashes, request.replace)) throw new Error('Select an installed subject mod by filename');
  const reference = before.mods.filter(file => basename(file) !== request.replace);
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
  const repeats = request.repeats ?? 1;
  const batches: (ReturnType<typeof summarizeReplays> & Pick<Trial, 'phase' | 'operations'>)[] = [];
  const sessions: string[] = [];
  let bridge: string | undefined;
  let reduced: Actions | undefined;
  let scenario: string | undefined;
  const finish = async (outcome: string, error?: string) => {
    const result = { schemaVersion: 1, report, outcome, passed: outcome === 'verified' || outcome === 'reduced',
      evidence: plan.evidence, subject: plan.subject, control: plan.control, slot: plan.slot, layout: plan.layout,
      componentData: plan.componentData, changedComponents: plan.changedComponents, mismatches: plan.mismatches, flow: plan.flow,
      error, sessions, scenario, original: before.hashes, candidate: after?.hashes, bridge, serverHash,
      repeats, batches,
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
      const run = await replay(config, session, plan, directory);
      const trial = async (phase: string, actions: Actions): Promise<Verdict> => {
        const operations = actions.map(a => a.id);
        const outcomes: Verdict[] = [];
        for (let i = 0; i < repeats; i++) {
          const result = await run(actions);
          trials.push({ phase, operations, ...result });
          outcomes.push(result.outcome);
        }
        const summary = summarizeReplays(outcomes);
        batches.push({ phase, operations, ...summary });
        return summary.outcome;
      };
      if (candidate) {
        for (const [phase, actions] of [['candidate-minimal', reduced!], ['candidate-full', plan.actions]] as const) {
          const verdict = await trial(phase, actions);
          if (verdict !== 'pass') return verdict === 'fail' || verdict === 'partial' ? 'still-failing' : verdict;
        }
        return 'verified';
      }
      const baseline = await trial('original-full', plan.actions);
      if (baseline !== 'fail') return baseline === 'pass' ? 'not-reproduced' : 'inconclusive';
      const subset = (ids: string[]) => plan.actions.filter(a => ids.includes(a.id));
      const minimum = await minimizeConflict(plan.actions.map(a => a.id), async ids => {
        const verdict = await trial('deletion', subset(ids));
        // A partial signature proves this deletion no longer reproduces the whole fault.
        if (verdict === 'partial' || verdict === 'different-state' || (plan.inventory && verdict === 'regressed')) return 'pass';
        return verdict === 'regressed' ? 'inconclusive' : verdict;
      }, 64);
      if (!minimum.minimal) return 'inconclusive';
      reduced = subset(minimum.members);
      if (await trial('original-minimal', reduced) !== 'fail') return 'inconclusive';
      scenario = join(directory, 'minimal.yaml');
      await writeFile(scenario, stringify(chestScenario(plan, reduced)));
      return 'reduced';
    } finally { await destroySession(project, session); }
  }
  try {
    const result = await branch(before, false);
    return await finish(result === 'reduced' && after ? await branch(after, true) : result);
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
      .option('--repeats <n>', 'runs per input, including each deletion (1–30, default 1)', Number)
      .requiredOption('--replace <name>', 'subject-only mod JAR basename');
    if (action === 'verify') sub.requiredOption('--candidate <file>', 'replacement JAR');
    sub.action(async (file, { config, ...args }) => {
      const result = await repro(config, reproSchema.parse({ action, file, ...args }));
      console.log(JSON.stringify(result, null, 2));
      if ('passed' in result && !result.passed) process.exitCode = 1;
    });
  }
}
