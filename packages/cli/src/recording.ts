import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scenarioSchema, type RpcMethod, type Scenario, type ScenarioCallStep } from '@mc-headless-debug/protocol';
import { stringify } from 'yaml';
import { readProjectConfig } from './config.js';
import { ACTION_METHOD } from './ownership.js';
import { runScenarioFile } from './scenario-runner.js';
import type { TargetOptions } from './target.js';
import type { TimelineDestination } from './timeline.js';

const STATE_FILE = '.recording.json';
const LOCK_RETRY_MS = 10;
const PROBE_METHOD = /^(?:gui\.(?:inspect|observe)|runtime\.status|execution\.(?:status|changes)|wait\.)/;
const SENSITIVE_KEY = /(?:authorization|cookie|password|secret|token|api[_-]?key)/i;
const SECRET_VALUE = /(?:bearer\s+\S+|\b[0-9a-f]{64}\b)/i;

type Selector = { text: string } | { slot: number };
interface RecordingState {
  schemaVersion: 1;
  session: string;
  startedAt: string;
  active: boolean;
  steps: ScenarioCallStep[];
  selectors: Record<string, Record<string, Selector>>;
  bounds?: Record<string, { slot: number; x: number; y: number; width: number; height: number }[]>;
  ticks: Record<string, number>;
}

function sessionDirectory(destination: TimelineDestination): string | undefined {
  return destination.session === undefined ? undefined : dirname(destination.artifacts);
}


async function atomicWrite(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function locked<T>(path: string, action: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try { await mkdir(lock); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error(`Recording lock timed out: ${lock}`);
      await delay(LOCK_RETRY_MS);
    }
  }
  try { return await action(); }
  finally { await rm(lock, { recursive: true, force: true }); }
}

async function readState(path: string): Promise<RecordingState | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as RecordingState; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function containsSecret(value: unknown): boolean {
  if (typeof value === 'string') return SECRET_VALUE.test(value);
  if (Array.isArray(value)) return value.some(containsSecret);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, child]) => SENSITIVE_KEY.test(key) || containsSecret(child));
}

function clock(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const source = value as Record<string, unknown>;
  if (typeof source.tick === 'number' && Number.isFinite(source.tick)) return source.tick;
  return clock(source.lifecycle);
}

function rememberSelectors(state: RecordingState, key: string, result: unknown): void {
  const selectors: Record<string, Selector> = Object.create(null);
  state.selectors[key] = selectors;
  state.bounds ??= {};
  const bounds: NonNullable<RecordingState['bounds']>[string] = [];
  state.bounds[key] = bounds;
  if (typeof result !== 'object' || result === null) return;
  const root = result as Record<string, unknown>;
  const gui = typeof root.gui === 'object' && root.gui !== null ? root.gui as Record<string, unknown> : root;
  const widgets = Array.isArray(gui.widgets) ? gui.widgets : [];
  const visibleMessages = new Map<string, number>();
  for (const value of widgets) {
    if (typeof value !== 'object' || value === null) continue;
    const item = value as Record<string, unknown>;
    if (typeof item.message === 'string' && item.message.length > 0 &&
        item.visible !== false && item.active !== false) {
      visibleMessages.set(item.message, (visibleMessages.get(item.message) ?? 0) + 1);
    }
  }
  for (const [kind, values] of [['widgets', widgets], ['slots', gui.slots]] as const) {
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (typeof value !== 'object' || value === null) continue;
      const item = value as Record<string, unknown>;
      if (typeof item.ref !== 'string' || item.visible === false || item.active === false) continue;
      if (kind === 'slots' && typeof item.index === 'number') {
        selectors[item.ref] = { slot: item.index };
        const { x, y, width, height } = item;
        if (typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number') {
          bounds.push({ slot: item.index, x, y, width, height });
        }
      } else if (typeof item.message === 'string' && visibleMessages.get(item.message) === 1) {
        selectors[item.ref] = { text: item.message };
      }
    }
  }
}

