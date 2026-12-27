import { execFile } from 'node:child_process';
import { stat, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AdapterCheck } from '@mc-headless-debug/engine';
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

export async function runDoctor(file = 'mchd.config.yaml'): Promise<AdapterCheck[]> {
  const checks: AdapterCheck[] = [
    {
      name: 'Node.js',
      status: Number(process.versions.node.split('.')[0]) >= 24 ? 'ok' : 'error',
      detail: process.version,
    },
  ];
  const config = await readProjectConfig(file).catch((error) => {
    const missing = error.code === 'ENOENT' && error.path === resolve(file);
    checks.push({
      name: 'Project',
      status: 'error',
      detail: missing ? `Missing ${file}; run mchd init first` : error.message,
    });
  });
  if (!config) return checks;
  const { runtime, projectRoot } = config;
  const { options } = runtime;
  let target: ModRuntimeTarget | undefined;
  let adapterDoctorCompleted = false;
  let adapterLoaded = false;
  try {
    const adapter = await loadConfiguredAdapter(config);
    adapterLoaded = true;
    checks.push({ name: 'Adapter', status: 'ok', detail: adapter.manifest.id });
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
      detail: adapterLoaded
        ? error instanceof Error
          ? error.message
          : String(error)
        : adapterFailureDetail(error, runtime.adapter),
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
  if (options.debug === true) {
    const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
    const jdi = await exec(java, ['--list-modules'], { timeout: 10000 }).then(
      ({ stdout }) => /^jdk\.jdi@(?:2[1-9]|[3-9]\d)\b/m.test(stdout),
      () => false,
    );
    checks.push({
      name: 'JDI',
      status: jdi ? 'ok' : 'error',
      detail: jdi ? java : 'Set JAVA_HOME to a full host JDK 21+ with jdk.jdi',
    });
  }
  const fs = await statfs(projectRoot);
  const free = (fs.bavail * fs.bsize) / 2 ** 30;
  checks.push({
    name: 'Project disk',
    status: free < 3 ? 'warn' : 'ok',
    detail: `${free.toFixed(1)} GiB available`,
  });
  return checks;
}

function issueCheck(issue: ModRequirementIssue): AdapterCheck {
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

function adapterFailureDetail(error: unknown, adapterId: string): string {
  const reason = error instanceof Error ? error.message : String(error);
  const bundled = adapterId.match(/^minecraft-java\/([^/]+)\/(fabric|neoforge)$/);
  if (!bundled) return reason;
  const packageName = `@mc-headless-debug/adapter-minecraft-java-${bundled[1]}`;
  return (
    `${reason} Install ${packageName} and map adapters["${adapterId}"] to ` +
    `"${packageName}/${bundled[2]}" in mchd.config.yaml.`
  );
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
