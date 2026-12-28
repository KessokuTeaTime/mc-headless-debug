import { resolve } from 'node:path';
import { loadAdapter, type AdapterContext, type RuntimeAdapter } from '@mc-headless-debug/engine';
import type {
  ProjectConfig,
  RuntimeConfig,
  Scenario
} from '@mc-headless-debug/protocol';

export const minecraftVersions = ['1.21.1', '26.1.2', '26.2', '26.3', '26.4.1'];
export const bundledAdapters = Object.fromEntries(
  minecraftVersions.flatMap(version => ['fabric', 'neoforge'].map(loader => [
    `minecraft-java/${version}/${loader}`,
    `@mc-headless-debug/adapter-minecraft-java-${version}/${loader}`,
  ]))
);

export async function loadConfiguredAdapter(
  config: ProjectConfig,
  runtime: RuntimeConfig = config.runtime
): Promise<RuntimeAdapter> {
  const specifier = config.adapters[runtime.adapter];
  const bundled = bundledAdapters[runtime.adapter];
  if (!specifier) {
    const hint = bundled ? `Set adapters["${runtime.adapter}"] to "${bundled}"`
      : 'Add its package or file path under adapters';
    throw new Error(`Adapter ${runtime.adapter} is not configured. ${hint} in mchd.config.yaml.`);
  }
  const adapter = await loadAdapter(specifier, resolve(config.projectRoot),
    specifier === bundled ? import.meta.dirname : undefined);
  if (adapter.manifest.id !== runtime.adapter) {
    throw new Error(
      `Adapter ID mismatch: config requested ${runtime.adapter}, `
      + `module provided ${adapter.manifest.id}`
    );
  }
  return adapter;
}

export function resolveScenarioRuntime(
  config: ProjectConfig,
  scenario: Scenario
): RuntimeConfig {
  return {
    adapter: scenario.runtime?.adapter ?? config.runtime.adapter,
    backend: scenario.runtime?.backend ?? config.runtime.backend,
    options: {
      ...config.runtime.options,
      ...scenario.runtime?.options
    }
  };
}

export function createAdapterContext(
  config: ProjectConfig,
  runtime: RuntimeConfig,
  signal: AbortSignal,
  stateDirectory = resolve(config.projectRoot, '.mchd')
): AdapterContext {
  const projectRoot = config.projectRoot;
  return {
    projectRoot,
    stateDirectory,
    artifactsDirectory: config.artifacts,
    runtime,
    endpoint: config.endpoint,
    signal
  };
}

export function requireCapabilities(
  adapter: RuntimeAdapter,
  scenario: Scenario
): void {
  const available = new Set(adapter.manifest.capabilities);
  const methods = scenario.steps.flatMap((step) => {
    if ('call' in step) return [step.call];
    if ('parallel' in step) return step.parallel.map((call) => call.call);
    return ['wait.until'];
  });
  const missing = [...new Set(
    methods.filter((method) => !available.has(method) && !available.has('*'))
  )];
  if (missing.length > 0) {
    throw new Error(
      `Adapter ${adapter.manifest.id} is missing scenario capabilities: `
      + missing.join(', ')
    );
  }
}
