import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { z } from 'zod';
import { readTargetConfig, type TargetOptions } from './target.js';
import { assertLease } from './service-lease.js';

const identifier = z.string().min(1).max(512);
const action = z.enum([
  'status',
  'threads',
  'stack',
  'locals',
  'fields',
  'line',
  'method',
  'exception',
  'watch',
  'drain',
  'clear',
  'into',
  'over',
  'out',
  'resume',
  'reload',
]);
export const debugSchema = z
  .object({
    action,
    className: identifier.optional(),
    method: identifier.optional(),
    field: identifier.optional(),
    line: z.int().positive().optional(),
    frame: z.int().nonnegative().optional(),
    thread: identifier.optional(),
    object: identifier.optional(),
    slotToken: z.uuid().optional(),
    id: identifier.optional(),
    trace: z.boolean().optional(),
  })
  .strict();
export type DebugRequest = z.infer<typeof debugSchema>;

export async function debugJvm(options: TargetOptions, request: DebugRequest) {
  if (!options.session || !options.target) throw new Error('Select a managed session and target');
  const config = await readTargetConfig(options);
  await assertLease(dirname(config.endpoint.tokenFile));
  if (!config.runtime.options.jdwpPort)
    throw new Error('Enable runtime.options.debug: true and restart the target');
  const path = join(dirname(config.endpoint.tokenFile), 'debug.json');
  const info = await readFile(path, 'utf8').catch(() => {
    throw new Error('Debugger unavailable; wait for target readiness and check runtime.log');
  });
  const { port, key } = z
    .object({ port: z.int().positive().max(65535), key: z.string().regex(/^[a-f0-9]{64}$/) })
    .parse(JSON.parse(info));
  const response = await fetch(`http://127.0.0.1:${port}`, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify(debugSchema.parse(request)),
    signal: AbortSignal.timeout(20000),
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok || result.error) throw new Error(String(result.error ?? response.statusText));
  return result;
}

export function registerDebug(program: Command) {
  program
    .command('debug <action>')
    .description(`JVM debugger: ${action.options.join(', ')}`)
    .requiredOption('--session <name>')
    .requiredOption('--target <name>')
    .option('-c, --config <file>', 'configuration file', 'mchd.config.yaml')
    .option('--class-name <name>', 'fully qualified Java class')
    .option('--method <name>')
    .option('--field <name>')
    .option('--line <number>', 'source line', Number)
    .option('--frame <index>', 'stack frame', Number)
    .option('--thread <id>')
    .option('--object <id>')
    .option('--id <id>', 'breakpoint to clear')
    .option('--trace', 'capture hits and continue automatically')
    .action(async (action, { config, session, target, ...args }) => {
      console.log(JSON.stringify(await debugJvm({ config, session, target }, { action, ...args }), null, 2));
    });
}
