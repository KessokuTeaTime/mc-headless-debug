import type { Command } from 'commander';
import { z } from 'zod';
import { readProjectConfig } from './config.js';
import { RpcClient } from './rpc-client.js';
import { listSessions } from './sessions.js';
import { readTargetConfig, type TargetOptions } from './target.js';
import { readTimeline } from './timeline.js';

const comparisons: Record<string, string> = { '<': 'lt', '<=': 'lte', '==': 'eq', '>=': 'gte', '>': 'gt' };
const condition = z.discriminatedUnion('field', [
  z.object({ field: z.enum(['tick', 'frame', 'health']), op: z.enum(['lt', 'lte', 'eq', 'gte', 'gt']), value: z.number() }),
  z.object({ field: z.enum(['screen', 'phase']), op: z.literal('eq'), value: z.string().min(1) }),
  z.object({ field: z.enum(['menuReady', 'worldReady']), op: z.literal('eq'), value: z.boolean() })
]);
const scope = z.enum(['all', 'client', 'server', 'frames']);
export const controlSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['pause', 'resume', 'status']), scope: scope.default('all') }),
  z.object({ action: z.literal('step'), scope: scope.default('all'), count: z.int().min(1).max(10000) }),
  z.object({ action: z.literal('break'), condition }),
  z.object({ action: z.enum(['clear', 'wait']) })
]);
const stateSchema = z.looseObject({
  tick: z.int(), frame: z.int().optional(), ticksPaused: z.boolean(), framesPaused: z.boolean().optional(),
  integrated: z.boolean().optional(), stepping: z.string().optional(), hit: z.record(z.string(), z.unknown()).optional()
});
type State = z.infer<typeof stateSchema>;
type Clock = { name: string; client: RpcClient; scope: 'server' | 'all' | 'frames' | 'ticks'; before: State };

async function resolveClocks(options: TargetOptions, selected: z.infer<typeof scope>, timeout: () => number) {
  let names: (string | undefined)[] = [options.target];
  if (options.session && !options.target) {
    const sessions = await listSessions(await readProjectConfig(options.config));
    const session = sessions.find(item => item.session === options.session);
    if (!session) throw new Error(`Unknown session ${options.session}`);
    names = session.clients.filter(record => record.status === 'ready').map(record => record.target);
  }
  const groups = await Promise.all(names.map(async target => {
    const config = await readTargetConfig({ ...options, target });
    const server = Boolean(config.runtime.options.dedicated);
    const clocks: Clock[] = [];
    if (server && selected !== 'server' && selected !== 'all') return clocks;
    const name = target ?? 'client';
    const client = await RpcClient.fromEndpoint(config.endpoint);
    const before = stateSchema.parse(await client.call('execution.status', {}, timeout()));
    if (server || selected !== 'server') {
      clocks.push({ name, client, before, scope: server || selected === 'client' ? 'ticks' : selected === 'frames' ? 'frames' : 'all' });
    }
    if (before.integrated && (selected === 'server' || selected === 'all')) {
      const integrated = stateSchema.parse(await client.call('execution.status', { scope: 'server' }, timeout()));
      clocks.push({ name: `${name}:server`, client, before: integrated, scope: 'server' });
    }
    return clocks;
  }));
  const clocks = groups.flat();
  if (!clocks.length) throw new Error(`No ready ${selected} clocks selected`);
  return clocks;
}

