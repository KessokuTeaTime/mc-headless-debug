import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configureClientOptions } from './client-options.js';

it('opens the menu even on a restored first-run client with no locale or scale overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mchd-first-client-'));
  try {
    const path = join(root, 'options.txt');
    await configureClientOptions(root, {});
    expect(await readFile(path, 'utf8')).toBe('onboardAccessibility:false\n');
    const audio = 'soundCategory_master:0.73\nsoundCategory_music:0.42\n';
    await writeFile(path, `${audio}narrator:1\nonboardAccessibility:true\nhighContrast:true\n`);
    await configureClientOptions(root, {});
    await configureClientOptions(root, {});
    expect(await readFile(path, 'utf8')).toBe(`${audio}narrator:1\nhighContrast:true\nonboardAccessibility:false\n`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('applies per-client language and scale without resetting mod or player settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mchd-options-'));
  try {
    const other = join(root, 'other');
    const path = join(root, 'options.txt');
    await mkdir(other);
    await writeFile(path, 'mod:key:value\r\nlang:en_us\r\nguiScale:1\r\nguiScale:2\r\n');
    await configureClientOptions(root, { language: 'zh_cn', guiScale: 3 });
    await configureClientOptions(other, { language: 'en_us', guiScale: 0 });
    await configureClientOptions(root, { guiScale: 4 });
    await expect(configureClientOptions(root, { language: 'fr_fr\nfullscreen:true' })).rejects.toThrow(
      'language',
    );
    await expect(configureClientOptions(root, { guiScale: -1 })).rejects.toThrow('guiScale');
    expect(await readFile(path, 'utf8')).toBe(
      'mod:key:value\nlang:zh_cn\nguiScale:4\nonboardAccessibility:false\n',
    );
    expect(await readFile(join(other, 'options.txt'), 'utf8')).toBe(
      'lang:en_us\nguiScale:0\nonboardAccessibility:false\n',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
