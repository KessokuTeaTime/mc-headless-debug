import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Command } from 'commander';
import { z } from 'zod';
import { RpcClient } from './rpc-client.js';
import { authority } from './container-authority.js';
import { slotFlow } from './slot-flow.js';
import { gesture, gestureHistory, operations } from './gestures.js';
import { containerType, position, type LayoutOptions } from './container-layout.js';
import { readTimeline } from './timeline.js';
import { drainWindow, PendingWrites, writerSources } from './write-window.js';
import { getClientStatus } from './sessions.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const element = z.looseObject({
  ref: z.string().optional(), message: z.string().optional(), active: z.boolean().optional(),
  visible: z.boolean().optional(), index: z.int().optional()
});
const guiSchema = z.looseObject({ widgets: z.array(element), slots: z.array(element).optional() });
const frameSchema = z.object({
  gui: guiSchema,
  input: z.looseObject({
    x: z.number(), y: z.number(), windowWidth: z.number().positive(), windowHeight: z.number().positive()
  }),
  lifecycle: z.looseObject({ tick: z.number(), frame: z.number() }),
  crosshair: z.looseObject({type:z.string()}).optional(),
  screenshot: z.object({ path: z.string() }).optional()
});
const LATEST_OBSERVATION = 'latest-observation.json';

export async function observe(options: TargetOptions & { screenshot?: boolean | undefined; components?: boolean | undefined; componentData?: boolean | undefined; inventory?: boolean | undefined; traceSlot?: number | undefined }) {
  const { endpoint, artifacts, runtime } = await readTargetConfig(options);
  const client = await RpcClient.fromEndpoint(endpoint);
  const id = randomUUID();
  const name = `observation-${id}.png`;
  const { gui, input, lifecycle, screenshot, crosshair } = frameSchema.parse(
    await client.call('gui.observe', {
      ...(options.screenshot ? { name } : {}),
      ...(options.components ? { components: true } : {}),
      ...(options.componentData ? { componentData: true } : {}),
      ...(options.inventory ? { inventory: true } : {}),
      ...(options.traceSlot !== undefined ? { traceSlot: options.traceSlot } : {})
    })
  );
  const observation: {
    observedAt: string; gui: typeof gui; input: typeof input; lifecycle: typeof lifecycle;
    crosshair?: typeof crosshair;
    screenshot?: string; framebuffer?: { width: number; height: number; cursorX: number; cursorY: number };
  } = { observedAt: new Date().toISOString(), gui, input, lifecycle, crosshair };
  await mkdir(artifacts, { recursive: true });
  if (options.screenshot) {
    if (!screenshot) throw new Error('Bridge did not capture a screenshot');
    const source = runtime.backend === 'wsl' && options.session
      ? join(dirname(endpoint.tokenFile), 'game', 'screenshots', name) : screenshot.path;
    observation.screenshot = join(artifacts, name);
    await copyFile(source, observation.screenshot);
    const file = await open(observation.screenshot, 'r');
    try {
      const header = Buffer.alloc(24);
      const { bytesRead } = await file.read(header);
      if (bytesRead !== 24 || header.toString('hex', 0, 8) !== '89504e470d0a1a0a') {
        throw new Error('Bridge did not produce a PNG screenshot');
      }
      const width = header.readUInt32BE(16);
      const height = header.readUInt32BE(20);
      observation.framebuffer = {
        width, height, cursorX: input.x * width / input.windowWidth, cursorY: input.y * height / input.windowHeight
      };
    } finally {
      await file.close();
    }
  }
  const temporary = join(artifacts, `${id}.tmp`);
  await writeFile(temporary, `${JSON.stringify(observation, null, 2)}\n`);
  await rename(temporary, join(artifacts, LATEST_OBSERVATION));
  return observation;
}

