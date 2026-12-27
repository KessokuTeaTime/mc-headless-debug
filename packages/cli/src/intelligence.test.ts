import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectMod } from './intelligence.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function fixture(): Promise<{ root: string; project: ProjectConfig }> {
  const root = await mkdtemp(join(tmpdir(), 'mchd-intelligence-'));
  roots.push(root);
  return {
    root,
    project: {
      schemaVersion: 1,
      projectRoot: root,
      artifacts: join(root, 'artifacts'),
      runtime: { adapter: 'minecraft/java', backend: 'native', options: {} },
      endpoint: { host: '127.0.0.1', port: 25570, tokenFile: join(root, '.mchd/token') },
      adapters: {},
    },
  };
}

async function put(root: string, path: string, content: string): Promise<string> {
  const target = join(root, path);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, content);
  return target;
}

describe('inspectMod', () => {
  it('discovers Fabric metadata, mixin entries, Kotlin integrations, and changed breakpoints', async () => {
    const { root, project } = await fixture();
    await put(
      root,
      'src/main/resources/fabric.mod.json',
      JSON.stringify({
        id: 'inventory-tools',
        name: 'Inventory Tools',
        entrypoints: { main: ['dev.demo.InventoryMod'] },
        mixins: ['inventory.mixins.json'],
      }),
    );
    await put(
      root,
      'src/main/resources/inventory.mixins.json',
      JSON.stringify({
        package: 'dev.demo.mixin',
        client: ['HudMixin'],
      }),
    );
    await put(
      root,
      'src/main/java/dev/demo/InventoryMod.java',
      `package dev.demo;
public class InventoryMod { public void start() {} }`,
    );
    await put(
      root,
      'src/client/kotlin/dev/demo/mixin/HudMixin.kt',
      `package dev.demo.mixin
@Mixin(Hud::class) class HudMixin`,
    );
    const network = await put(
      root,
      'module/src/main/kotlin/dev/demo/InventoryNetwork.kt',
      `package dev.demo
class InventoryNetwork { fun init() { ServerPlayNetworking.registerGlobalReceiver(ID) {} } }`,
    );

    const result = await inspectMod(project, ['module/src/main/kotlin/dev/demo/InventoryNetwork.kt']);

    expect(result.mods).toEqual([expect.objectContaining({ id: 'inventory-tools', loader: 'fabric' })]);
    expect(result.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ className: 'dev.demo.InventoryMod', kind: 'entrypoint' }),
        expect.objectContaining({ className: 'dev.demo.mixin.HudMixin', kind: 'mixin' }),
        expect.objectContaining({
          className: 'dev.demo.InventoryNetwork',
          kind: 'network',
          source: network,
          changed: true,
        }),
      ]),
    );
    expect(result.features).toEqual(expect.arrayContaining(['hud', 'inventory', 'network']));
    expect(result.features[0]).toBe('network');
  });

  it('maps runtime stack classes to local named sources and excludes the bridge', async () => {
    const { root, project } = await fixture();
    const source = await put(
      root,
      'mod/src/main/java/dev/demo/WorldHooks.java',
      `package dev.demo;
public class WorldHooks {
  void load() { throw new IllegalStateException(); }
}`,
    );
    await put(
      root,
      'mod/src/main/java/dev/demo/mchd/Bridge.java',
      'package dev.demo.mchd; public class Bridge {}',
    );
    await put(
      root,
      'mappings.tiny',
      ['tiny\t2\t0\tintermediary\tnamed', 'c\ta/b\tdev/demo/WorldHooks', 'c\tx/y\tdev/demo/mchd/Bridge'].join(
        '\n',
      ),
    );
    project.runtime.options = { debugMappings: 'mappings.tiny' };

    const result = await inspectMod(
      project,
      ['mod/src/main/java/dev/demo/WorldHooks.java'],
      [
        'java.lang.IllegalStateException: failed',
        '\tat knot//a.b.load(WorldHooks.java:3)',
        '\tat TRANSFORMER/mchd@1.0/x.y.send(Bridge.java:1)',
        '\tat java.base/java.lang.Thread.run(Unknown Source)',
      ].join('\n'),
    );

    expect(result.frames[0]).toEqual(
      expect.objectContaining({
        className: 'dev.demo.WorldHooks',
        method: 'load',
        source,
        line: 3,
        changed: true,
      }),
    );
    expect(result.targets[0]).toEqual(
      expect.objectContaining({
        className: 'dev.demo.WorldHooks',
        kind: 'exception',
        line: 3,
        changed: true,
      }),
    );
    expect(result.targets.some((target) => target.className.includes('Bridge'))).toBe(false);
    expect(result.frames[2]).toMatchObject({ className: 'java.lang.Thread', method: 'run' });
    expect(result.frames[2]?.file).toBeUndefined();
    expect(result.features).toContain('world');
  });

  it('targets the method receiving the mixin instead of the unloaded mixin class', async () => {
    const { root, project } = await fixture();
    const path = 'src/main/java/demo/HudMixin.java';
    await put(
      root,
      path,
      `package demo;
import net.minecraft.client.gui.Hud;
@Mixin(value = Hud.class, priority = 1100) class HudMixin {
  @WrapMethod(method = "toggle") void demo$toggle() {}
}`,
    );
    const result = await inspectMod(project, [path]);
    await put(
      root,
      'src/main/java/demo/fabric/HudMixin.java',
      `package demo.fabric;
import net.minecraft.client.gui.Hud;
@Mixin(Hud.class) class HudMixin {
  @WrapMethod(method = "extractHealth") void demo$health() {}
}`,
    );
    const merged = await inspectMod(
      project,
      [path],
      'at knot//net.minecraft.client.gui.Hud.wrapMethod$demo$toggle(HudMixin.java:4)',
    );
    expect(merged.frames[0]).toMatchObject({
      className: 'net.minecraft.client.gui.Hud',
      source: join(root, path),
      changed: true,
      line: 4,
    });
    expect(result.targets[0]).toMatchObject({
      kind: 'injection',
      className: 'net.minecraft.client.gui.Hud',
      method: 'toggle',
      changed: true,
      line: 4,
    });
  });

  it('discovers NeoForge mods, config screens, and payload handlers across modules', async () => {
    const { root, project } = await fixture();
    await put(
      root,
      'forge/src/main/resources/META-INF/neoforge.mods.toml',
      `modLoader="javafml"
[[mods]]
modId="demo_config"
displayName="Demo Config"`,
    );
    await put(
      root,
      'forge/src/main/java/dev/demo/DemoMod.java',
      `package dev.demo;
@Mod("demo_config") public class DemoMod {}`,
    );
    await put(
      root,
      'ui/src/client/java/dev/demo/DemoConfigScreen.java',
      `package dev.demo;
public class DemoConfigScreen implements ConfigScreenFactory {}`,
    );
    await put(
      root,
      'net/src/main/java/dev/demo/PacketHandler.java',
      `package dev.demo;
public class PacketHandler { void register() { PayloadTypeRegistry.playC2S(); } }`,
    );

    const result = await inspectMod(project, ['ui/src/client/java/dev/demo/DemoConfigScreen.java']);

    expect(result.mods).toEqual([
      expect.objectContaining({ id: 'demo_config', name: 'Demo Config', loader: 'neoforge' }),
    ]);
    expect(result.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ className: 'dev.demo.DemoMod', kind: 'entrypoint' }),
        expect.objectContaining({ className: 'dev.demo.DemoConfigScreen', kind: 'config', changed: true }),
        expect.objectContaining({ className: 'dev.demo.PacketHandler', kind: 'network' }),
      ]),
    );
    expect(result.features).toEqual(expect.arrayContaining(['config', 'network']));
  });
});
