import { execFile } from 'node:child_process';
import { stat, statfs } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { promisify } from 'node:util';
import { gameCacheDirectory, type AdapterCheck } from '@mc-headless-debug/engine';
import { createAdapterContext, loadConfiguredAdapter } from './adapters.js';
import { readProjectConfig } from './config.js';
import { jarMetadata } from './intelligence.js';
import {
  checkModRequirements,
  parseModMetadata,
  type ModMetadataInput,
  type ModRequirementIssue,
  type ModRuntimeTarget,
} from './mod-requirements.js';

const exec = promisify(execFile);

const nodeCheck: AdapterCheck = {
  name: 'Node.js',
  status: Number(process.versions.node.split('.')[0]) >= 24 ? 'ok' : 'error',
  detail: process.version,
};

export async function runDoctor(file = 'mchd.config.yaml'): Promise<AdapterCheck[]> {
  const checks = [nodeCheck];
  const config = await readProjectConfig(file).catch((error) => {
    const missing = error.code === 'ENOENT' && error.path === resolve(file);
    checks.push({
      name: 'Project',
      status: 'error',
      detail: missing ? `Missing ${file}; run mchd init first` : error.message,
    });
  });
  return config ? checkProject(config) : checks;
}

export async function checkProject(config: ProjectConfig, external?: { output: string; cache: string; build: boolean }) {
  const checks = [nodeCheck];
  const { runtime, projectRoot } = config;
  const { options } = runtime;
  let target: ModRuntimeTarget | undefined;
  let adapterDoctorCompleted = false;
  try {
    // Probe workspaces resolve adapters outside the mod, not through its node_modules.
    const adapter = await loadConfiguredAdapter(external ? { ...config, projectRoot: external.output } : config);
    checks.push({ name: 'Adapter', status: 'ok', detail: adapter.manifest.id });
    if (['docker', 'macos'].includes(runtime.backend) && adapter.manifest.requirements.java) {
      checks.push({ name: 'Game Java', status: 'ok', detail: `Java ${adapter.manifest.requirements.java} provided by Docker` });
    }
    target = {
      loader: adapter.manifest.target.loader,
      minecraftVersion: adapter.manifest.target.gameVersion,
      loaderVersion: adapter.manifest.target.loaderVersion,
    };
    const context = createAdapterContext(config, runtime, new AbortController().signal);
    if (adapter.doctor) {
      checks.push(...(await adapter.doctor(context)));
      adapterDoctorCompleted = true;
    }
    const detected = await adapter.detect(context);
    checks.push({ name: 'Project', status: detected.score > 0 ? 'ok' : 'error', detail: detected.reason });
  } catch (error) {
    checks.push({
      name: 'Adapter',
      status: 'error',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  if ((runtime.backend === 'docker' || runtime.backend === 'macos') && !adapterDoctorCompleted) {
    checks.push(await dockerCheck());
  }
  if (Array.isArray(options.mods)) {
    const seen = new Set(['mchd-bridge.jar']);
    const metadata: ModMetadataInput[] = [];
    for (const mod of options.mods) {
      const path = resolve(projectRoot, String(mod));
      const name = path.split(/[\\/]/).at(-1)!.toLowerCase();
      const exists = await stat(path).then(
        (s) => s.isFile() && s.size > 0,
        () => false,
      );
      const problem = seen.has(name)
        ? 'Duplicate filename'
        : !exists
          ? 'Missing or empty'
          : !name.endsWith('.jar')
            ? 'Expected .jar'
            : '';
      checks.push({
        name: 'Mod',
        status: problem ? 'error' : 'ok',
        detail: problem ? `${problem}: ${path}` : path,
      });
      if (!problem) metadata.push(...(await jarMetadata(path)));
      seen.add(name);
    }
    if (target) {
      checks.push(...checkModRequirements(parseModMetadata(metadata), target).map(issueCheck));
    }
  }
  const build = external?.build ?? (runtime.adapter.startsWith('minecraft-java/') && !options.bridgeOnly &&
    options.build !== false && !options.mods && !options.buildCommand);
  if (options.debug === true || build) {
    const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
    const modules = await exec(java, ['--list-modules'], { timeout: 10000 }).then(({ stdout }) => stdout, () => '');
    if (build) {
      const compiler = /^jdk\.compiler@(\d+)/m.exec(modules);
      const available = compiler && Number(compiler[1]) >= 17;
      checks.push({
        name: 'Build Java', status: available ? 'ok' : 'error',
        detail: available ? `Host JDK ${compiler[1]} for Gradle` : 'Set JAVA_HOME to a full Gradle-compatible host JDK (17+)',
      });
    }
    if (options.debug === true) {
      const jdi = /^jdk\.jdi@(?:2[1-9]|[3-9]\d)\b/m.test(modules);
      checks.push({ name: 'JDI', status: jdi ? 'ok' : 'error', detail: jdi ? java : 'Set JAVA_HOME to a full host JDK 21+ with jdk.jdi' });
    }
  }
  checks.push(await diskCheck(external?.output ?? projectRoot, 'Project disk'));
  const cache = external?.cache ?? (typeof options.cacheDirectory === 'string' ? resolve(projectRoot, options.cacheDirectory) : gameCacheDirectory());
  checks.push(await diskCheck(cache, 'Cache disk'));
  return checks;
}

async function diskCheck(directory: string, name: string): Promise<AdapterCheck> {
  // A first-run preview must not create the workspace or its cache just to inspect the volume.
  let parent = directory;
  while (true) {
    try {
      const fs = await statfs(parent);
      const free = (fs.bavail * fs.bsize) / 2 ** 30;
      return { name, status: free < 0.5 ? 'error' : free < 3 ? 'warn' : 'ok', detail: `${free.toFixed(1)} GiB available at ${directory}` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(parent) === parent) throw error;
      parent = dirname(parent);
    }
  }
}

export function issueCheck(issue: ModRequirementIssue): AdapterCheck {
  if (issue.kind === 'wrong-loader') {
    return {
      name: 'Mod compatibility',
      status: 'error',
      detail:
        `${issue.source} is for ${issue.actual.join('/')} but the runtime uses ${issue.expected}. ` +
        `Use the ${issue.expected} build of this mod or select a matching adapter.`,
    };
  }
  if (issue.kind === 'duplicate-id') {
    return {
      name: 'Mod compatibility',
      status: 'error',
      detail: `Duplicate mod ID "${issue.id}" in ${issue.sources.join(', ')}. Remove one of these JARs.`,
    };
  }
  if (issue.kind === 'missing-dependency') {
    return {
      name: 'Mod compatibility',
      status: 'error',
      detail:
        `${issue.requiredBy} requires mod "${issue.id}"${issue.version ? ` ${issue.version}` : ''}. ` +
        'Add its JAR to runtime.options.mods.',
    };
  }
  return {
    name: 'Mod compatibility',
    status: 'error',
    detail:
      `${issue.requiredBy} requires ${issue.id} ${issue.required}, but the adapter provides ${issue.actual}. ` +
      (issue.id === 'minecraft'
        ? 'Select an adapter for a compatible Minecraft version.'
        : 'Install and select an adapter with a compatible loader version.'),
  };
}

async function dockerCheck(): Promise<AdapterCheck> {
  const version = await exec('docker', ['version', '--format', '{{.Server.Version}}'], {
    timeout: 5_000,
  }).then(
    ({ stdout }) => stdout.trim(),
    () => '',
  );
  return {
    name: 'Docker',
    status: version ? 'ok' : 'error',
    detail: version || 'Docker daemon is unavailable; start Docker before using this backend',
  };
}
