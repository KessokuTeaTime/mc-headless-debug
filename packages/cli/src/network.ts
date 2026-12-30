import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { slotReplaced } from './container-authority.js';
import { observe, waitForGame } from './interaction.js';
import { RpcClient } from './rpc-client.js';
import { setTimeout as delay } from 'node:timers/promises';
import {assertLease} from './service-lease.js';
import { getClientStatus, startClient, stopClient } from './sessions.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const exec = promisify(execFile);
const NETEM_IMAGE = 'nicolaka/netshoot:v0.13';

export const networkSchema = z.strictObject({
  action: z.enum(['apply', 'reset', 'disconnect', 'reconnect']),
  delayMs: z.number().nonnegative().max(60000).optional(),
  jitterMs: z.number().nonnegative().max(60000).optional(),
  lossPercent: z.number().finite().min(0).max(100).optional()
}).superRefine((value, context) => {
  const shaping = value.delayMs !== undefined || value.jitterMs !== undefined || value.lossPercent !== undefined;
  if (value.action !== 'apply' && shaping) {
    context.addIssue({ code: 'custom', message: 'Network shaping values are only valid with apply' });
  }
  if (value.action === 'apply' && !shaping) {
    context.addIssue({ code: 'custom', message: 'Apply requires delayMs, jitterMs or lossPercent' });
  }
  if (value.jitterMs !== undefined && value.delayMs === undefined) {
    context.addIssue({ code: 'custom', path: ['jitterMs'], message: 'jitterMs requires delayMs' });
  }
});

function selected(options: TargetOptions): { session: string; target: string } {
  if (!options.session || !options.target) {
    throw new Error('Network control requires a managed session and target');
  }
  return { session: options.session, target: options.target };
}

function containerName(configPath: string): string {
  const runtimeDirectory = join(dirname(configPath), 'runtime');
  return `mchd-${createHash('sha256').update(runtimeDirectory).digest('hex').slice(0, 12)}`;
}

function netemArguments(spec: z.infer<typeof networkSchema>): string[] {
  const args = ['qdisc', 'replace', 'dev', 'eth0', 'root', 'netem'];
  if (spec.delayMs !== undefined) {
    args.push('delay', `${spec.delayMs}ms`);
    if (spec.jitterMs !== undefined) args.push(`${spec.jitterMs}ms`);
  }
  if (spec.lossPercent !== undefined) args.push('loss', `${spec.lossPercent}%`);
  return args;
}

async function runTc(container: string, image: string, args: string[], idempotentReset: boolean): Promise<void> {
  try {
    await exec('docker', [
      'run', '--rm', '--network', `container:${container}`,
      '--cap-add', 'NET_ADMIN', '--security-opt', 'no-new-privileges',
      '--entrypoint', 'tc', image, ...args
    ]);
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error
      ? String(error.stderr ?? '') : '';
    if (idempotentReset && /(?:Cannot delete qdisc with handle of zero|RTNETLINK answers: No such file or directory)/i.test(stderr)) return;
    throw error;
  }
}

export async function network(options: TargetOptions, input: z.input<typeof networkSchema>) {
  const spec = networkSchema.parse(input);
  const { session, target } = selected(options);
  const project = await readTargetConfig({ config: options.config });
  const record = await getClientStatus(project, session, target);
  if ((record.role ?? 'client') !== 'client' || !record.connect) {
    throw new Error('Network control requires a connected managed test client');
  }

  if (spec.action === 'disconnect') return stopClient(project, session, target);
  if (spec.action === 'reconnect') {
    if (['preparing', 'launching', 'ready', 'stopping'].includes(record.status)) {
      throw new Error(`Client must be stopped before reconnecting (${record.status})`);
    }
    await startClient(project, session, target);
    return waitForGame(options, 'worldReady');
  }

  const instance = await readTargetConfig(options);
  await assertLease(dirname(record.config));
  if (!['docker', 'macos'].includes(instance.runtime.backend)) {
    throw new Error('Network shaping requires a Docker managed client');
  }
  if (record.status !== 'ready') throw new Error(`Client is not ready (${record.status})`);
  const container = containerName(record.config);
  const image = z.string().regex(/^[a-z0-9][a-zA-Z0-9._/:@-]*$/).default(NETEM_IMAGE).parse(instance.runtime.options.netemImage);
  if (spec.action === 'reset') {
    await runTc(container, image, ['qdisc', 'del', 'dev', 'eth0', 'root'], true);
  } else {
    await runTc(container, image, netemArguments(spec), false);
  }
  return { session, target, action: spec.action };
}