export async function waitForGame(options: TargetOptions, condition: string, timeoutMs = 900_000) {
  const config = await readTargetConfig(options);
  if (options.session && options.target) {
    const deadline = Date.now() + z.int().positive().parse(timeoutMs);
    for (;;) {
      const record = await getClientStatus(config, options.session, options.target);
      if (record.port !== config.endpoint.port) throw new Error('Instance restarted while waiting');
      if (record.status === 'ready') {
        if (condition === 'ready') return record;
        if (record.role === 'server') throw new Error('Use wait ready for a dedicated server');
        break;
      }
      if (!['preparing', 'launching'].includes(record.status) || Date.now() >= deadline) {
        const reason = record.error?.message ? `: ${record.error.message}` : '';
        throw new Error(`Instance not ready (${record.status})${reason}; see ${record.log}`);
      }
      await delay(300);
    }
  }
  const client = await RpcClient.fromEndpoint(config.endpoint);
  return client.call('wait.until', { condition }, 130_000);
}

const pointer = z.object({
  type: z.enum(['click', 'hover']), text: z.string().optional(), ref: z.string().min(1).optional(),
  slot: z.int().nonnegative().optional(), x: z.number().optional(), y: z.number().optional(),
  button: z.int().min(0).max(2).optional()
}).refine(value => (value.x === undefined) === (value.y === undefined) &&
  [value.text, value.ref, value.slot, value.x].filter(field => field !== undefined).length === 1,
  'Choose one of text, ref, slot or x and y');

export const actionSchema = z.union([
  pointer,
  gesture.safeExtend({ type: z.literal('slot') }),
  z.object({ type: z.literal('scale'), scale: z.int().nonnegative() }),
  z.object({ type: z.literal('chat'), message: z.string().min(1).max(256).regex(/^[^\r\n]+$/) }),
  z.object({ type: z.literal('useBlock'), x: z.int(), y: z.int(), z: z.int() })
]);

export async function act(options: TargetOptions, request: unknown) {
  const action = actionSchema.parse(request);
  const { endpoint } = await readTargetConfig(options);
  const client = await RpcClient.fromEndpoint(endpoint);
  if (action.type === 'slot') {
    const { type, ...params } = action;
    return client.call('gui.slot', params);
  }
  if (action.type === 'scale') return client.call('gui.scale', { scale: action.scale });
  if (action.type === 'chat') return client.call('chat.send', { message: action.message });
  if (action.type === 'useBlock') return client.call('player.useBlock', { x: action.x, y: action.y, z: action.z });
  let ref = action.ref;
  if (action.text !== undefined || action.slot !== undefined) {
    const gui = guiSchema.parse(await client.call('gui.inspect'));
    const matches = (action.slot === undefined ? gui.widgets : gui.slots ?? []).filter(widget =>
      (action.slot === undefined ? widget.message === action.text : widget.index === action.slot) &&
      widget.visible !== false && widget.active !== false);
    if (matches.length !== 1 || !matches[0]?.ref) {
      throw new Error(`Expected one actionable element, found ${matches.length}; observe the screen again`);
    }
    ref = matches[0].ref;
  }
  const location = ref ? { ref } : { x: action.x, y: action.y };
  if (action.type === 'hover') return client.call('gui.hover', location);
  const result = await client.call('gui.click', { ...location, button: action.button ?? 0 });
  if (!z.object({ handled: z.boolean() }).parse(result).handled) throw new Error('The screen did not handle the click');
  return result;
}

export const containerOptions = z.object({
  serverBlock: position.optional(), secondBlock: position.optional(), containerType: containerType.optional(),
  components: z.boolean().optional(),
  timeoutMs: z.int().min(0).max(60_000).optional()
});
const sharedSlot = z.object({ index: z.int().nonnegative(), item: z.string(), count: z.int().nonnegative() });
const componentSlot = sharedSlot.extend({ components: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)) });
const rawSlot = componentSlot.extend({ componentData: z.string() });
type SharedSlot = z.infer<typeof sharedSlot> & Partial<Pick<z.infer<typeof rawSlot>, 'components' | 'componentData'>>;

