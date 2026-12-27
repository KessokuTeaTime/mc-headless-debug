import { access, readFile, rm } from 'node:fs/promises';
import { startDebugger } from './debug-worker.js';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { runRuntime, type RuntimeLifecycleState, type RuntimeOptions } from './runtime.js';
import { runDedicated } from './dedicated.js';
import {
  updateOwnedClientRecord,
  type ClientError,
  type ClientRecord
} from './sessions.js';

const [configPath, recordPath = ''] = process.argv.slice(2);
if (!configPath || !recordPath) {
  throw new Error('The session worker requires config and client record paths');
}

const config = JSON.parse(await readFile(configPath, 'utf8')) as ProjectConfig;
const stateDirectory = process.env.MCHD_SESSION_DIRECTORY;
if (!stateDirectory) throw new Error('MCHD_SESSION_DIRECTORY is not set');

async function waitForOwnership(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const record = JSON.parse(await readFile(recordPath, 'utf8')) as ClientRecord;
    if (record.pid === process.pid) return;
    if (record.pid || record.status !== 'preparing') break;
    await delay(10);
  }
  throw new Error('Session worker was not assigned ownership');
}

function clientError(error: unknown): ClientError {
  if (!(error instanceof Error)) {
    return { name: 'Error', message: String(error) };
  }
  const result: ClientError = {
    name: error.name,
    message: error.message
  };
  if (error.stack) result.stack = error.stack;
  if ('code' in error && typeof error.code === 'string') result.code = error.code;
  return result;
}

async function transition(state: RuntimeLifecycleState): Promise<void> {
  const port = config.runtime.options.jdwpPort;
  if (state === 'ready' && typeof port === 'number' && !stopping) {
    const close = await startDebugger(config, stateDirectory!, port);
    if (stopping) close();
    else closeDebugger = close;
  }
  await updateOwnedClientRecord(recordPath, process.pid, (record) => {
    if (record.status === 'stopping') return record;
    const next: ClientRecord = { ...record, status: state };
    if (state === 'ready') next.readyAt = new Date().toISOString();
    return next;
  });
}

await waitForOwnership();
let closeDebugger: (() => void) | undefined;
let stopping = false;
await rm(join(stateDirectory, 'debug.json'), { force: true });
const stopRequest = join(stateDirectory, 'stop.request');
const stopWatcher = setInterval(async () => {
  try {
    const broker=Number(process.env.MCHD_BROKER_PID);
    if (!broker || process.ppid===broker) await access(stopRequest);
    if(stopping)return;
    clearInterval(stopWatcher);
    stopping = true;
    closeDebugger?.();
    // The worker owns the preparation process group. A launched runtime owns a
    // separate group and runRuntime asks its adapter to stop it.
    if (config.runtime.options.dedicated && process.listenerCount('SIGTERM')) {
      process.emit('SIGTERM');
    } else if (process.platform === 'win32' && !process.listenerCount('SIGTERM')) {
      spawn('taskkill', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'inherit' });
    } else if (process.platform === 'win32') {
      process.emit('SIGTERM');
    } else {
      process.kill(-process.pid, 'SIGTERM');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Unable to inspect stop request:', error);
    }
  }
}, 100);

let exitCode: number | undefined;
let failure: ClientError | undefined;
let managedStop = false;
try {
  const options: RuntimeOptions = {
    stateDirectory,
    onState: transition,
    onProcess: async (runtimePid) => {
      await updateOwnedClientRecord(recordPath, process.pid, (record) => ({
        ...record,
        runtimePid
      }));
    }
  };
  exitCode = config.runtime.options.dedicated
    ? await runDedicated(config, options)
    : await runRuntime(config, config.runtime, options);
} catch (error) {
  failure = clientError(error);
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  clearInterval(stopWatcher);
  closeDebugger?.();
  try {
    let requestedStop = false;
    try {
      await access(stopRequest);
      requestedStop = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await updateOwnedClientRecord(recordPath, process.pid, (record) => {
      const expectedStop = requestedStop || record.status === 'stopping' || exitCode === 0;
      managedStop = expectedStop;
      const final: ClientRecord = {
        ...record,
        status: expectedStop ? 'stopped' : 'crashed',
        stoppedAt: new Date().toISOString()
      };
      final.exitCode = exitCode ?? (expectedStop ? 0 : 1);
      if (failure && !expectedStop) final.error = failure;
      else if (!expectedStop) {
        final.error = {
          name: 'RuntimeExitError',
          code: 'RUNTIME_EXITED',
          message: `Runtime exited unexpectedly with code ${exitCode ?? 'unknown'}`
        };
      }
      delete final.pid;
      delete final.runtimePid;
      return final;
    });
  } catch (error) {
    console.error('Unable to update client status:', error);
  }
}

process.exitCode = exitCode ?? (managedStop ? 0 : 1);
