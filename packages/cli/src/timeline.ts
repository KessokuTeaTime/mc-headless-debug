import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  open,
  opendir,
  readFile
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Endpoint, RpcMethod } from '@mc-headless-debug/protocol';
import { readProjectConfig } from './config.js';
import type { TargetOptions } from './target.js';

const TIMELINE_FILE = 'timeline.ndjson';
const MAX_PAYLOAD_BYTES = 8 * 1024;
const MAX_RECORD_BYTES = 24 * 1024;
const MAX_QUERY_RECORDS = 1_000;
const MAX_DEPTH = 8;
const MAX_COLLECTION_ITEMS = 100;
const MAX_STRING_LENGTH = 4_096;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SENSITIVE_KEY = /(authorization|cookie|password|secret|token|api[_-]?key)/i;
const TOKEN_VALUE = /^(?:bearer\s+\S+|[0-9a-f]{64})$/i;
const TOKEN_FRAGMENT = /\b[0-9a-f]{64}\b/gi;
const BEARER_FRAGMENT = /bearer\s+\S+/gi;
const DEDUPLICATED_STATUS_METHODS: Record<string, true> = {
  'runtime.status': true,
  'execution.status': true
};

export interface TimelineError {
  name: string;
  message: string;
  code?: string | number;
  data?: unknown;
}

export interface TimelineRecord {
  schemaVersion: 1;
  id: string;
  recordedAt: string;
  startedAt?: string;
  durationMs?: number;
  session?: string;
  target?: string;
  method: string;
  status: 'ok' | 'error';
  params?: unknown;
  result?: unknown;
  error?: TimelineError;
  tick?: number;
  frame?: number;
  ticksPaused?: boolean;
  framesPaused?: boolean;
  breakpoint?: unknown;
  hit?: unknown;
}

export interface TimelineRecordInput {
  method: RpcMethod | string;
  status?: 'ok' | 'error';
  recordedAt?: string;
  startedAt?: string;
  durationMs?: number;
  session?: string;
  target?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface TimelineDestination {
  artifacts: string;
  session?: string;
  target?: string;
}

/**
 * Append one event to an instance artifact timeline. This is also the hook for
 * events, such as automatic breakpoint hits, which do not originate in an RPC
 * response.
 */
export async function appendTimelineRecord(
  artifacts: string,
  input: TimelineRecordInput
): Promise<TimelineRecord | undefined> {
  const record = createRecord(input);
  const path = join(artifacts, TIMELINE_FILE);

  if (Object.hasOwn(DEDUPLICATED_STATUS_METHODS, input.method) && input.status !== 'error') {
    const previous = (await readTimelineFile(path, 4)).findLast(
      candidate => candidate.method === input.method && candidate.status === 'ok'
    );
    if (previous && sameHealthState(previous, record)) return undefined;
  }

  await mkdir(artifacts, { recursive: true });
  let line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line) > MAX_RECORD_BYTES) {
    const compact = createRecord({
      ...input,
      params: payloadSummary(input.params),
      result: payloadSummary(input.result),
      error: input.error === undefined ? undefined : payloadSummary(input.error)
    });
    line = `${JSON.stringify(compact)}\n`;
    if (Buffer.byteLength(line) > MAX_RECORD_BYTES) {
      throw new Error('Timeline record exceeds 24 KiB');
    }
    await appendFile(path, line, { encoding: 'utf8', mode: 0o600 });
    return compact;
  }
  await appendFile(path, line, { encoding: 'utf8', mode: 0o600 });
  return record;
}

export async function recordRpcTimeline(
  destination: TimelineDestination,
  method: RpcMethod,
  params: Record<string, unknown>,
  startedAt: string,
  durationMs: number,
  outcome: { result: unknown } | { error: unknown }
): Promise<void> {
  await appendTimelineRecord(destination.artifacts, {
    method,
    startedAt,
    durationMs,
    ...(destination.session === undefined ? {} : { session: destination.session }),
    ...(destination.target === undefined ? {} : { target: destination.target }),
    params,
    ...('error' in outcome
      ? { status: 'error' as const, error: outcome.error }
      : { status: 'ok' as const, result: outcome.result })
  });
}

export async function resolveTimelineDestination(
  endpoint: Endpoint
): Promise<TimelineDestination | undefined> {
  const targetDirectory = dirname(endpoint.tokenFile);
  const sessionDirectory = dirname(targetDirectory);
  const sessionsDirectory = dirname(sessionDirectory);
  if (basename(sessionsDirectory) !== 'sessions') return undefined;

  try {
    const value = JSON.parse(await readFile(join(targetDirectory, 'config.json'), 'utf8')) as {
      artifacts?: unknown;
      endpoint?: { host?: unknown; port?: unknown; tokenFile?: unknown };
    };
    if (typeof value.artifacts !== 'string' || !isAbsolute(value.artifacts) ||
        value.endpoint?.host !== endpoint.host || value.endpoint.port !== endpoint.port ||
        value.endpoint.tokenFile !== endpoint.tokenFile) {
      return undefined;
    }
    return {
      artifacts: value.artifacts,
      session: basename(sessionDirectory),
      target: basename(targetDirectory)
    };
  } catch {
    return undefined;
  }
}

