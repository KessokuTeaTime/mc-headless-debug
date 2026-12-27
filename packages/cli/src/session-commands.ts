import type { Command } from 'commander';
import { readProjectConfig } from './config.js';
import { readTargetConfig } from './target.js';
import { RpcClient } from './rpc-client.js';
import {
  createSession, destroySession, getClientStatus, listSessions, pruneSession, startClient, stopClient, stopSession
} from './sessions.js';

function configured(command: Command) {
  return command.option('-c, --config <file>', 'configuration file', 'mchd.config.yaml');
}

function print(value: unknown) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function registerSessions(program: Command) {
  const session = program.command('session').description('Manage persistent debugging sessions');
  configured(session.command('create <name>'))
    .option('--backend <backend>', 'override the configured runtime backend')
    .action(async (name: string, options: { config: string; backend?: string }) => {
      const project = await readProjectConfig(options.config);
      print(await createSession(project, name, options.backend ?? project.runtime.backend));
    });
  configured(session.command('prune <name>')).description('List rebuildable private installations in a stopped session')
    .option('--apply', 'remove the listed copies, preserving games and shared cache')
    .action(async (name, options) => print(await pruneSession(await readProjectConfig(options.config), name, options.apply)));
  configured(session.command('list'))
    .action(async ({ config }: { config: string }) => {
      print(await listSessions(await readProjectConfig(config)));
    });
  for (const [action, handler, description] of [
    ['stop', stopSession, 'Stop all clients and keep session state'],
    ['destroy', destroySession, 'Remove the session including saved games']
  ] as const) {
    configured(session.command(`${action} <name>`)).description(description)
      .action(async (name: string, { config }: { config: string }) => {
        print(await handler(await readProjectConfig(config), name));
      });
  }

  const server = program.command('server').description('Manage a local isolated Minecraft dedicated server');
  configured(server.command('start <name>'))
    .requiredOption('--session <name>')
    .requiredOption('--jar <path>', 'local runnable server JAR, relative to projectRoot')
    .option('--mods <paths...>', 'server-side mod JARs for a modded server launcher')
    .option('--accept-eula', 'confirm you accept https://www.minecraft.net/eula for this server')
    .action(async (name: string, options: { config: string; session: string; jar: string; acceptEula?: boolean; mods?: string[] }) => {
      print(await startClient(await readProjectConfig(options.config), options.session, name, {
        server: { jar: options.jar, eula: options.acceptEula === true, mods: options.mods }
      }));
    });
  configured(server.command('command <name> <command>'))
    .requiredOption('--session <name>')
    .action(async (name: string, command: string, options: { config: string; session: string }) => {
      const project = await readTargetConfig({ ...options, target: name });
      const client = await RpcClient.fromEndpoint(project.endpoint);
      print(await client.call('server.command', { command }));
    });
  for (const action of ['stop', 'status']) {
    configured(server.command(`${action} <name>`)).requiredOption('--session <name>')
      .action(async (name: string, options: { config: string; session: string }) => {
        const project = await readProjectConfig(options.config);
        const record = await getClientStatus(project, options.session, name);
        if (record.role !== 'server') throw new Error(`${name} is not a dedicated server`);
        print(action === 'stop' ? await stopClient(project, options.session, name) : record);
      });
  }

  const client = program.command('client').description('Control a named client');
  for (const action of ['start', 'stop', 'restart', 'status']) {
    const command = configured(client.command(`${action} <name>`));
    if (action === 'start' || action === 'restart') {
      command.option('--connect <name>', 'join a ready dedicated server in the session')
        .option('--audio', 'enable silent OpenAL loopback for on-demand recording')
        .option('--username <name>', 'offline player name, defaults to the client name when joining');
    }
    command.requiredOption('--session <name>', 'owning session')
      .action(async (name: string, options: { config: string; session: string; connect?: string; username?: string; audio?: boolean }) => {
        const project = await readProjectConfig(options.config);
        if (action !== 'start') {
          const current = await getClientStatus(project, options.session, name);
          if (current.role === 'server') throw new Error('Use server commands for a dedicated server');
          if (action === 'status') return print(current);
          const result = await stopClient(project, options.session, name);
          if (action === 'stop') return print(result);
        }
        print(await startClient(project, options.session, name, {
          connect: options.connect, username: options.username, audioCapture: options.audio
        }));
      });
  }
}
