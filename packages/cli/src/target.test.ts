import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readTargetConfig } from './target.js';
import { createSession } from './sessions.js';

it('never falls back to the foreground bridge for an incomplete or misdirected target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mchd-target-'));
  try {
    const config = join(root, 'mchd.config.yaml');
    const base = { schemaVersion: 1, runtime: { adapter: 'test/client' }, endpoint: { port: 25571 } };
    await writeFile(config, JSON.stringify(base));
    const project = await readTargetConfig({ config });
    expect(project.endpoint.port).toBe(25571);
    const options = { config, session: 'demo', target: 'alice' };
    await createSession(project, options.session, 'docker');
    await expect(readTargetConfig({ config, session: 'demo' })).rejects.toThrow('both');
    await expect(readTargetConfig({ config, target: 'alice' })).rejects.toThrow('both');
    await expect(readTargetConfig(options)).rejects.toThrow();
    const dir = join(project.projectRoot, '.mchd', 'sessions', 'demo', 'alice');
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'config.json');
    await writeFile(path, JSON.stringify(project));
    await expect(readTargetConfig(options)).rejects.toThrow('Invalid instance');
    const endpoint = { ...project.endpoint, port: 25572, tokenFile: join(dir, 'token') };
    await writeFile(path, JSON.stringify({ ...project, endpoint }));
    expect((await readTargetConfig(options)).endpoint).toEqual(endpoint);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
