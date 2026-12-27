import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { regress } from './regression.js';

it('reports all failed configurations, escapes JUnit values and archives the original scenario', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mchd-regression-'));
  try {
    const config = join(root, 'project.json'),
      file = join(root, 'suite.yaml');
    await writeFile(
      config,
      JSON.stringify({ schemaVersion: 1, runtime: { adapter: 'test/client' }, endpoint: {} }),
    );
    const scenario = 'schemaVersion: 1\nname: check\nsteps: [{call: runtime.status}]\n';
    await writeFile(join(root, 'probe.yaml'), scenario);
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        name: 'A & B',
        matrix: [
          { name: 'one', config: 'missing-1' },
          { name: 'two', config: 'missing-2' },
        ],
        steps: [{ scenario: 'probe.yaml' }],
      }),
    );
    const report = await regress({ file, config });
    expect(report.passed).toBe(false);
    expect(report.rows.map((r) => r.errors[0])).toEqual([
      expect.stringContaining('missing-1'),
      expect.stringContaining('missing-2'),
    ]);
    const xml = await readFile(join(report.directory, 'junit.xml'), 'utf8');
    expect(xml).toContain('A &amp; B');
    expect(xml).toContain('failures="2"');
    expect(await readFile(join(report.directory, 'scenario-1.yaml'), 'utf8')).toBe(scenario);
    expect(JSON.parse(await readFile(join(report.directory, 'report.json'), 'utf8'))).toEqual(report);
    await expect(regress({ file, config, session: 'existing' })).rejects.toThrow('not both');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
