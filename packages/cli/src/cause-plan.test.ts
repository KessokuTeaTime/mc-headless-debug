import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig, Scenario } from '@mc-headless-debug/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { BehaviorInjection } from './behavior-source.js';
import { correlate, planCause } from './cause-plan.js';

const fixtures: string[] = [];
afterEach(async () =>
  Promise.all(fixtures.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
);

async function fixture(adapter = 'minecraft-java/26.3/fabric'): Promise<{
  root: string;
  project: ProjectConfig;
}> {
  const root = await mkdtemp(join(tmpdir(), 'mchd-cause-'));
  fixtures.push(root);
  return {
    root,
    project: {
      schemaVersion: 1,
      projectRoot: root,
      artifacts: join(root, 'artifacts'),
      runtime: { adapter, backend: 'native', options: {} },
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

function scenario(field: string, call = 'player.get'): Scenario {
  return {
    schemaVersion: 1,
    name: `failed ${field}`,
    steps: [
      {
        call: field === 'health' ? 'player.configure' : 'player.input',
        with: field === 'health' ? { health: 8 } : { key: 'key.hotbar.2', pressed: true },
        timeoutMs: 30_000,
      },
      { call, with: {}, timeoutMs: 30_000, assert: { path: field, equals: false } },
    ],
  };
}

describe('planCause', () => {
  it('selects the verified 26.3 selected-slot watchpoint and only relevant production injections', async () => {
    const { root, project } = await fixture();
    const source = await put(
      root,
      'mod/src/main/java/dev/demo/InventoryMixin.java',
      `package dev.demo;
import net.minecraft.world.entity.player.Inventory;
@Mixin(Inventory.class)
class InventoryMixin {
  @Inject(method = "setSelectedSlot", at = @At("HEAD"))
  private void validateSlot() {}
  @Inject(method = "renderHotbar", at = @At("HEAD"))
  private void decorateHotbar() {}
}`,
    );

    const result = await planCause(project, scenario('selectedSlot'), []);

    expect(result.field).toBe('selectedSlot');
    expect(result.breakpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'watch',
          className: 'net.minecraft.world.entity.player.Inventory',
          field: 'selected',
        }),
        expect.objectContaining({
          action: 'method',
          className: 'net.minecraft.world.entity.player.Inventory',
          method: 'setSelectedSlot',
          reason: expect.stringContaining(`${source}:5`),
        }),
      ]),
    );
    expect(result.breakpoints).toHaveLength(2);
    expect(result.breakpoints.every((point) => point.className !== 'dev.demo.InventoryMixin')).toBe(true);
    expect(result.injections).toEqual([
      {
        className: 'net.minecraft.world.entity.player.Inventory',
        method: 'setSelectedSlot',
        source,
        line: 5,
        handler: 'validateSlot',
      },
    ]);
  });

  it('derives Kotlin handler identifiers from production source', async () => {
    const { root, project } = await fixture();
    const source = await put(
      root,
      'mod/src/main/kotlin/dev/demo/SlotMixin.kt',
      `package dev.demo
import net.minecraft.world.entity.player.Inventory
@Mixin(Inventory::class)
class SlotMixin {
  @Inject(method = ["setSelectedSlot"], at = At("TAIL"))
  private fun slotprobe$remapNinth(slot: Int, callback: CallbackInfo) {}
}`,
    );

    const result = await planCause(project, scenario('selectedSlot'), [root]);

    expect(result.injections).toEqual([
      expect.objectContaining({ source, line: 5, handler: 'slotprobe$remapNinth' }),
    ]);
  });

  it('uses the confirmed field without inventing a legacy setter', async () => {
    const { project } = await fixture('minecraft-java/1.21.1/fabric');

    const result = await planCause(project, scenario('selectedSlot'), []);

    expect(result.breakpoints).toEqual([
      expect.objectContaining({
        action: 'watch',
        className: 'net.minecraft.world.entity.player.Inventory',
        field: 'selected',
        reason: expect.stringContaining('supported 1.21.1 and 26.x layouts'),
      }),
    ]);
  });

  it('maps health, screen, and lifecycle-derived assertions without hot render breakpoints', async () => {
    const { project } = await fixture();

    const [health, screen, phase] = await Promise.all([
      planCause(project, scenario('health'), []),
      planCause(project, scenario('screen', 'runtime.lifecycle'), []),
      planCause(project, scenario('phase', 'runtime.lifecycle'), []),
    ]);

    expect(health.breakpoints).toEqual([
      expect.objectContaining({
        action: 'method',
        className: 'net.minecraft.world.entity.LivingEntity',
        method: 'setHealth',
      }),
    ]);
    expect(screen.breakpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'watch',
          className: 'net.minecraft.client.gui.Gui',
          field: 'screen',
        }),
        expect.objectContaining({
          action: 'method',
          className: 'net.minecraft.client.gui.Gui',
          method: 'setScreen',
        }),
      ]),
    );
    expect(phase.breakpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'watch',
          className: 'net.minecraft.client.Minecraft',
          field: 'level',
        }),
        expect.objectContaining({
          action: 'watch',
          className: 'net.minecraft.client.Minecraft',
          field: 'gameLoadFinished',
        }),
        expect.objectContaining({ action: 'method', method: 'setLevel' }),
        expect.objectContaining({ action: 'method', method: 'onGameLoadFinished' }),
      ]),
    );
    for (const plan of [health, screen, phase]) {
      expect(plan.breakpoints.length).toBeLessThanOrEqual(8);
      expect(plan.breakpoints.every((point) => !/^(?:tick|render)/i.test(point.method ?? ''))).toBe(true);
    }
  });

  it('rejects missing and ambiguous final assertions', async () => {
    const { project } = await fixture();
    const missing = {
      schemaVersion: 1,
      name: 'missing',
      steps: [{ call: 'player.get', with: {}, timeoutMs: 30_000 }],
    } satisfies Scenario;
    const ambiguous = {
      schemaVersion: 1,
      name: 'ambiguous',
      steps: [
        {
          parallel: [
            {
              call: 'player.get',
              with: {},
              timeoutMs: 30_000,
              assert: { path: 'health', equals: 20 },
            },
            {
              call: 'player.get',
              with: {},
              timeoutMs: 30_000,
              assert: { path: 'selectedSlot', equals: 0 },
            },
          ],
        },
      ],
    } satisfies Scenario;

    await expect(planCause(project, missing, [])).rejects.toThrow('scalar assertion');
    await expect(planCause(project, ambiguous, [])).rejects.toThrow('one final asserted call');
  });
});

