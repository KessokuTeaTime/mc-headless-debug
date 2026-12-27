import { setTimeout as delay } from 'node:timers/promises';
import type { RuntimeProcess } from '@mc-headless-debug/engine';
import type { ProjectConfig, RuntimeConfig } from '@mc-headless-debug/protocol';
import {
  createAdapterContext,
  loadConfiguredAdapter
} from './adapters.js';
import { BridgeRpcError, RpcClient } from './rpc-client.js';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { appendTimelineRecord } from './timeline.js';

export type RuntimeLifecycleState = 'preparing' | 'launching' | 'ready';

export type RuntimeOptions = {
  stateDirectory?: string;
  onState?: (state: RuntimeLifecycleState) => void | Promise<void>;
  onProcess?: (pid: number) => void | Promise<void>;
};

async function stopAware<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error('Runtime stopped during preparation');
  const { promise: stopped, resolve } = Promise.withResolvers<void>();
  const onAbort = () => resolve();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await Promise.race([
      operation.then((value) => ({ stopped: false as const, value })),
      stopped.then(() => ({ stopped: true as const }))
    ]);
    if (result.stopped) throw new Error('Runtime stopped during preparation');
    return result.value;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function gameIsReady(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && 'gameReady' in value
    && value.gameReady === true;
}

async function waitForGameReady(
  config: ProjectConfig,
  signal: AbortSignal
): Promise<void> {
  while (!signal.aborted) {
    try {
      const client = await RpcClient.fromEndpoint(config.endpoint);
      if (gameIsReady(await client.call('runtime.status', {}, 1_000))) return;
    } catch {
      // The token and bridge appear at different points during launch. Neither
      // a readable token nor an accepting socket is runtime readiness.
    }
    try {
      await delay(100, undefined, { signal });
    } catch {
      return;
    }
  }
}

async function recordStateChanges(config: ProjectConfig, stateDirectory: string, signal: AbortSignal) {
  const token = (await readFile(config.endpoint.tokenFile, 'utf8')).trim();
  const client = new RpcClient(config.endpoint, token);
  while (!signal.aborted) {
    try {
      const result = await client.call('execution.changes', {}, 600_000) as { tick?: number };
      if (result.tick === undefined) return;
      await appendTimelineRecord(config.artifacts, {
        method: 'execution.changes', session: basename(dirname(stateDirectory)),
        target: basename(stateDirectory), result
      });
    } catch (error) {
      if (signal.aborted) return;
      if ((error instanceof BridgeRpcError && error.code === -32003) ||
        (error instanceof Error && error.message.startsWith('RPC call timed out'))) continue;
      throw error;
    }
  }
}

async function stopGame(config: ProjectConfig, runtime: RuntimeProcess) {
  // A normal game shutdown flushes saves and options. Only fall back to the
  // supervisor if the bridge isn't responsive or Minecraft fails to exit.
  try {
    const bridge = await RpcClient.fromEndpoint(config.endpoint);
    await bridge.call('runtime.stop', {}, 5_000);
  } catch {
    // A scenario may already have closed the bridge. Let the integrated
    // server finish saving instead of killing it on connection refusal.
    const marker = join(dirname(config.endpoint.tokenFile), 'stopped');
    if (!await readFile(marker, 'utf8').then(value => value.trim() === 'runtime.stop', () => false)) {
      return runtime.stop();
    }
  }
  const exited = await Promise.race([
    runtime.exited.then(() => true),
    delay(45_000, false, { ref: false })
  ]);
  if (!exited) await runtime.stop();
}

export async function runRuntime(
  config: ProjectConfig,
  runtime: RuntimeConfig = config.runtime,
  options: RuntimeOptions = {}
): Promise<number> {
  const controller = new AbortController();
  let launched: RuntimeProcess | undefined;
  let stopRequested = false;
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopRequested = true;
    controller.abort();
    if (launched) stopPromise ??= stopGame(config, launched);
    return stopPromise ?? Promise.resolve();
  };
  const handleStop = () => { void stop().catch(() => undefined); };
  globalThis.process.once('SIGINT', handleStop);
  globalThis.process.once('SIGTERM', handleStop);

  try {
    await options.onState?.('preparing');
    const adapter = await loadConfiguredAdapter(config, runtime);
    const context = createAdapterContext(
      config,
      runtime,
      controller.signal,
      options.stateDirectory
    );
    const detection = await stopAware(adapter.detect(context), controller.signal);
    if (detection.score <= 0) {
      throw new Error(
        `Adapter ${adapter.manifest.id} cannot run this project: ${detection.reason}`
      );
    }

    const prepared = await stopAware(adapter.prepare(context), controller.signal);
    if (stopRequested) throw new Error('Runtime stopped during preparation');
    await options.onState?.('launching');
    if (stopRequested) throw new Error('Runtime stopped before launch');
    launched = await adapter.launch(context, prepared);
    await options.onProcess?.(launched.pid);
    if (stopRequested) await stop();

    if (options.onState && !stopRequested) {
      const readinessController = new AbortController();
      const readiness = waitForGameReady(config, readinessController.signal)
        .then(() => ({ kind: 'ready' as const }));
      const exited = launched.exited.then((exitCode) => ({
        kind: 'exited' as const,
        exitCode
      }));
      const first = await Promise.race([readiness, exited]);
      readinessController.abort();
      if (first.kind === 'exited') return first.exitCode;
      if (!stopRequested) await options.onState?.('ready');
      if (!stopRequested && options.stateDirectory && adapter.manifest.capabilities.includes('execution.changes')) {
        void recordStateChanges(config, options.stateDirectory, controller.signal).catch(error => {
          if (!controller.signal.aborted) console.error('State timeline listener stopped:', error);
        });
      }
    }
    return await launched.exited;
  } catch (error) {
    if (launched) await stop();
    throw error;
  } finally {
    controller.abort();
    globalThis.process.off('SIGINT', handleStop);
    globalThis.process.off('SIGTERM', handleStop);
  }
}
