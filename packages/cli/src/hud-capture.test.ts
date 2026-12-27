import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { captureLayer, unmatte } from './hud-capture.js';
import { analyzeMatrix } from './matrix-analysis.js';
import type { RpcClient } from './rpc-client.js';

it('recovers transparent, translucent and opaque colors', () => {
  const black = new PNG({ width: 3, height: 1 });
  const white = new PNG({ width: 3, height: 1 });
  black.data.set([0,0,0,255,128,0,0,255,0,42,0,255]);
  white.data.set([255,255,255,255,255,127,127,255,0,42,0,255]);
  expect([...unmatte(black, white).data]).toEqual([0,0,0,0,255,0,0,128,0,42,0,255]);
});

it('ignores learned motion, waits for settling and separates distant changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'layers-'));
  try {
    const a = await mkdtemp(join(root, 'a-')), b = await mkdtemp(join(root, 'b-'));
    let n = 0;
    const client = { managedScreenshots: root, async call(_: string, { name }: { name: string }) {
      const image = new PNG({ width: 6, height: 1 });
      image.data[11] = ++n % 2 * 255;
      if (n >= 3) image.data[7] = image.data[23] = 255;
      const path = join(root, `${name}.png`);
      await writeFile(path, PNG.sync.write(image));
      return { path };
    } } as unknown as RpcClient;
    const region = { x: 1, y: 0, width: 5, height: 1 };
    await writeFile(join(a, 'hud.png'), PNG.sync.write(new PNG({width:5,height:1})));
    const path = join(b, 'hud.png');
    expect(await captureLayer(client, {region, samples:2, stableFrames:2}, path)).toMatchObject({samples:4,dynamicPixels:1});
    const result = await analyzeMatrix(root, [a,b].map((output, i) => ({ output, params:{i}, files:['hud.png'], passed:true, assertionFailed:false })));
    expect(JSON.parse(await readFile(result.analysis,'utf8')).rows[1].differences[0]).toMatchObject({ignored:1, appeared:2, regions:{count:2}});
    await expect(captureLayer(client, {region,stableFrames:2,maxSamples:2}, path)).rejects.toThrow('stabilize');
    await expect(captureLayer(client, {region:{...region,width:6}}, path)).rejects.toThrow('outside');
  } finally { await rm(root,{recursive:true,force:true}); }
});
