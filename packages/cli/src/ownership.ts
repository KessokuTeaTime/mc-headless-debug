import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Endpoint, RpcMethod } from '@mc-headless-debug/protocol';
import { RpcClient } from './rpc-client.js';
import { assertLease } from './service-lease.js';

export type InputOwnerState = 'agent' | 'human' | 'refresh';

const LEASE_MS = 5_000;
const LOCK_STALE_MS = 30_000;
export const ACTION_METHOD = /^(?:gui\.(?:click|slot|hover|scale|open|key|type)|input\.(?:dispatch|burst)|clock\.(?:freeze|advance|rate|break|clear|resume|capture)|window\.resize|chat\.send|player\.(?:configure|input|useBlock)|server\.command|command\.execute|entity\.(?:spawn|remove|configure)|execution\.(?:pause|resume|step|break|clear)|world\.(?:create|open|leave|checkpoint|configure|publish)|resources\.reload)$/;

type ReleaseEvent =
  | { type: 'key'; key: number; scancode: number; action: 'release'; modifiers: number; delayTicks: number }
  | { type: 'mouseButton'; button: number; action: 'release'; modifiers: number; delayTicks: number };

interface OwnershipFile {
  owner?: string;
  expiresAt?: number;
  refresh: boolean;
  keys: number[];
  buttons: number[];
}

const emptyState = (): OwnershipFile => ({ refresh: false, keys: [], buttons: [] });
const statePath = (endpoint: Endpoint) => `${endpoint.tokenFile}.ownership.json`;

async function readState(endpoint: Endpoint): Promise<OwnershipFile> {
  try {
    const parsed = JSON.parse(await readFile(statePath(endpoint), 'utf8')) as Partial<OwnershipFile>;
    return {
      ...(typeof parsed.owner === 'string' ? { owner: parsed.owner } : {}),
      ...(typeof parsed.expiresAt === 'number' ? { expiresAt: parsed.expiresAt } : {}),
      refresh: parsed.refresh === true,
      keys: Array.isArray(parsed.keys) ? parsed.keys.filter(Number.isInteger) : [],
      buttons: Array.isArray(parsed.buttons) ? parsed.buttons.filter(Number.isInteger) : []
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
    throw error;
  }
}

async function writeState(endpoint: Endpoint, state: OwnershipFile): Promise<void> {
  const path = statePath(endpoint);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function locked<T>(endpoint: Endpoint, action: () => Promise<T>): Promise<T> {
  const lock = `${statePath(endpoint)}.lock`;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try { await mkdir(lock); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - (await stat(lock)).mtimeMs > LOCK_STALE_MS) {
          await rm(lock, { recursive: true, force: true });
          continue;
        }
      } catch (nested) {
        if ((nested as NodeJS.ErrnoException).code !== 'ENOENT') throw nested;
      }
      if (Date.now() >= deadline) throw new Error(`Input ownership lock timed out: ${lock}`);
      await delay(10);
    }
  }
  try { return await action(); }
  finally { await rm(lock, { recursive: true, force: true }); }
}

function releases(state: OwnershipFile): ReleaseEvent[] {
  return [
    ...state.keys.map(key => ({ type: 'key' as const, key, scancode: 0, action: 'release' as const, modifiers: 0, delayTicks: 0 })),
    ...state.buttons.map(button => ({ type: 'mouseButton' as const, button, action: 'release' as const, modifiers: 0, delayTicks: 0 }))
  ];
}

async function expire(endpoint: Endpoint): Promise<{ owner: string; events: ReleaseEvent[] } | undefined> {
  return locked(endpoint, async () => {
    const state = await readState(endpoint);
    if (state.owner === undefined || (state.expiresAt ?? 0) > Date.now()) return undefined;
    const expired = { owner: state.owner, events: releases(state) };
    await writeState(endpoint, { ...emptyState(), refresh: true });
    return expired;
  });
}

async function releaseEvents(endpoint: Endpoint, owner: string, events: ReleaseEvent[]): Promise<void> {
  if (events.length === 0) return;
  const token = (await readFile(endpoint.tokenFile, 'utf8')).trim();
  await new RpcClient(endpoint, token, owner, true).call('input.dispatch', { events });
}

