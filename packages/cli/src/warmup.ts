import { randomUUID } from 'node:crypto';
import { readProjectConfig } from './config.js';
import { diagnose } from './diagnosis.js';
import { runDoctor } from './doctor.js';
import { waitForGame } from './interaction.js';
import { createSession, destroySession, startClient, stopClient } from './sessions.js';

/** Check the actual configured launch, not merely the availability of docker or java. */
export async function warmup(config: string, timeoutMs = 900_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new Error('Expected a positive startup timeout');
  const checks = await runDoctor(config);
  if (checks.some((check) => check.status === 'error')) return { ready: false, checks };
  const project = await readProjectConfig(config);
  const session = `warmup-${randomUUID()}`;
  const target = 'probe';
  const options = { config, session, target };
  await createSession(project, session, project.runtime.backend);
  try {
    const { log } = await startClient(project, session, target);
    try {
      await waitForGame(options, 'ready', timeoutMs);
      const stopped = await stopClient(project, session, target);
      if (stopped.exitCode !== 0 || stopped.status !== 'stopped') {
        throw new Error(`Unclean probe shutdown: ${stopped.status}, exit ${stopped.exitCode ?? 'unknown'}`);
      }
      return { ready: true, checks, log, adapter: project.runtime.adapter, exitCode: stopped.exitCode };
    } catch (error) {
      return { ready: false, checks, log, error: String(error), diagnosis: await diagnose(options) };
    }
  } finally {
    await destroySession(project, session);
  }
}
