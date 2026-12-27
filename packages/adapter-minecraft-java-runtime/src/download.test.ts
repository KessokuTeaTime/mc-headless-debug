import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloadIfMissing } from './download.js';

const temporaryDirectories: string[] = [];

async function temporaryPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mchd-download-'));
  temporaryDirectories.push(directory);
  return join(directory, 'installer.jar');
}

async function listen(server: Server): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/installer.jar`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  await promise;
}

async function withServer(
  handler: RequestListener,
  run: (url: string) => Promise<void>
): Promise<void> {
  const server = createServer(handler);
  const url = await listen(server);
  try {
    await run(url);
  } finally {
    await close(server);
  }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

describe('downloadIfMissing', () => {
  it('publishes a completed download without leaving partial files', async () => {
    const path = await temporaryPath();
    const payload = Buffer.from('complete jar');

    await withServer((_request, response) => {
      response.writeHead(200, {
        'content-length': String(payload.byteLength),
        etag: '"version-1"'
      });
      response.end(payload);
    }, async (url) => {
      await downloadIfMissing(url, path, 'test installer');
    });

    expect(await readFile(path)).toEqual(payload);
    expect(await readdir(join(path, '..'))).toEqual(['installer.jar']);
  });

  it('resumes an existing partial file with a verified byte range', async () => {
    const path = await temporaryPath();
    await writeFile(`${path}.part`, 'hello ');
    const requests: Array<{ range: string | undefined }> = [];

    await withServer((request, response) => {
      requests.push({ range: request.headers.range });
      response.writeHead(206, {
        'content-range': 'bytes 6-10/11',
        'content-length': '5',
        etag: '"version-1"'
      });
      response.end('world');
    }, async (url) => {
      await downloadIfMissing(url, path, 'test installer');
    });

    expect(requests).toEqual([{ range: 'bytes=6-' }]);
    expect(await readFile(path, 'utf8')).toBe('hello world');
  });

  it('replaces rather than appends when a server ignores Range', async () => {
    const path = await temporaryPath();
    await writeFile(`${path}.part`, 'stale prefix');
    let requestedRange: string | undefined;

    await withServer((request, response) => {
      requestedRange = request.headers.range;
      response.writeHead(200, { 'content-length': '11' });
      response.end('replacement');
    }, async (url) => {
      await downloadIfMissing(url, path, 'test installer');
    });

    expect(requestedRange).toBe('bytes=12-');
    expect(await readFile(path, 'utf8')).toBe('replacement');
  });

  it('restarts when a range response belongs to a changed resource', async () => {
    const path = await temporaryPath();
    await writeFile(`${path}.part`, 'abc');
    await writeFile(`${path}.part.meta`, JSON.stringify({
      validator: '"old"',
      total: 6
    }));
    const requests: Array<{ range: string | undefined; ifRange: string | undefined }> = [];

    await withServer((request, response) => {
      const ifRange = request.headers['if-range'];
      requests.push({
        range: request.headers.range,
        ifRange: typeof ifRange === 'string' ? ifRange : undefined
      });
      if (requests.length === 1) {
        response.writeHead(206, {
          'content-range': 'bytes 3-5/6',
          'content-length': '3',
          etag: '"new"'
        });
        response.end('xyz');
        return;
      }
      response.writeHead(200, {
        'content-length': '6',
        etag: '"new"'
      });
      response.end('uvwxyz');
    }, async (url) => {
      await downloadIfMissing(url, path, 'test installer');
    });

    expect(requests).toEqual([
      { range: 'bytes=3-', ifRange: '"old"' },
      { range: undefined, ifRange: undefined }
    ]);
    expect(await readFile(path, 'utf8')).toBe('uvwxyz');
  });

  it('promotes a complete partial file after a verified 416 response', async () => {
    const path = await temporaryPath();
    await writeFile(`${path}.part`, 'ready');
    let requests = 0;

    await withServer((_request, response) => {
      requests++;
      response.writeHead(416, { 'content-range': 'bytes */5' });
      response.end();
    }, async (url) => {
      await downloadIfMissing(url, path, 'test installer');
    });

    expect(requests).toBe(1);
    expect(await readFile(path, 'utf8')).toBe('ready');
  });

  it('retries recoverable HTTP failures', async () => {
    const path = await temporaryPath();
    let requests = 0;

    await withServer((_request, response) => {
      requests++;
      if (requests === 1) {
        response.writeHead(503);
        response.end('try again');
        return;
      }
      response.writeHead(200, { 'content-length': '2' });
      response.end('ok');
    }, async (url) => {
      await downloadIfMissing(url, path, 'test installer');
    });

    expect(requests).toBe(2);
    expect(await readFile(path, 'utf8')).toBe('ok');
  });

  it('does not retry protocol errors or permanent HTTP failures', async () => {
    const invalidRangePath = await temporaryPath();
    await writeFile(`${invalidRangePath}.part`, 'abc');
    let invalidRangeRequests = 0;
    await withServer((_request, response) => {
      invalidRangeRequests++;
      response.writeHead(206, {
        'content-range': 'bytes 2-4/5',
        'content-length': '3'
      });
      response.end('cde');
    }, async (url) => {
      await expect(downloadIfMissing(url, invalidRangePath, 'range installer'))
        .rejects.toThrow('invalid Content-Range for offset 3');
    });
    expect(invalidRangeRequests).toBe(1);

    const missingPath = await temporaryPath();
    let missingRequests = 0;
    await withServer((_request, response) => {
      missingRequests++;
      response.writeHead(404);
      response.end('not found');
    }, async (url) => {
      await expect(downloadIfMissing(url, missingPath, 'missing installer'))
        .rejects.toThrow('Could not download missing installer: HTTP 404');
    });
    expect(missingRequests).toBe(1);
  });

  it('cancels an in-flight body without retrying or publishing it', async () => {
    const path = await temporaryPath();
    const bodyStarted = Promise.withResolvers<void>();
    let requests = 0;

    await withServer((_request, response) => {
      requests++;
      response.writeHead(200, { 'content-length': '6' });
      response.write('abc');
      bodyStarted.resolve();
    }, async (url) => {
      const controller = new AbortController();
      const reason = new Error('cancelled by test');
      const download = downloadIfMissing(url, path, 'test installer', controller.signal);
      await bodyStarted.promise;
      controller.abort(reason);
      await expect(download).rejects.toBe(reason);
    });

    expect(requests).toBe(1);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns without making a request when the destination exists', async () => {
    const path = await temporaryPath();
    await writeFile(path, 'existing');
    let requests = 0;

    await withServer((_request, response) => {
      requests++;
      response.writeHead(500);
      response.end();
    }, async (url) => {
      await downloadIfMissing(url, path, 'test installer');
    });

    expect(requests).toBe(0);
    expect(await readFile(path, 'utf8')).toBe('existing');
  });
});