async function expireAndRelease(endpoint: Endpoint): Promise<void> {
  const expired = await expire(endpoint);
  if (expired !== undefined) await releaseEvents(endpoint, expired.owner, expired.events);
}

export async function ownerState(endpoint: Endpoint): Promise<InputOwnerState> {
  await expireAndRelease(endpoint);
  const state = await locked(endpoint, () => readState(endpoint));
  return state.owner !== undefined ? 'human' : state.refresh ? 'refresh' : 'agent';
}

export async function takeInput(endpoint: Endpoint, owner: string): Promise<void> {
  if (owner.length === 0) throw new Error('Input owner must not be empty');
  await expireAndRelease(endpoint);
  await locked(endpoint, async () => {
    const state = await readState(endpoint);
    if (state.owner !== undefined && state.owner !== owner) throw new Error('Input is already controlled by another owner');
    await writeState(endpoint, { ...state, owner, expiresAt: Date.now() + LEASE_MS });
  });
}

export async function releaseInput(endpoint: Endpoint, owner: string): Promise<void> {
  let events: ReleaseEvent[] = [];
  await locked(endpoint, async () => {
    const state = await readState(endpoint);
    if (state.owner === undefined) return;
    if (state.owner !== owner) throw new Error('Input is controlled by another owner');
    events = releases(state);
    await writeState(endpoint, { ...emptyState(), refresh: true });
  });
  await releaseEvents(endpoint, owner, events);
}

export async function heartbeat(endpoint: Endpoint, owner: string): Promise<void> {
  await locked(endpoint, async () => {
    const state = await readState(endpoint);
    if (state.owner !== owner || (state.expiresAt ?? 0) <= Date.now()) throw new Error('Input ownership lease has expired');
    await writeState(endpoint, { ...state, expiresAt: Date.now() + LEASE_MS });
  });
}

function updateHeld(state: OwnershipFile, events: unknown[]): void {
  for (const value of events) {
    if (typeof value !== 'object' || value === null) continue;
    const event = value as Record<string, unknown>;
    const collection = event.type === 'key' ? state.keys : event.type === 'mouseButton' ? state.buttons : undefined;
    const code = event.type === 'key' ? event.key : event.button;
    if (collection === undefined || !Number.isInteger(code)) continue;
    const index = collection.indexOf(code as number);
    if (event.action === 'release') {
      if (index >= 0) collection.splice(index, 1);
    } else if (event.action === 'press' && index < 0) collection.push(code as number);
  }
}

export async function humanInput(endpoint: Endpoint, owner: string, events: unknown[]): Promise<unknown> {
  await heartbeat(endpoint, owner);
  const client = await RpcClient.fromEndpoint(endpoint, owner);
  const result = await client.call('input.dispatch', { events });
  await locked(endpoint, async () => {
    const state = await readState(endpoint);
    if (state.owner !== owner) return;
    updateHeld(state, events);
    state.expiresAt = Date.now() + LEASE_MS;
    await writeState(endpoint, state);
  });
  return result;
}

/** RpcClient hook: reject managed automation actions while human input is owned or stale. */
export async function authorizeManagedRpc(endpoint: Endpoint, method: RpcMethod, owner?: string): Promise<void> {
  if (!owner && (ACTION_METHOD.test(method) || [
    'runtime.stop', 'execution.trace', 'network.configure', 'network.reset', 'audio.start', 'audio.stop', 'audio.record'
  ].includes(method))) await assertLease(dirname(endpoint.tokenFile));
  await expireAndRelease(endpoint);
  const state = await locked(endpoint, () => readState(endpoint));
  if (owner !== undefined) {
    if (state.owner !== owner) throw new Error('Input ownership lease is not held by this owner');
    return;
  }
  if (!ACTION_METHOD.test(method)) return;
  if (state.owner !== undefined) throw new Error('Input is currently controlled by a human');
  if (state.refresh) throw new Error('Observe a fresh GUI frame before sending automation input');
}

/** RpcClient hook: only a successful managed observation clears the post-takeover barrier. */
export async function completeManagedRpc(endpoint: Endpoint, method: RpcMethod, owner?: string): Promise<void> {
  if (method !== 'gui.observe' || owner !== undefined) return;
  await locked(endpoint, async () => {
    const state = await readState(endpoint);
    if (state.owner === undefined && state.refresh) await writeState(endpoint, { ...state, refresh: false });
  });
}
