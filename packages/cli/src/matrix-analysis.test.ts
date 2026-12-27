import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { analyzeMatrix } from './matrix-analysis.js';

it('compares earlier failures to the first pass and keeps missing captures in their own cell', async () => {
  const root = await mkdtemp(join(tmpdir(), 'matrix-diff-'));
  try {
    const rows = [];
    for (const n of [1, 2, 3]) {
      const output = await mkdtemp(join(root, 'case-'));
      const image = new PNG({ width: 3, height: 2 });
      image.data.fill(255);
      if (n === 1) image.data[16] = 0;
      const files = ['items.json'];
      if (n !== 3) {
        await writeFile(join(output, 'hud.png'), PNG.sync.write(image));
        files.push('hud.png');
      }
      await writeFile(join(output, 'items.json'), JSON.stringify({ 'a/b~': [n] }));
      rows.push({ output, files, params: { n }, passed: n === 2, assertionFailed: n !== 2 });
    }
    const result = await analyzeMatrix(root, rows);
    const report = JSON.parse(await readFile(result.analysis, 'utf8'));
    expect(report.referenceRow).toBe(2);
    expect(report.rows[0].differences).toMatchObject([
      { edits: [{ path: '/a~1b~0/0', before: 2, after: 1 }] },
      { pixels: 1, bounds: { x: 1, y: 1, width: 1, height: 1 } },
    ]);
    expect(report.rows[2].differences).toContainEqual({ file: 'hud.png', missing: true });
    expect(report.associations[0]).toMatchObject({ axis: 'n', value: 1, gap: 0.5 });
    const sheet = PNG.sync.read(await readFile(report.sheets[0].path));
    expect(sheet.width).toBe(960);
    expect(sheet.data[(90 * sheet.width + 800) * 4 + 3]).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
