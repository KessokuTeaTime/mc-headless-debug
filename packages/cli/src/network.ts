import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { waitForGame } from './interaction.js';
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