async function containerSample(options: TargetOptions, targets: string[], mapping: LayoutOptions & { components?: boolean | undefined }, history?: z.output<typeof watchOptions>) {
  if (!mapping.serverBlock && (mapping.secondBlock || mapping.containerType)) throw new Error('Specify --server-block for container mapping');
  const components = !!mapping.components;
  const contents = await Promise.all(targets.map(async target => {
    const traceSlot = history?.traceTarget === target ? history.traceSlot : undefined;
    const { gui, lifecycle } = await observe({ ...options, target, components, inventory: history?.inventory, componentData: history?.componentData, traceSlot });
    const schema = history?.componentData ? rawSlot : components ? componentSlot : sharedSlot;
    const personal: SharedSlot[] = [];
    const slots = new Map<number, SharedSlot>();
    for (const raw of gui.slots ?? []) {
      if (raw.playerInventory !== false) {
        if (history?.inventory && raw.playerInventory === true) personal.push(schema.parse(raw));
        continue;
      }
      if (components && raw.components === undefined) {
        throw new Error(`Missing component evidence for ${target}; restart with a compatible bridge`);
      }
      const slot = schema.parse(raw);
      if (slots.has(slot.index)) throw new Error(`Duplicate slot ${slot.index} for ${target}`);
      slots.set(slot.index, slot);
    }
    if (!slots.size) throw new Error(`No shared container slots visible for ${target}`);
    if (traceSlot !== undefined && (!slots.has(traceSlot) || !z.uuid().safeParse(gui.slotToken).success)) {
      throw new Error(`Missing shared slot ${traceSlot} identity on ${target}; check slot and bridge version`);
    }
    if (history?.inventory) {
      const cursor = schema.extend({ index: z.literal(-1) }).parse(gui.cursor);
      personal.push(cursor);
    }
    return { slots, personal, tick: lifecycle.tick, frame: lifecycle.frame, token: gui.slotToken as string | undefined };
  }));
  const clocks = Object.fromEntries(targets.map((target, i) => {
    const { tick, frame } = contents[i]!;
    return [target, { tick, frame }];
  }));
  const indices = new Set(contents.flatMap(row => [...row.slots.keys()]));
  const differences = [];
  const changedComponents: Record<number, string[]> = {};
  for (const index of indices) {
    const slots = contents.map(row => row.slots.get(index));
    const first = slots[0];
    if (components) {
      const keys = new Set(slots.flatMap(slot => Object.keys(slot?.components ?? {})));
      const changed = [...keys].filter(key => slots.some(s => s?.components?.[key] !== first?.components?.[key]));
      if (changed.length) changedComponents[index] = changed.sort();
    }
    if (changedComponents[index] || slots.some(s => s?.item !== first?.item || s?.count !== first?.count)) {
      differences.push(Object.fromEntries(targets.map((target, n) => [target, slots[n] ?? null])));
    }
  }
  const server = mapping.serverBlock ? await authority(options, mapping, targets, contents, components, history?.componentData) : undefined;
  return { equal: !differences.length && !server?.differences.length, clocks, differences,
    ...(differences.length ? { relativeTo: targets[0], flow: Object.fromEntries(targets.slice(1).map((name, i) =>
      [name, slotFlow(contents[0]!.slots.values(), contents[i + 1]!.slots.values())])) } : {}),
    ...(history ? { slots: Object.fromEntries(targets.map((target, i) => [target, [...contents[i]!.slots.values()]])) } : {}),
    ...(history?.inventory ? { personal: Object.fromEntries(targets.map((target, i) => [target, contents[i]!.personal])) } : {}),
    ...(history?.traceTarget ? { token: contents[targets.indexOf(history.traceTarget)]?.token } : {}),
    ...(server ? { server } : {}), ...(components ? { changedComponents } : {}) };
}