describe('correlate', () => {
  const direct: BehaviorInjection & { handler: string } = {
    className: 'net.minecraft.client.gui.Gui',
    method: 'setScreen',
    source: 'src/main/java/a/ScreenMixin.java',
    line: 14,
    handler: 'onScreen',
  };
  const overlap: BehaviorInjection = {
    className: 'net.minecraft.world.entity.LivingEntity',
    method: 'setHealth',
    source: 'src/main/java/HealthMixin.java',
    line: 22,
  };

  it('distinguishes an identified runtime handler from target-method overlap', () => {
    const result = correlate(
      [
        {
          className: direct.className,
          method: 'handler$abc000$slotprobe$onScreen',
          source: 'Gui.java',
          line: 140,
        },
        { className: overlap.className, method: overlap.method, source: 'LivingEntity.java', line: 900 },
      ],
      [direct, overlap],
    );

    expect(result).toEqual([
      expect.objectContaining({ ...direct, relation: 'direct-handler' }),
      expect.objectContaining({
        ...overlap,
        relation: 'possible-method-overlap',
        reason: expect.stringContaining('does not prove'),
      }),
    ]);
  });

  it('does not fabricate correlation from unrelated frames or annotation line equality', () => {
    expect(
      correlate(
        [{ className: 'net.minecraft.client.gui.Gui', method: 'render', source: 'Gui.java', line: 10 }],
        [direct, overlap],
      ),
    ).toEqual([]);
    expect(
      correlate(
        [{ className: 'other.Type', method: 'helper', source: 'HealthMixin.java', line: 22 }],
        [overlap],
      ),
    ).toEqual([expect.objectContaining({ ...overlap, relation: 'possible-method-overlap' })]);
  });

  it('downgrades conflicting handler identities to possible overlap', () => {
    const other = { ...direct, source: 'src/main/java/b/ScreenMixin.java' };

    const result = correlate(
      [
        {
          className: direct.className,
          method: 'handler$abc000$slotprobe$onScreen',
          source: 'Gui.java',
          line: 140,
        },
      ],
      [direct, other],
    );

    expect(result).toEqual([
      expect.objectContaining({ ...direct, relation: 'possible-method-overlap' }),
      expect.objectContaining({ ...other, relation: 'possible-method-overlap' }),
    ]);
  });
});
