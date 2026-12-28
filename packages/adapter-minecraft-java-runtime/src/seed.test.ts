import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { seedMinecraft } from './seed.js';

it('imports verified Loom assets and modules, ignores corrupt objects, and leaves Gradle files independent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mchd-seed-'));
  try {
    const caches = join(root, 'caches'),
      mc = join(root, 'instance', 'minecraft');
    const put = async (path: string, data: string) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    };
    const file = (data: string) => ({
      sha1: createHash('sha1').update(data).digest('hex'),
      size: data.length,
    });
    const good = file('good').sha1,
      bad = file('oops').sha1;
    const object = (hash: string) => join('assets', 'objects', hash.slice(0, 2), hash);
    const index = JSON.stringify({ objects: { a: { hash: good, size: 4 }, b: { hash: bad, size: 4 } } });
    const loom = join(caches, 'fabric-loom');
    await put(join(loom, object(good)), 'good');
    await put(join(loom, object(bad)), 'xxxx');
    await put(join(loom, 'assets/indexes/26.3-34.json'), index);
    await put(join(loom, '26.3/minecraft-client.jar'), 'game');
    await put(join(caches, 'modules-2/files-2.1/io.test/lib/1', file('lib').sha1, 'lib.jar'), 'lib');
    const installed = join(root, 'a'.repeat(24));
    const native = 'io/test/lib/1/lib-1-natives-linux.jar';
    const corrupt = 'io/test/lib/1/lib-1-natives-windows.jar';
    await put(join(installed, '.installed'), '');
    await put(join(installed, 'minecraft/libraries', native), 'linux');
    await put(join(installed, 'minecraft/libraries', corrupt), 'wrong');
    await put(join(root, 'b'.repeat(24), 'minecraft/libraries', corrupt), 'win32');
    await put(
      join(mc, 'versions/26.3/26.3.json'),
      JSON.stringify({
        downloads: { client: file('game') },
        assetIndex: { ...file(index), id: '34' },
        libraries: [
          {
            name: 'io.test:lib:1:natives-linux',
            downloads: { artifact: { ...file('linux'), path: native } },
          },
          {
            name: 'io.test:lib:1:natives-windows',
            downloads: { artifact: { ...file('win32'), path: corrupt } },
          },
          {
            name: 'io.test:lib:1',
            downloads: { artifact: { ...file('lib'), path: 'io/test/lib/1/lib.jar' } },
          },
        ],
      }),
    );
    await seedMinecraft(mc, '26.3', new AbortController().signal, caches, []);
    expect(await readFile(join(mc, object(good)), 'utf8')).toBe('good');
    expect(await readFile(join(mc, 'libraries', native), 'utf8')).toBe('linux');
    await expect(readFile(join(mc, 'libraries', corrupt))).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(join(mc, 'libraries', native), 'other');
    expect(await readFile(join(installed, 'minecraft/libraries', native), 'utf8')).toBe('linux');
    expect(await readFile(join(mc, 'libraries/io/test/lib/1/lib.jar'), 'utf8')).toBe('lib');
    await expect(readFile(join(mc, object(bad)))).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(join(mc, 'versions/26.3/26.3.jar'), 'new');
    expect(await readFile(join(loom, '26.3/minecraft-client.jar'), 'utf8')).toBe('game');
    const official = join(root, 'official'), prism = join(root, 'PrismLauncher');
    await put(join(official, 'assets/indexes/34.json'), index);
    await put(join(official, 'versions/26.3/26.3.jar'), 'junk');
    await put(join(prism, 'libraries/com/mojang/minecraft/26.3/minecraft-26.3-client.jar'), 'game');
    await put(join(prism, object(good)), 'good');
    await put(join(official, 'libraries/io/test/lib/1/lib.jar'), 'lib');
    const next = join(root, 'other', 'instance', 'minecraft');
    await put(join(next, 'versions/26.3/26.3.json'), await readFile(join(mc, 'versions/26.3/26.3.json'), 'utf8'));
    expect(await seedMinecraft(next, '26.3', new AbortController().signal, join(root, 'empty'), [official, prism]))
      .toEqual({ index: true, client: true, assets: 1, libraries: 1 });
    expect(await readFile(join(next, 'versions/26.3/26.3.jar'), 'utf8')).toBe('game');
    for (const [name, client] of [['HMCL', '.minecraft/versions/中文整合包/中文整合包.jar'],
      ['PCL2', '.minecraft/versions/Custom/Custom.jar'], ['MultiMC', 'libraries/com/mojang/minecraft/26.3/minecraft-26.3.jar'],
      ['PolyMC', 'libraries/com/mojang/minecraft/26.3/minecraft-26.3-client.jar']] as const) {
      const launcher = join(root, name), target = join(root, name + '-state', 'instance/minecraft');
      const shared = client.startsWith('.') ? join(launcher, '.minecraft') : launcher;
      await put(join(launcher, client), 'game');
      await put(join(shared, 'assets/indexes/34.json'), index);
      await put(join(shared, object(good)), 'good');
      await put(join(shared, 'libraries/io/test/lib/1/lib.jar'), 'lib');
      await put(join(target, 'versions/26.3/26.3.json'), await readFile(join(mc, 'versions/26.3/26.3.json'), 'utf8'));
      expect(await seedMinecraft(target, '26.3', new AbortController().signal, join(root, 'empty'), [launcher]))
        .toEqual({ index: true, client: true, libraries: 1, assets: 1 });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
