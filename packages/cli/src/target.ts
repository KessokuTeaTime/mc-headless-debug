import { dirname } from 'node:path';
import { readProjectConfig } from './config.js';
import { instanceConfigPath } from './sessions.js';

export interface TargetOptions {
  config: string;
  session?: string | undefined;
  target?: string | undefined;
}

export async function readTargetConfig({ config, session, target }: TargetOptions) {
  const project = await readProjectConfig(config);
  if (session === undefined && target === undefined) return project;
  if (!session || !target) {
    throw new Error('Specify both session and target to select a managed client');
  }
  const path = await instanceConfigPath(project, session, target);
  const instance = await readProjectConfig(path);
  if (instance.projectRoot !== project.projectRoot ||
      dirname(instance.endpoint.tokenFile) !== dirname(path)) {
    throw new Error(`Invalid instance configuration for ${session}/${target}`);
  }
  return instance;
}
