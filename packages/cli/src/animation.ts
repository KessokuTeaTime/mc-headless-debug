import { mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { z } from 'zod';
import { analyzeCurve, curveSchema } from './animation-curve.js';
import { animationDiffSchema, compareAnimations, readTimedCapture } from './animation-diff.js';
import { captureTimed, scheduleSchema } from './burst.js';
import { RpcClient } from './rpc-client.js';
import { readTargetConfig, type TargetOptions } from './target.js';

export const clockSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['status', 'freeze', 'resume', 'clear', 'wait']) }),
  z.strictObject({ action: z.literal('rate'), rate: z.number().positive().max(16) }),
  z.strictObject({ action: z.literal('advance'), ms: z.int().positive().max(600_000) }),
  z.strictObject({ action: z.literal('break'), atMs: z.int().positive().max(3_600_000) }),
]);

export async function clock(options: TargetOptions, input: z.input<typeof clockSchema>, timeoutMs = 30000) {
  const { action, ...params } = clockSchema.parse(input);
  const config = await readTargetConfig(options);
  if (config.runtime.options.dedicated) throw new Error('Animation time requires a client');
  const client = await RpcClient.fromEndpoint(config.endpoint);
  return client.call(`clock.${action}`, params, timeoutMs);
}

export const animationSchema = z.strictObject({ samples: scheduleSchema, curve: curveSchema.optional() });
export const animationRequestSchema = z.discriminatedUnion('action', [
  animationSchema.extend({ action: z.literal('capture') }),
  z.strictObject({ action: z.literal('analyze'), manifest: z.string().min(1), curve: curveSchema }),
  z.strictObject({
    action: z.literal('diff'),
    first: z.string().min(1),
    second: z.string().min(1),
    options: animationDiffSchema.optional(),
  }),
]);

async function output(file: string, prefix: string) {
  const base = dirname(resolve(file));
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, prefix));
}

export async function animation(
  options: TargetOptions,
  input: z.input<typeof animationRequestSchema>,
  directory?: string,
) {
  const request = animationRequestSchema.parse(input);
  if (request.action === 'diff')
    return compareAnimations(
      request.first,
      request.second,
      request.options ?? {},
      directory ?? (await output(request.second, 'diff-')),
    );
  if (request.action === 'analyze') {
    const capture = await readTimedCapture(request.manifest);
    return analyzeCurve(capture, request.curve, directory ?? (await output(request.manifest, 'analysis-')));
  }
  const capture = await captureTimed(options, request.samples, directory);
  if (!request.curve) return capture;
  const analysis = await analyzeCurve(capture, request.curve, dirname(capture.manifest));
  return { manifest: capture.manifest, adapter: capture.adapter, ...analysis };
}

export function registerAnimation(program: Command) {
  function targeted(command: Command) {
    return command
      .option('-c, --config <file>', 'project configuration', 'mchd.config.yaml')
      .option('--session <name>')
      .option('--target <name>');
  }
  function print(value: unknown) {
    console.log(JSON.stringify(value, null, 2));
    if (value && typeof value === 'object' && 'equal' in value && !value.equal) process.exitCode = 1;
  }
  targeted(
    program
      .command('clock <action>')
      .description(
        'Control client animation time: status, freeze, rate, advance, break, wait, clear, resume',
      ),
  )
    .option('--ms <ms>', 'advance a frozen clock', Number)
    .option('--at-ms <ms>', 'stop at elapsed virtual time', Number)
    .option('--rate <factor>', 'time multiplier in (0,16]', Number)
    .option('--timeout-ms <ms>', 'wall-clock RPC timeout', Number, 30000)
    .action(async (action, { config, session, target, timeoutMs, ...params }) =>
      print(await clock({ config, session, target }, { action, ...params }, timeoutMs)),
    );
  const cmd = program.command('animation').description('Capture and compare virtual-time frames');
  const json = (text: string) => JSON.parse(text);
  targeted(cmd.command('capture'))
    .requiredOption('--samples <json>', 'ordered [{atMs,key?}]', json)
    .option('--curve <json>', 'opacity and displacement expectations', json)
    .action(async ({ samples, curve, ...options }) =>
      print(await animation(options, { action: 'capture', samples, curve })),
    );
  cmd
    .command('analyze <manifest>')
    .requiredOption('--curve <json>', 'opacity and displacement expectations', json)
    .action(async (manifest, { curve }) =>
      print(await animation({ config: '' }, { action: 'analyze', manifest, curve })),
    );
  cmd
    .command('diff <first> <second>')
    .option('--options <json>', 'region, threshold, maxDiffRatio', json)
    .action(async (first, second, { options }) =>
      print(await animation({ config: '' }, { action: 'diff', first, second, options })),
    );
}
