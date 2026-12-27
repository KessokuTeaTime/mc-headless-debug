import { join } from 'node:path';
import type { Command } from 'commander';
import { z } from 'zod';
import { analyzeAudio, describeAudio } from './audio-analysis.js';
import { persistAudio } from './audio-artifact.js';
import { RpcClient } from './rpc-client.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const duration = z.int().min(1).max(60_000);
export const audioSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['inspect', 'status', 'stop']) }),
  z.strictObject({ action: z.literal('record'), durationMs: duration.default(3000) }),
  z.strictObject({ action: z.literal('start'), durationMs: duration.default(60_000) }),
  z.strictObject({
    action: z.enum(['slice', 'spectrum']), file: z.string().min(1),
    fromMs: z.int().nonnegative().optional(), toMs: duration.optional()
  })
]);

export async function audio(options: TargetOptions, input: z.input<typeof audioSchema>) {
  const request = audioSchema.parse(input);
  if ('file' in request) return analyzeAudio(request.file, request);
  const config = await readTargetConfig(options);
  if (config.runtime.options.dedicated) throw new Error('Audio capture requires a game client');
  const client = await RpcClient.fromEndpoint(config.endpoint);
  const { action, ...params } = request;
  const timeout = 30_000 + (request.action === 'record' ? request.durationMs : 0);
  const result = await client.call(`audio.${action}`, params, timeout);
  if (action !== 'record' && action !== 'stop') return result;
  const game = client.managedGame ?? join(config.projectRoot, '.mchd', 'game');
  const { path } = await persistAudio(result, game, config.artifacts);
  return describeAudio(path);
}

export function registerAudio(program: Command) {
  const cmd = program.command('audio').description('Record and analyze the silent game mix');
  for (const action of ['inspect', 'status', 'record', 'start', 'stop'] as const) {
    const command = cmd.command(action)
      .option('-c, --config <file>', 'project configuration', 'mchd.config.yaml')
      .option('--session <name>').option('--target <name>');
    if (action === 'record' || action === 'start') {
      command.option('--duration-ms <ms>', action === 'record' ? 'record 1–60000 ms (default 3000)' : 'stop collecting after 1–60000 ms (default 60000); use stop to save', Number);
    }
    command.action(async ({ config, session, target, ...params }) => {
      const result = await audio({ config, session, target }, { action, ...params });
      console.log(JSON.stringify(result, null, 2));
    });
  }
  for (const action of ['slice', 'spectrum'] as const) {
    cmd.command(`${action} <file>`)
      .description(action === 'slice' ? 'Extract a WAV clip' : 'Export a time-frequency PNG and levels')
      .option('--from-ms <ms>', 'inclusive start', Number)
      .option('--to-ms <ms>', 'exclusive end', Number)
      .action(async (file, range) => {
        console.log(JSON.stringify(await analyzeAudio(file, { action, ...range }), null, 2));
      });
  }
}