export async function compareContainers(options: TargetOptions & z.input<typeof containerOptions>, targets: string[]) {
  if (!options.session || new Set(targets).size !== targets.length || targets.length < 2) {
    throw new Error('Compare at least two distinct clients in one session');
  }
  const settings = containerOptions.parse(options);
  const timeoutMs = settings.timeoutMs ?? 0;
  const start = performance.now();
  let firstMismatch;
  for (let samples = 1; ; samples++) {
    const sample = await containerSample(options, targets, settings);
    const elapsedMs = Math.floor(performance.now() - start);
    if (sample.equal || elapsedMs >= timeoutMs) {
      return { targets, ...sample, samples, elapsedMs, ...(firstMismatch ? { firstMismatch } : {}) };
    }
    firstMismatch ??= { ...sample, elapsedMs };
    await delay(Math.min(150, timeoutMs - elapsedMs));
  }
}

export const watchOptions = containerOptions.omit({ timeoutMs: true }).extend({
  inventory: z.boolean().optional(),
  componentData: z.boolean().optional(),
  traceTarget: z.string().min(1).optional(),
  traceSlot: z.int().nonnegative().optional(),
  source: z.string().min(1).optional(),
  durationMs: z.int().min(1).max(300000).default(30000),
  intervalMs: z.int().min(100).max(10000).default(250),
  stopOn: z.enum(['mismatch', 'recovery', 'duration']).default('duration')
});