const profiles = {
  normal: { delayMs: 0 },
  slow: { delayMs: 150, jitterMs: 25 },
  lossy: { delayMs: 80, lossPercent: 2 }
};

export function latencyStats(times: (number | null)[]) {
  const sorted = times.filter(t => t !== null).sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { times, timeoutRate: (times.length - sorted.length) / times.length,
    p50: percentile(.5), p95: percentile(.95), max: percentile(1) };
}

export async function experiment(options: TargetOptions, input: unknown) {
  const spec = z.strictObject({
    serverBlock: z.array(z.int32()).length(3), slot: z.int().min(0).max(26),
    profiles: z.array(z.enum(['normal','slow','lossy'])).min(1).max(3).default(['normal','slow','lossy']),
    repeat: z.int().min(1).max(20).default(5), timeoutMs: z.int().min(1).max(30000).default(5000)
  }).parse(input);
  const { session, target } = selected(options);
  const record = await getClientStatus(await readTargetConfig({ config: options.config }), session, target);
  const instance = await readTargetConfig(options);
  if (!record.connect || record.status !== 'ready' || !['docker','macos'].includes(instance.runtime.backend)) throw new Error('Expected a connected Docker test client');
  await assertLease(dirname(record.config));
  const container = containerName(record.config);
  const image = z.string().regex(/^[a-z0-9][a-zA-Z0-9._/:@-]*$/).default(NETEM_IMAGE).parse(instance.runtime.options.netemImage);
  const server = await RpcClient.fromEndpoint((await readTargetConfig({ ...options, target: 'server' })).endpoint);
  const block = spec.serverBlock.join(' ');
  const slot = `block ${block} container.${spec.slot}`;
  const read = async () => {
    const value = (await observe(options)).gui.slots?.find(s => s.index === spec.slot && s.playerInventory === false);
    if (!value) throw new Error('Keep the test chest open');
    return value;
  };
  if (!(await read()).empty) throw new Error('Reserve an empty probe slot');
  const results = [];
  let count = 0;
  const replace = async (next: number) => {
    const guard = count ? `if items ${slot} minecraft:stone` : `unless items ${slot} *`;
    const item = next ? `minecraft:stone ${next}` : 'air';
    const lines = await server.call('server.command', { command: `execute ${guard} run item replace ${slot} with ${item}` });
    if (!slotReplaced(z.array(z.string()).parse(lines), spec.serverBlock)) throw new Error('Probe slot changed or server command failed');
    count = next;
  };
  try {
    for (const name of spec.profiles) {
      const shaping = profiles[name];
      const args = netemArguments({ action: 'apply', ...shaping });
      args[1] = 'add'; // Never replace an existing custom root qdisc.
      await runTc(container, image, args, false);
      const times: (number | null)[] = [];
      try {
        for (let i = 0; i < spec.repeat; i++) {
          const start = performance.now();
          await replace(count + 1);
          let time = null;
          while (performance.now() - start < spec.timeoutMs) {
            const value = await read();
            const elapsed = performance.now() - start;
            if (value.item === 'minecraft:stone' && value.count === count) {
              if (elapsed <= spec.timeoutMs) time = Math.round(elapsed);
              break;
            }
            await delay(50);
          }
          times.push(time);
        }
      } finally {
        await runTc(container, image, ['qdisc','del','dev','eth0','root'], true);
      }
      results.push({ name, shaping, ...latencyStats(times) });
    }
  } finally {
    if (count) await replace(0);
  }
  return { session, target, ...spec, results };
}
