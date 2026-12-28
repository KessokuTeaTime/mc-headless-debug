import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Command } from 'commander';
import { z } from 'zod';
import { RpcClient } from './rpc-client.js';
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

export async function observe(options: TargetOptions & { screenshot?: boolean | undefined }) {
  const { endpoint, artifacts, runtime } = await readTargetConfig(options);
  const client = await RpcClient.fromEndpoint(endpoint);
  const id = randomUUID();
  const name = `observation-${id}.png`;
  const { gui, input, lifecycle, screenshot, crosshair } = frameSchema.parse(
    await client.call('gui.observe', options.screenshot ? { name } : {})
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
  z.object({ type: z.literal('scale'), scale: z.int().nonnegative() }),
  z.object({ type: z.literal('chat'), message: z.string().min(1).max(256).regex(/^[^\r\n]+$/) }),
  z.object({ type: z.literal('useBlock'), x: z.int(), y: z.int(), z: z.int() })
]);

export async function act(options: TargetOptions, request: unknown) {
  const action = actionSchema.parse(request);
  const { endpoint } = await readTargetConfig(options);
  const client = await RpcClient.fromEndpoint(endpoint);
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

export async function compareContainers(options: TargetOptions, targets: string[]) {
  if (!options.session || new Set(targets).size !== targets.length || targets.length < 2) {
    throw new Error('Compare at least two distinct clients in one session');
  }
  const contents = await Promise.all(targets.map(async target => {
    const { gui } = await observe({ ...options, target });
    const shared = gui.slots?.filter(slot => slot.playerInventory === false);
    if (!shared?.length) throw new Error(`No shared container slots visible for ${target}`);
    return shared.map(slot => ({ index: slot.index, item: slot.item, count: slot.count }));
  }));
  const differences = [];
  const length = Math.max(...contents.map(slots => slots.length));
  for (let i = 0; i < length; i++) {
    const first = contents[0]![i];
    if (contents.some(slots => slots[i]?.index !== first?.index || slots[i]?.item !== first?.item || slots[i]?.count !== first?.count)) {
      differences.push(Object.fromEntries(targets.map((target, n) => [target, contents[n]![i] ?? null])));
    }
  }
  return { targets, equal: differences.length === 0, differences };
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
  addTargetOptions(program.command('observe').option('--screenshot', 'capture the observed frame'))
    .action(async (options) => print(await observe(options)));
  addTargetOptions(program.command('view').description('Read the last observation offline'))
    .action(async (options) => {
      const config = await readTargetConfig(options);
      print(JSON.parse(await readFile(join(config.artifacts, LATEST_OBSERVATION), 'utf8')));
    });
  program.command('compare <targets...>').description('Compare shared slot indices, item IDs and counts, excluding personal inventory')
    .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
    .requiredOption('--session <name>')
    .action(async (targets, options) => print(await compareContainers(options, targets)));
  const actions = program.command('act');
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
