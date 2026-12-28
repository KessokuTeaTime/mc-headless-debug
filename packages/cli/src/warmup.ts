import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdapterContext, loadConfiguredAdapter } from './adapters.js';
import { initSchema, planProject } from './init.js';
import { readProjectConfig } from './config.js';
import { diagnose } from './diagnosis.js';
import { runDoctor } from './doctor.js';
import { waitForGame } from './interaction.js';
import { createSession, destroySession, startClient, stopClient } from './sessions.js';

export async function prefetch(config: string, adapterId?: string, checkOnly = false) {
  const state = await mkdtemp(join(tmpdir(), 'mchd-prefetch-'));
  try {
    const project = adapterId ? (await planProject(state, initSchema.parse({
      adapter: adapterId, backend: 'docker', bridgeOnly: true,
    }))).config : await readProjectConfig(config);
    if (adapterId) project.projectRoot = state;
    const adapter = await loadConfiguredAdapter(project);
    if (!adapter.prefetch) throw new Error(`No prefetch support for ${project.runtime.adapter}`);
    const context = createAdapterContext(project, project.runtime, new AbortController().signal, state);
    const report = await adapter.prefetch(context, checkOnly);
    return { adapter: project.runtime.adapter, backend: project.runtime.backend, ...report };
  } finally {
    await rm(state, { recursive: true, force: true });
  }
}

/** Check the actual configured launch, not merely the availability of docker or java. */
export async function warmup(config: string, timeoutMs = 900_000, offline = false) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new Error('Expected a positive startup timeout');
  const start = performance.now();
  const checks = await runDoctor(config);
  if (checks.some((check) => check.status === 'error')) return { ready: false, checks };
  const project = await readProjectConfig(config);
  if (offline) project.runtime.options.offline = true;
  const session = `warmup-${randomUUID()}`;
  const target = 'probe';
  const options = { config, session, target };
  await createSession(project, session, project.runtime.backend);
  try {
    const launchStart = performance.now();
    const { log } = await startClient(project, session, target);
    try {
      await waitForGame(options, 'ready', timeoutMs);
      const ready = performance.now();
      const stopped = await stopClient(project, session, target);
      if (stopped.exitCode !== 0 || stopped.status !== 'stopped') {
        throw new Error(`Unclean probe shutdown: ${stopped.status}, exit ${stopped.exitCode ?? 'unknown'}`);
      }
      return { ready: true, checks, log, adapter: project.runtime.adapter, exitCode: stopped.exitCode,
        timings: { preflightMs: Math.round(launchStart - start), launchToReadyMs: Math.round(ready - launchStart),
          shutdownMs: Math.round(performance.now() - ready) } };
    } catch (error) {
      return { ready: false, checks, log, error: String(error), diagnosis: await diagnose(options) };
    }
  } finally {
    await destroySession(project, session);
  }
}