export async function watchContainer(options: TargetOptions & z.input<typeof watchOptions>, targets: string[]) {
  if (!options.session || targets.length < 2 || new Set(targets).size !== targets.length) throw new Error('Watch requires distinct clients in one session');
  const settings = watchOptions.parse(options);
  if (settings.componentData || settings.inventory) settings.components = true;
  if (settings.inventory && settings.traceTarget) throw new Error('Record inventory gestures separately from JDI tracing');
  const trace = settings.traceTarget;
  if (trace && !targets.includes(trace)) throw new Error('Trace target must be a watched client');
  if (!trace && (settings.traceSlot !== undefined || settings.source)) throw new Error('Slot or source tracing requires --trace-target');
  const sources = settings.source ? await writerSources(settings.source) : undefined;
  const { artifacts } = await readTargetConfig({ ...options, target: targets[0]! });
  await mkdir(artifacts, { recursive: true });
  const evidence = join(artifacts, `container-${randomUUID()}.ndjson`);
  const file = await open(evidence, 'wx');
  const write = (event: unknown) => file.writeFile(JSON.stringify(event) + '\n');
  const start = performance.now();
  let samples = 0, firstMismatch, recovery;
  let reason = 'duration';
  try {
    await write({ event: 'start', session: options.session, targets, settings, recordedAt: new Date().toISOString() });
    let overflow = false;
    let writes = 0;
    let previous: string | null | undefined;
    let excluded = 0;
    const pending = settings.traceSlot === undefined ? undefined : new PendingWrites();
    const capture = async (sample: number, tick?: number, token?: string) => {
      if (!trace) return;
      const context = { token, previous, sources };
      const window = await drainWindow({ config: options.config, session: options.session, target: trace }, sample, tick, context);
      const resolved = sample && pending ? pending.match(sample, window, tick, context) : [];
      if (resolved.length) {
        window.writers.unshift(...resolved);
        excluded -= resolved.length;
      }
      previous = window.slotObject;
      await write({ event: 'jvm', ...window });
      overflow ||= window.overflow;
      if (sample) {
        writes += window.writers.length;
        excluded += window.excluded;
      }
      return { target: trace, overflow: window.overflow, writers: window.writers, slotObject: window.slotObject, excluded: window.excluded };
    };
    // Preserve pre-existing events separately rather than blaming them on sample one.
    await capture(0);
    let prior: Record<string, SharedSlot[]> | undefined;
    let baseline = '';
    do {
      const { token, ...sample } = await containerSample(options, targets, settings, settings);
      const stamp = { sample: ++samples, elapsedMs: Math.round(performance.now() - start), recordedAt: new Date().toISOString() };
      if (!baseline) baseline = stamp.recordedAt;
      const changes: Record<string, unknown> = Object.create(null);
      const current: Record<string, SharedSlot[]> = Object.create(null);
      for (const target of targets) {
        const shared = sample.slots![target]!;
        current[target] = sample.personal ? shared.concat(sample.personal[target]!) : shared;
        if (prior) {
          const flow = slotFlow(prior[target]!, current[target]);
          if (flow.changes.length) changes[target] = flow;
        }
      }
      prior = current;
      await write({ event: 'sample', ...stamp, ...sample, ...(Object.keys(changes).length ? { sincePrevious: changes } : {}) });
      const jvm = trace ? await capture(samples, sample.clocks[trace]?.tick, token) : undefined;
      if (!sample.equal && !firstMismatch) {
        const screenshots = await Promise.all(targets.map(async target => {
          try {
            const frame = await observe({ ...options, target, screenshot: true });
            return { target, path: frame.screenshot, observedAt: frame.observedAt, clock: frame.lifecycle };
          } catch (error) { return { target, error: String(error) }; }
        }));
        const timeline = (await readTimeline({ config: options.config, session: options.session }, 100))
          .filter(row => targets.includes(row.target ?? '') || row.target === 'server')
          .map(({ id, target, recordedAt, method, status }) => ({ id, target, recordedAt, method, status }));
        const { slots, personal, ...difference } = sample;
        firstMismatch = { ...stamp, ...difference, screenshots, timeline, jvm };
        await write({ event: 'mismatch', ...firstMismatch });
        if (settings.stopOn === 'mismatch') { reason = 'mismatch'; break; }
      } else if (sample.equal && firstMismatch && !recovery) {
        recovery = { ...stamp, jvm };
        await write({ event: 'recovery', ...recovery });
        if (settings.stopOn === 'recovery') { reason = 'recovery'; break; }
      }
      if (performance.now() - start + settings.intervalMs >= settings.durationMs) break;
      await delay(settings.intervalMs);
    } while (performance.now() - start < settings.durationMs);
    const summary = { samples, reason, ...(trace ? { trace: { target: trace, overflow, writes, excluded, evicted: pending?.evicted } } : {}) };
    const inputs = settings.inventory ? gestureHistory(await Promise.all(targets.map(target =>
      readTimeline({ ...options, target }, 1000))), baseline) : undefined;
    await write({ event: 'end', ...summary, ...inputs });
    return { evidence, ...summary, firstMismatch, recovery };
  } catch (error) {
    await write({ event: 'error', message: String(error) });
    throw new Error(`Watch failed; see ${evidence}: ${String(error)}`, { cause: error });
  } finally { await file.close(); }
}