export async function readTimeline(
  options: TargetOptions,
  limit = 100
): Promise<TimelineRecord[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_QUERY_RECORDS) {
    throw new Error(`Timeline limit must be an integer from 1 to ${MAX_QUERY_RECORDS}`);
  }
  if (options.target !== undefined && options.session === undefined) {
    throw new Error('Specify a session when selecting a timeline target');
  }
  const config = await readProjectConfig(options.config);
  if (options.session === undefined) {
    return readTimelineFile(join(config.artifacts, TIMELINE_FILE), limit);
  }

  const session = checkedName(options.session, 'session');
  const sessionArtifacts = join(config.artifacts, 'sessions', session);
  if (options.target !== undefined) {
    return readTimelineFile(
      join(sessionArtifacts, checkedName(options.target, 'target'), TIMELINE_FILE),
      limit
    );
  }

  let records: TimelineRecord[] = [];
  try {
    const directory = await opendir(sessionArtifacts);
    for await (const entry of directory) {
      if (!entry.isDirectory() || !NAME.test(entry.name) || entry.name === '.' || entry.name === '..') continue;
      records.push(...await readTimelineFile(join(sessionArtifacts, entry.name, TIMELINE_FILE), limit));
      if (records.length > limit) records = chronological(records).slice(-limit);
    }
  } catch (error) {
    if (!isFileNotFound(error)) throw error;
  }
  return chronological(records).slice(-limit);
}

function createRecord(input: TimelineRecordInput): TimelineRecord {
  const recordedAt = validTimestamp(input.recordedAt) ?? new Date().toISOString();
  const startedAt = validTimestamp(input.startedAt);
  const result = input.result === undefined ? undefined : boundedPayload(input.result);
  const error = input.error === undefined ? undefined : normalizedError(input.error);
  const clocks = extractClocks(input.result);
  return {
    schemaVersion: 1,
    id: randomUUID(),
    recordedAt,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(input.durationMs === undefined ? {} : { durationMs: finiteNonnegative(input.durationMs) }),
    ...(input.session === undefined ? {} : { session: checkedName(input.session, 'session') }),
    ...(input.target === undefined ? {} : { target: checkedName(input.target, 'target') }),
    method: boundedString(input.method),
    status: input.status ?? (error === undefined ? 'ok' : 'error'),
    ...(input.params === undefined ? {} : { params: boundedPayload(input.params) }),
    ...(result === undefined ? {} : { result }),
    ...(error === undefined ? {} : { error }),
    ...clocks
  };
}

function extractClocks(value: unknown): Pick<
  TimelineRecord,
  'tick' | 'frame' | 'ticksPaused' | 'framesPaused' | 'breakpoint' | 'hit'
> {
  if (!isObject(value)) return {};
  const lifecycle = isObject(value.lifecycle) ? value.lifecycle : undefined;
  const lifecycleExecution = isObject(lifecycle?.execution) ? lifecycle.execution : undefined;
  const execution = isObject(value.execution) ? value.execution : undefined;
  const source = { ...lifecycle, ...lifecycleExecution, ...execution, ...value };
  const hit = isObject(source.hit) ? source.hit : undefined;
  const tick = source.tick ?? hit?.tick;
  const frame = source.frame ?? hit?.frame;
  return {
    ...(typeof tick === 'number' && Number.isFinite(tick) ? { tick } : {}),
    ...(typeof frame === 'number' && Number.isFinite(frame) ? { frame } : {}),
    ...(typeof source.ticksPaused === 'boolean' ? { ticksPaused: source.ticksPaused } : {}),
    ...(typeof source.framesPaused === 'boolean' ? { framesPaused: source.framesPaused } : {}),
    ...(source.breakpoint === undefined ? {} : { breakpoint: boundedPayload(source.breakpoint) }),
    ...(source.hit === undefined ? {} : { hit: boundedPayload(source.hit) })
  };
}

function boundedPayload(value: unknown): unknown {
  const seen = new WeakSet<object>();
  const sanitize = (current: unknown, depth: number, key?: string): unknown => {
    if (key !== undefined && SENSITIVE_KEY.test(key)) return '[redacted]';
    if (typeof current === 'string') {
      if (TOKEN_VALUE.test(current)) return '[redacted]';
      return boundedString(current);
    }
    if (current === null || typeof current === 'boolean' || typeof current === 'number') return current;
    if (typeof current === 'bigint') return current.toString();
    if (current === undefined) return '[undefined]';
    if (typeof current !== 'object') return String(current);
    if (depth >= MAX_DEPTH) return '[max-depth]';
    if (seen.has(current)) return '[circular]';
    seen.add(current);
    if (Array.isArray(current)) {
      const values = current.slice(0, MAX_COLLECTION_ITEMS).map(item => sanitize(item, depth + 1));
      if (current.length > MAX_COLLECTION_ITEMS) values.push(`[${current.length - MAX_COLLECTION_ITEMS} more]`);
      return values;
    }
    const entries = Object.entries(current).slice(0, MAX_COLLECTION_ITEMS);
    const object: Record<string, unknown> = {};
    for (const [childKey, child] of entries) object[childKey] = sanitize(child, depth + 1, childKey);
    if (Object.keys(current).length > MAX_COLLECTION_ITEMS) object['[truncated]'] = true;
    return object;
  };

  const sanitized = sanitize(value, 0);
  const byteLength = Buffer.byteLength(JSON.stringify(sanitized));
  if (byteLength <= MAX_PAYLOAD_BYTES) return sanitized;
  const screenshot = isObject(sanitized) && isObject(sanitized.screenshot) && typeof sanitized.screenshot.path === 'string'
    ? { path: sanitized.screenshot.path } : undefined;
  return { truncated: true, byteLength, screenshot };
}

