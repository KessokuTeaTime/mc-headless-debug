import { expect, it } from 'vitest';
import { createAdapter as fabric } from './fabric.js';
import { createAdapter as neoforge } from './neoforge.js';

it.each([
  [fabric, 'fabric', '0.20.1'],
  [neoforge, 'neoforge', '26.4.1.7-beta']
] as const)('matches the 26.4.1 loader and Java runtime for %s', (createAdapter, loader, loaderVersion) => {
  const { manifest } = createAdapter();
  expect(manifest.id).toBe(`minecraft-java/26.4.1/${loader}`);
  expect(manifest.target).toMatchObject({ gameVersion: '26.4.1', loader, loaderVersion });
  expect(manifest.requirements.java).toBe(25);
});
