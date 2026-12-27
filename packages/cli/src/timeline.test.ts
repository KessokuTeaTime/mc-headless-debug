import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendTimelineRecord, readTimeline } from './timeline.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(
    directory => rm(directory, { recursive: true, force: true })
  ));
});

describe('timeline artifacts', () => {
  it('retains bounded, redacted execution state and skips unchanged status probes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mchd-timeline-'));
    directories.push(root);
    const config = join(root, 'mchd.config.yaml');
    await writeFile(config, JSON.stringify({
      schemaVersion: 1,
      projectRoot: '.',
      artifacts: 'artifacts',
      runtime: { adapter: 'test/client' },
      endpoint: { port: 25571 }
    }));
    const artifacts = join(root, 'artifacts', 'sessions', 'demo', 'alice');
    const token = 'a'.repeat(64);
    const state = {
      lifecycle: {
        tick: 41,
        frame: 72,
        execution: {
          ticksPaused: true,
          framesPaused: false,
          hit: { field: 'health', op: '<=', value: 5, actual: 4, tick: 41, frame: 72, timeMs: 3 }
        }
      }
    };

    const first = await appendTimelineRecord(artifacts, {
      method: 'execution.status',
      session: 'demo',
      target: 'alice',
      params: { accessToken: token },
      result: state
    });
    const duplicate = await appendTimelineRecord(artifacts, {
      method: 'execution.status',
      session: 'demo',
      target: 'alice',
      params: { accessToken: token },
      result: state
    });
    await Promise.all(Array.from({ length: 20 }, (_, index) => appendTimelineRecord(artifacts, {
      method: 'gui.inspect',
      session: 'demo',
      target: 'alice',
      result: { lifecycle: { tick: 42 + index, frame: 73 + index }, widgets: [] }
    })));
    await appendTimelineRecord(join(root, 'artifacts', 'sessions', 'demo', 'server'), {
      method: 'server.command',
      session: 'demo',
      target: 'server',
      params: { command: 'list' },
      error: new Error(`failed with ${token}`)
    });

    expect(first).toMatchObject({
      tick: 41,
      frame: 72,
      ticksPaused: true,
      framesPaused: false,
      hit: state.lifecycle.execution.hit,
      params: { accessToken: '[redacted]' }
    });
    expect(duplicate).toBeUndefined();
    const records = await readTimeline({ config, session: 'demo' }, 100);
    expect(records).toHaveLength(22);
    expect(records.some(record => record.method === 'server.command' &&
      record.error?.message.includes(token))).toBe(false);
    expect(records.map(record => record.recordedAt))
      .toEqual([...records.map(record => record.recordedAt)].sort());
    await expect(readTimeline({ config, session: 'demo', target: 'alice' }, 5))
      .resolves.toHaveLength(5);
  });

  it('bounds payload and query limits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mchd-timeline-'));
    directories.push(root);
    const config = join(root, 'mchd.config.yaml');
    await writeFile(config, JSON.stringify({
      schemaVersion: 1,
      projectRoot: '.',
      artifacts: 'artifacts',
      runtime: { adapter: 'test/client' },
      endpoint: { port: 25571 }
    }));
    const artifacts = join(root, 'artifacts', 'sessions', 'demo', 'alice');
    await appendTimelineRecord(artifacts, {
      method: 'gui.observe',
      session: 'demo',
      target: 'alice',
      result: { gui: { widgets: Array.from({ length: 50 }, () => ({ message: 'x'.repeat(300) })) },
        screenshot: { path: '/game/screenshots/frame.png' }, lifecycle: { frame: 44 } }
    });

    const [record] = await readTimeline({ config, session: 'demo', target: 'alice' });
    expect(record?.result).toEqual({ truncated: true, byteLength: expect.any(Number), screenshot: { path: '/game/screenshots/frame.png' } });
    expect(record?.frame).toBe(44);
    await expect(readTimeline({ config, session: 'demo' }, 1_001)).rejects.toThrow('limit');
  });
});