export async function control(options: TargetOptions, request: unknown, timeoutMs = 30_000) {
  const action = controlSchema.parse(request);
  const deadline = performance.now() + z.int().positive().max(600_000).parse(timeoutMs);
  const remaining = () => {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new Error('Execution deadline exceeded; inspect clocks before continuing');
    return ms;
  };
  if (!('scope' in action)) {
    const config = await readTargetConfig(options);
    if (config.runtime.options.dedicated) throw new Error('Breakpoints require a client target');
    const client = await RpcClient.fromEndpoint(config.endpoint);
    const params = action.action === 'break' ? action.condition : {};
    const result = await client.call(`execution.${action.action}`, params, remaining());
    return { [options.target ?? 'client']: stateSchema.parse(result) };
  }

  const clocks = await resolveClocks(options, action.scope, remaining);
  if (action.action === 'status') return Object.fromEntries(clocks.map(clock => [clock.name, clock.before]));
  const stepping = action.action === 'step';
  if (stepping) {
    for (const clock of clocks) {
      const paused = clock.scope === 'frames' ? clock.before.framesPaused : clock.before.ticksPaused;
      if (!paused || clock.before.stepping) throw new Error(`Pause ${clock.name} before stepping ${clock.scope === 'frames' ? 'frames' : 'ticks'}`);
    }
  }
  // Each group member gets one permit per round. Never issue a subsequent
  // permit until the slowest participant has acknowledged the previous one.
  const rounds = stepping && clocks.length > 1 ? action.count : 1;
  const result: Record<string, State> = Object.create(null);
  for (let round = 0; round < rounds; round++) {
    const replies = await Promise.allSettled(clocks.map(async clock => {
      const params = action.action === 'step'
        ? { scope: clock.scope === 'all' ? 'ticks' : clock.scope, count: rounds === 1 ? action.count : 1 }
        : { scope: clock.scope };
      const state = stateSchema.parse(await clock.client.call(`execution.${action.action}`, params, remaining()));
      result[clock.name] = state;
      return state;
    }));
    const failures = replies.flatMap((reply, i) => reply.status === 'rejected'
      ? [`${clocks[i]!.name}: ${reply.reason instanceof Error ? reply.reason.message : reply.reason}`] : []);
    if (failures.length) throw new Error(`${failures.join('; ')}. Inspect clocks before retrying; completed operations are not rolled back.`);
    if (stepping && Object.values(result).some(state => state.hit)) break;
  }
  return result;
}

function targetCommand(command: Command) {
  return command.option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
    .option('--session <name>', 'all ready instances unless --target is supplied')
    .option('--target <name>', 'one managed instance');
}

export function registerExecution(program: Command) {
  for (const action of ['pause', 'resume', 'status', 'step'] as const) {
    const command = targetCommand(program.command(action === 'status' ? 'clocks' : action))
      .option('--scope <scope>', 'all, client (ticks), server or frames', 'all')
      .option('--timeout-ms <ms>', 'wall-clock deadline', Number, 30_000);
    if (action === 'step') {
      command.option('--ticks <count>', 'simulation ticks', Number).option('--frames <count>', 'render frames', Number);
    }
    command.action(async options => {
      let selected = options.scope;
      if (action === 'step') {
        if ((options.ticks === undefined) === (options.frames === undefined)) throw new Error('Choose exactly one of --ticks or --frames');
        if (options.frames !== undefined) {
          if (!['all', 'frames'].includes(selected)) throw new Error('Cannot step frames on a tick clock');
          selected = 'frames';
        } else if (selected === 'frames') throw new Error('Use --frames for the render clock');
      }
      const state = await control(options, { action, scope: selected, count: options.ticks ?? options.frames }, options.timeoutMs);
      console.log(JSON.stringify(state, null, 2));
    });
  }
  const breakpoint = program.command('break').description('Manage a one-shot client breakpoint');
  targetCommand(breakpoint.command('when <expression>')).action(async (expression: string, options) => {
    const parts = /^([a-zA-Z]+)\s*(<=|>=|==|<|>)\s*(.+)$/.exec(expression.trim());
    if (!parts) throw new Error('Expected a comparison, for example health < 10');
    const [, field, operator, literal] = parts;
    const op = comparisons[operator!];
    const value = ['phase', 'screen'].includes(field!) && !literal!.startsWith('"') ? literal!.trim() : JSON.parse(literal!);
    console.log(JSON.stringify(await control(options, { action: 'break', condition: { field, op, value } }), null, 2));
  });
  for (const action of ['wait', 'clear']) {
    targetCommand(breakpoint.command(action)).option('--timeout-ms <ms>', 'wall-clock deadline', Number, 30_000)
      .action(async options => console.log(JSON.stringify(await control(options, { action }, options.timeoutMs), null, 2)));
  }
  targetCommand(program.command('timeline')).option('--limit <count>', 'recent events', Number, 50)
    .action(async options => console.log(JSON.stringify(await readTimeline(options, options.limit), null, 2)));
}