function normalizedError(error: unknown): TimelineError {
  if (error instanceof Error) {
    const code = 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
      ? error.code
      : undefined;
    const data = 'data' in error ? boundedPayload(error.data) : undefined;
    return {
      name: boundedString(error.name),
      message: boundedString(error.message),
      ...(code === undefined ? {} : { code }),
      ...(data === undefined ? {} : { data })
    };
  }
  if (isObject(error)) {
    const name = typeof error.name === 'string' ? error.name : 'Error';
    const message = typeof error.message === 'string' ? error.message : String(boundedPayload(error));
    const code = typeof error.code === 'string' || typeof error.code === 'number' ? error.code : undefined;
    return {
      name: boundedString(name),
      message: boundedString(message),
      ...(code === undefined ? {} : { code }),
      ...(!Object.hasOwn(error, 'data') ? {} : { data: boundedPayload(error.data) })
    };
  }
  return { name: 'Error', message: boundedString(String(error)) };
}

function payloadSummary(value: unknown): unknown {
  if (value === undefined) return undefined;
  let byteLength: number | undefined;
  try { byteLength = Buffer.byteLength(JSON.stringify(value)); } catch { /* non-JSON value */ }
  return { truncated: true, ...(byteLength === undefined ? {} : { byteLength }) };
}

function sameHealthState(left: TimelineRecord, right: TimelineRecord): boolean {
  return JSON.stringify([left.params, left.result]) === JSON.stringify([right.params, right.result]);
}

async function readTimelineFile(path: string, limit: number): Promise<TimelineRecord[]> {
  let file;
  try {
    file = await open(path, 'r');
  } catch (error) {
    if (isFileNotFound(error)) return [];
    throw error;
  }
  try {
    const size = (await file.stat()).size;
    if (size === 0) return [];
    const maxBytes = Math.min(size, MAX_RECORD_BYTES * (limit + 1));
    const start = size - maxBytes;
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await file.read(buffer, 0, maxBytes, start);
    let text = buffer.toString('utf8', 0, bytesRead);
    if (start > 0) {
      const newline = text.indexOf('\n');
      if (newline < 0) return [];
      text = text.slice(newline + 1);
    }
    const records: TimelineRecord[] = [];
    const lines = text.split('\n');
    for (let index = lines.length - 1; index >= 0 && records.length < limit; index--) {
      const line = lines[index];
      if (!line || Buffer.byteLength(line) > MAX_RECORD_BYTES) continue;
      try {
        const value: unknown = JSON.parse(line);
        if (isTimelineRecord(value)) records.push(value);
      } catch { /* ignore an incomplete concurrent append or damaged line */ }
    }
    return chronological(records.reverse());
  } finally {
    await file.close();
  }
}

function chronological(records: TimelineRecord[]): TimelineRecord[] {
  return records.sort((left, right) => left.recordedAt.localeCompare(right.recordedAt));
}

function isTimelineRecord(value: unknown): value is TimelineRecord {
  return isObject(value) && value.schemaVersion === 1 && typeof value.id === 'string' &&
    typeof value.recordedAt === 'string' && typeof value.method === 'string' &&
    (value.status === 'ok' || value.status === 'error');
}

function checkedName(value: string, kind: string): string {
  if (!NAME.test(value) || value === '.' || value === '..') throw new Error(`Invalid ${kind} name: ${value}`);
  return value;
}

function validTimestamp(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const milliseconds = Date.parse(value);
  return Number.isNaN(milliseconds) ? undefined : new Date(milliseconds).toISOString();
}

function finiteNonnegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new Error('Timeline duration must be a finite nonnegative number');
  return value;
}

function boundedString(value: string): string {
  const redacted = value
    .replace(BEARER_FRAGMENT, '[redacted]')
    .replace(TOKEN_FRAGMENT, '[redacted]');
  return redacted.length > MAX_STRING_LENGTH
    ? `${redacted.slice(0, MAX_STRING_LENGTH)}…[truncated]`
    : redacted;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFileNotFound(error: unknown): boolean {
  return isObject(error) && error.code === 'ENOENT';
}