export function registerInteraction(program: Command): void {
  addTargetOptions(program.command('wait').argument('<condition>', 'ready, gameReady, menuReady, worldReady, noScreen, noOverlay, ticks or frames')
    .argument('[count]', 'number of running ticks or frames'))
    .option('--timeout-ms <ms>', 'managed startup or count timeout', Number, 900_000)
    .action(async (condition: string, count: string|undefined, options: TargetOptions & { timeoutMs: number }) => {
      if (condition === 'ticks' || condition === 'frames') {
        const n = z.coerce.number().int().min(1).max(10000).parse(count);
        const client = await RpcClient.fromEndpoint((await readTargetConfig(options)).endpoint);
        const status = z.object({ticksPaused:z.boolean(),framesPaused:z.boolean()}).parse(await client.call('execution.status'));
        if (condition==='ticks'?status.ticksPaused:status.framesPaused) throw new Error(`Use step --${condition} ${n} while paused`);
        print(await client.call(`wait.${condition}`,{[condition]:n},Math.min(options.timeoutMs,600000)));
        return;
      }
      if(count!==undefined)throw new Error('Only wait ticks or wait frames accepts a count');
      print(await waitForGame(options, condition, options.timeoutMs));
    });
  addTargetOptions(program.command('observe').option('--screenshot', 'capture the observed frame')
    .option('--inventory', 'include the carried stack in an open menu'))
    .action(async (options) => print(await observe(options)));
  addTargetOptions(program.command('view').description('Read the last observation offline'))
    .action(async (options) => {
      const config = await readTargetConfig(options);
      print(JSON.parse(await readFile(join(config.artifacts, LATEST_OBSERVATION), 'utf8')));
    });
  const coordinates = (value: string) => value.split(',').map(part => /^-?\d+$/.test(part) ? Number(part) : NaN);
  const containerCommand = (command: Command) => command
    .option('--components', 'compare persistent item component patches')
    .option('--server-block <x,y,z>', 'server container or first 27 slots of a double chest', coordinates)
    .option('--second-block <x,y,z>', 'second half of a double chest (GUI slots 27–53)', coordinates)
    .option('--container-type <type>', containerType.options.join(', '))
    .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
    .requiredOption('--session <name>');
  containerCommand(program.command('watch').command('container <targets...>'))
    .option('--inventory', 'include personal slots, cursor and menu gestures in private evidence')
    .option('--component-data', 'save persistent shared-slot SNBT for replay (includes private text; implies --components)')
    .option('--trace-target <client>', 'consume existing JDI trace events from one watched client')
    .option('--trace-slot <index>', 'filter writer summaries by sampled ItemStack identity', Number)
    .option('--source <project>', 'link Java/Kotlin and Mixin stack frames to a local mod project')
    .option('--duration-ms <ms>', 'sampling window (default 30000)', Number)
    .option('--interval-ms <ms>', 'delay between samples (default 250)', Number)
    .option('--stop-on <event>', 'duration, mismatch or recovery')
    .action(async (targets, options) => print(await watchContainer(options, targets)));
  containerCommand(program.command('compare <targets...>').description('Compare shared slots excluding personal inventory'))
    .option('--timeout-ms <ms>', 'retry mismatches for up to 60000 ms', Number)
    .action(async (targets, options) => print(await compareContainers(options, targets)));
  const actions = program.command('act');
  addTargetOptions(actions.command('slot <operation> <slots>').description(`${operations.join(', ')}; comma-separated menu indices`))
    .option('--hotbar <index>', 'swap with hotbar index 0–8', Number)
    .action(async (operation: string, slots: string, options) => print(await act(options, { type: 'slot', operation,
      slots: slots.split(',').map(s => /^\d+$/.test(s) ? Number(s) : NaN),
      ...(options.hotbar === undefined ? {} : { hotbar: options.hotbar }) })));
  for (const type of ['click', 'hover']) {
    const command = addTargetOptions(actions.command(type))
      .option('--text <label>', 'exact widget label')
      .option('--ref <reference>', 'reference from observe')
      .option('--slot <index>', 'container slot index', Number)
      .option('--x <x>', 'GUI x coordinate', Number)
      .option('--y <y>', 'GUI y coordinate', Number);
    if (type === 'click') command.option('--button <button>', '0 left, 1 right, 2 middle', Number);
    command.action(async options => print(await act(options, { type, ...options })));
  }
  addTargetOptions(actions.command('scale <scale>'))
    .action(async (scale, options) => print(await act(options, { type: 'scale', scale: Number(scale) })));
  addTargetOptions(actions.command('chat <message>'))
    .action(async (message, options) => print(await act(options, { type: 'chat', message })));
  addTargetOptions(actions.command('use-block <x> <y> <z>'))
    .action(async (x, y, z, options) => print(await act(options, { type: 'useBlock', x: Number(x), y: Number(y), z: Number(z) })));
}

function addTargetOptions(command: Command): Command {
  return command.option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
    .option('--session <id>', 'session ID').option('--target <id>', 'target ID');
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}
