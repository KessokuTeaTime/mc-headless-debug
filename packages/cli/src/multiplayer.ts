import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ProjectConfig } from '@mc-headless-debug/protocol';

const exec = promisify(execFile);
export type LaunchOptions = {
  audioCapture?: boolean | undefined;
  connect?: string | undefined;
  username?: string | undefined;
  server?: { jar: string; eula: boolean; mods?: string[] | undefined };
};

// Session lifecycle operations hold the project lock. Store Docker's immutable
// network ID so teardown can never remove a same-named replacement network.
async function networkId(directory: string): Promise<string | undefined> {
  try {
    const id = (await readFile(join(directory, '.network'), 'utf8')).trim();
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid session network ID');
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function removeSessionNetwork(directory: string) {
  const id = await networkId(directory);
  if (!id) return;
  await exec('docker', ['network', 'rm', '--force', id]);
  await rm(join(directory, '.network'));
}

export async function dedicatedSettings(
  project: ProjectConfig, directory: string, target: string,
  backend: string, port: number, server: NonNullable<LaunchOptions['server']>
) {
  const jar = resolve(project.projectRoot, server.jar);
  await access(jar);
  if (!server.eula) {
    const existing = await readFile(join(directory, target, 'game', 'eula.txt'), 'utf8')
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
    if (!/^eula=true\s*$/m.test(existing)) throw new Error('Read the Minecraft EULA before using --accept-eula');
  }
  let network = '';
  if (backend === 'docker') {
    let id = await networkId(directory);
    if (!id) {
      const { stdout } = await exec('docker', ['network', 'create', '--label', 'mchd.session', `mchd-${randomUUID()}`]);
      id = stdout.trim();
      await writeFile(join(directory, '.network'), id, { mode: 0o600 });
    }
    network = id;
  } else if (backend !== 'native') {
    throw new Error(`Dedicated servers are not supported by backend ${backend}`);
  }
  return {
    jar, network, alias: `server-${randomUUID()}`, eula: server.eula,
    port: network ? 25565 : port,
    mods: server.mods?.map(path => resolve(project.projectRoot, path)) ?? []
  };
}