/** Called by RpcClient only after a successful managed RPC response. */
export async function recordSuccessfulRpc(
  destination: TimelineDestination,
  method: RpcMethod,
  params: Record<string, unknown>,
  result: unknown
): Promise<void> {
  const directory = sessionDirectory(destination);
  if (directory === undefined) return;
  const path = join(directory, STATE_FILE);
  if (!(await readState(path))?.active) return;
  const key = `target:${destination.target}`;
  await locked(path, async () => {
    const state = await readState(path);
    if (state?.active !== true) return;
    if (method === 'gui.inspect' || method === 'gui.observe') {
      rememberSelectors(state, key, result);
      const observed = clock(result);
      if (observed !== undefined) state.ticks[key] = observed;
      await atomicWrite(path, state);
      return;
    }
    if (PROBE_METHOD.test(method) || !ACTION_METHOD.test(method) || containsSecret(params)) return;
    const withParams = structuredClone(params);
    const ref = typeof withParams.ref === 'string' ? withParams.ref : undefined;
    if (ref !== undefined) {
      const selector = state.selectors[key]?.[ref];
      if (selector === undefined) return;
      delete withParams.ref;
      Object.assign(withParams, selector);
    } else if (method === 'gui.click' || method === 'gui.hover') {
      const { x, y } = withParams;
      if (typeof x === 'number' && typeof y === 'number') {
        const hits = state.bounds?.[key]?.filter(b => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height);
        if (hits?.length === 1) {
          delete withParams.x;
          delete withParams.y;
          withParams.slot = hits[0]!.slot;
        }
      }
    }
    if (method !== 'gui.hover' && state.bounds) delete state.bounds[key];
    const previous = state.ticks[key];
    const nextTick = clock(result);
    if (!method.startsWith('execution.') && method !== 'server.command' && nextTick !== undefined && previous !== undefined && nextTick > previous) {
      state.steps.push({
        ...(destination.target === undefined ? {} : { target: destination.target }),
        call: 'wait.ticks', with: { ticks: nextTick - previous }, timeoutMs: 30_000
      });
    }
    state.steps.push({
      ...(destination.target === undefined ? {} : { target: destination.target }),
      call: method,
      with: withParams,
      timeoutMs: method === 'clock.capture' ? 300_000 : 30_000
    });
    if (nextTick !== undefined) state.ticks[key] = nextTick;
    await atomicWrite(path, state);
  });
}

function scenarioFrom(state: RecordingState): Scenario {
  return scenarioSchema.parse({
    schemaVersion: 1,
    name: `recording-${state.session}`,
    steps: state.steps
  });
}

function checkedSession(session: string | undefined): string {
  if (!session || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(session) || session === '.' || session === '..') {
    throw new Error('Recording requires a managed session');
  }
  return session;
}

export async function recording(
  options: TargetOptions,
  action: 'start' | 'stop' | 'export' | 'replay',
  output?: string
): Promise<Record<string, unknown>> {
  const session = checkedSession(options.session);
  const project = await readProjectConfig(options.config);
  const directory = join(project.artifacts, 'sessions', session);
  const path = join(directory, STATE_FILE);

  if (action === 'start') {
    await mkdir(directory, { recursive: true });
    return locked(path, async () => {
      const existing = await readState(path);
      if (existing?.active) throw new Error(`Recording is already active for session ${session}`);
      const state: RecordingState = {
        schemaVersion: 1, session, startedAt: new Date().toISOString(), active: true,
        steps: [], selectors: {}, ticks: {}
      };
      await atomicWrite(path, state);
      return { session, recording: true, startedAt: state.startedAt };
    });
  }

  await mkdir(directory, { recursive: true });
  const state = await locked(path, async () => {
    const value = await readState(path);
    if (value === undefined) throw new Error(`No recording exists for session ${session}`);
    if (action === 'stop') {
      if (!value.active) throw new Error(`Recording is not active for session ${session}`);
      value.active = false;
      await atomicWrite(path, value);
    } else if (action === 'replay' && value.active) {
      throw new Error(`Stop recording before replaying session ${session}`);
    }
    return value;
  });

  if (action === 'stop') return { session, recording: false, steps: state.steps.length };
  const scenario = scenarioFrom(state);
  const destination = resolve(output ?? join(directory, `${scenario.name}.yaml`));
  await mkdir(dirname(destination), { recursive: true });
  const file = await open(destination, 'w', 0o600);
  try { await file.writeFile(stringify(scenario)); }
  finally { await file.close(); }
  if (action === 'export') return { session, output: destination, steps: state.steps.length };
  await runScenarioFile(destination, { config: options.config, session }, () => {});
  return { session, replayed: true, file: basename(destination), steps: state.steps.length };
}
