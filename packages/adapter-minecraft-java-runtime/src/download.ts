import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);
class Interrupted extends Error {}

async function size(path: string) {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 0;
  }
}

async function transfer(url: string, part: string, metadata: string, signal?: AbortSignal) {
  let offset = await size(part);
  const headers = new Headers({ 'accept-encoding': 'identity' });
  let previous: { validator?: string; total?: number } = {};
  if (offset > 0) {
    headers.set('range', `bytes=${offset}-`);
    try {
      previous = JSON.parse(await readFile(metadata, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (previous.validator) headers.set('if-range', previous.validator);
  }

  // Large jars on a slow link must keep making progress, not finish in 60s.
  const stall = new AbortController();
  const timer = setTimeout(() => stall.abort(new Interrupted('download stalled')), 60_000);
  const combined = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
  let response: Response | undefined;
  try {
    response = await fetch(url, { headers, signal: combined }).catch(error => {
      throw new Interrupted(error.message, { cause: error });
    });
    const range = response.headers.get('content-range');
    const etag = response.headers.get('etag');
    const validator = etag && !etag.startsWith('W/') ? etag : response.headers.get('last-modified') ?? undefined;
    const changed = previous.validator && validator && previous.validator !== validator;
    if (response.status === 416 && offset > 0) {
      const total = Number(range?.match(/^bytes \*\/(\d+)$/)?.[1]);
      if (!Number.isSafeInteger(total)) throw new Error('invalid Content-Range for HTTP 416');
      if (!changed && total === offset && (previous.total ?? total) === total) return;
      await rm(part);
      throw new Interrupted('resource changed while resuming');
    }
    if (RETRYABLE.has(response.status)) throw new Interrupted(`HTTP ${response.status}`);
    if (![200, 206].includes(response.status) || !response.body) throw new Error(`HTTP ${response.status}`);

    const length = response.headers.get('content-length');
    let total = length === null ? undefined : Number(length);
    if (total !== undefined && (!Number.isSafeInteger(total) || total <= 0)) {
      throw new Error('invalid Content-Length');
    }
    if (response.status === 206) {
      const match = range?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      const end = Number(match?.[2]);
      const full = Number(match?.[3]);
      if (Number(match?.[1]) !== offset || !Number.isSafeInteger(full) || end < offset || end >= full) {
        throw new Error(`invalid Content-Range for offset ${offset}`);
      }
      if (total !== undefined && total !== end + 1 - offset) throw new Error('Content-Length does not match Content-Range');
      if (changed || (previous.total ?? full) !== full) {
        await rm(part);
        throw new Interrupted('resource changed while resuming');
      }
      total = full;
    } else {
      // The origin ignored Range, or If-Range selected a new representation.
      offset = 0;
    }

    const file = await open(part, offset ? 'a' : 'w');
    const reader = response.body.getReader();
    try {
      await writeFile(`${metadata}.tmp`, JSON.stringify({ validator, total }));
      await rename(`${metadata}.tmp`, metadata);
      for (;;) {
        timer.refresh();
        const chunk = await reader.read().catch(error => {
          throw new Interrupted(error.message, { cause: error });
        });
        if (chunk.done) break;
        offset += chunk.value.byteLength;
        if (total !== undefined && offset > total) throw new Error('response exceeds declared size');
        await file.writeFile(chunk.value);
      }
    } finally {
      reader.releaseLock();
      await file.close();
    }
    if (!offset || (total !== undefined && offset !== total)) throw new Interrupted('incomplete download');
  } finally {
    clearTimeout(timer);
    if (response?.body && !response.bodyUsed) await response.body.cancel();
    stall.abort();
  }
}

export async function downloadIfMissing(url: string, path: string, name: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (await size(path)) return;
  if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Expected an HTTP(S) download');
  const part = `${path}.part`;
  const metadata = `${part}.meta`;
  for (let attempt = 1; ; attempt++) {
    try {
      await transfer(url, part, metadata, signal);
      signal?.throwIfAborted();
      await rename(part, path);
      await rm(metadata, { force: true });
      return;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof Interrupted) || attempt === 5) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not download ${name}: ${message}`, { cause: error });
      }
      await delay(attempt * 200, undefined, { signal });
    }
  }
}
