import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inferBehavior } from './behavior-source.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mchd-behavior-'));
  roots.push(root);
  return root;
}

async function put(root: string, path: string, content: string): Promise<string> {
  const target = join(root, path);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, content);
  return target;
}

async function addVertical(root: string): Promise<{ mixin: string; transform: string }> {
  const transform = await put(
    root,
    'common/src/main/java/dev/sample/QuarterTurn.java',
    `package dev.sample;
public final class QuarterTurn {
  private final float angle = (float) Math.PI * 0.5F;
  public void apply(Pose pose) { pose.rotate(this.angle); }
}`,
  );
  const mixin = await put(
    root,
    'common/src/main/java/dev/sample/mixin/OverlayMixin.java',
    `package dev.sample.mixin;
import dev.sample.QuarterTurn;
import net.minecraft.client.gui.Hud;
@Mixin(Hud.class)
public class OverlayMixin {
  @WrapMethod(method = "extractItemHotbar")
  void arrange(Operation<Void> original) { new QuarterTurn().apply(); }
  @Inject(method = { "extractSlot", "extractExperienceLevel(I)V" }, at = @At("HEAD"))
  void other() {}
}`,
  );
  return { mixin, transform };
}

async function addFade(root: string): Promise<{ mixin: string; animation: string }> {
  const animation = await put(
    root,
    'ui/src/main/kotlin/dev/sample/VisibilityTransition.kt',
    `package dev.sample
object VisibilityTransition {
  private const val duration = 0.4
  private var progress = 0.0
  private var lastNanos = 0L
  fun toggle() { progress += (System.nanoTime() - lastNanos) / duration }
  fun fading(): Double = Math.cos(Math.clamp(progress, 0.0, 1.0))
  fun opacity(): Double = 1.0 - fading()
}`,
  );
  const mixin = await put(
    root,
    'ui/src/main/java/dev/sample/mixin/VisibilityMixin.java',
    `package dev.sample.mixin;
import dev.sample.VisibilityTransition;
import net.minecraft.client.gui.Hud;
@Mixin(value = Hud.class, priority = 1100)
class VisibilityMixin {
  @WrapMethod(method = "toggle")
  void animateToggle(Operation<Void> original) { VisibilityTransition.toggle(); }
  @WrapMethod(method = "extractItemHotbar")
  void fadeHotbar(Operation<Void> original) { VisibilityTransition.opacity(); }
}`,
  );
  return { mixin, animation };
}

describe('inferBehavior', () => {
  it('requires a quarter-turn transform linked to an injected hotbar renderer', async () => {
    const root = await fixture();
    const files = await addVertical(root);
    await put(
      root,
      'common/src/main/java/dev/sample/Compatibility.java',
      `package dev.sample;
class Compatibility { String verticalHotbar = "optional-api"; }`,
    );

    const result = await inferBehavior(root);

    expect(result.checks).toEqual(['vertical-hotbar']);
    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: 'vertical-hotbar', source: files.mixin, line: 6 }),
        expect.objectContaining({ check: 'vertical-hotbar', source: files.transform, line: 3 }),
      ]),
    );
    expect(result.injections).toEqual(
      expect.arrayContaining([
        {
          className: 'net.minecraft.client.gui.Hud',
          method: 'extractItemHotbar',
          source: files.mixin,
          line: 6,
          handler: 'arrange',
        },
        {
          className: 'net.minecraft.client.gui.Hud',
          method: 'extractSlot',
          source: files.mixin,
          line: 8,
          handler: 'other',
        },
        {
          className: 'net.minecraft.client.gui.Hud',
          method: 'extractExperienceLevel',
          handler: 'other',
          source: files.mixin,
          line: 8,
        },
      ]),
    );
  });

  it('recognizes a time-based HUD visibility fade without treating compatibility as rotation', async () => {
    const root = await fixture();
    const files = await addFade(root);
    await put(
      root,
      'ui/src/main/java/dev/sample/OptionalOrientation.java',
      `package dev.sample;
class OptionalOrientation {
  void install() { Class.forName("other.project.VerticalApi"); }
}`,
    );

    const result = await inferBehavior(root);

    expect(result.checks).toEqual(['hud-fade']);
    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: 'hud-fade', source: files.mixin, line: 6 }),
        expect.objectContaining({ check: 'hud-fade', source: files.animation, line: 4 }),
      ]),
    );
    expect(result.injections).toEqual(
      expect.arrayContaining([
        {
          className: 'net.minecraft.client.gui.Hud',
          method: 'toggle',
          source: files.mixin,
          line: 6,
          handler: 'animateToggle',
        },
        {
          className: 'net.minecraft.client.gui.Hud',
          method: 'extractItemHotbar',
          source: files.mixin,
          line: 8,
          handler: 'fadeHotbar',
        },
      ]),
    );
  });

  it('returns both checks and overlapping method-level injection sites for a mixed tree', async () => {
    const root = await fixture();
    await addVertical(root);
    await addFade(root);

    const result = await inferBehavior(root);

    expect(result.checks).toEqual(['vertical-hotbar', 'hud-fade']);
    expect(result.injections.filter((site) => site.method === 'extractItemHotbar')).toHaveLength(2);
  });

  it('ignores names, comments, non-production sources, and unlinked rotations', async () => {
    const root = await fixture();
    await put(
      root,
      'common/src/main/java/dev/sample/VerticalHotbarCompatibility.java',
      `package dev.sample;
class VerticalHotbarCompatibility {
  // pose.rotate((float) Math.PI * 0.5F);
  String api = "vertical-hotbar hud-fade opacity toggle";
}`,
    );
    await put(
      root,
      'common/src/test/java/dev/sample/FakeMixin.java',
      `@Mixin(Hud.class) class FakeMixin {
  @WrapMethod(method = "toggle") void toggle() { FadeAnimation.opacity(); }
}`,
    );
    await put(
      root,
      'common/src/main/java/dev/sample/UnrelatedRotation.java',
      `package dev.sample;
class UnrelatedRotation { void render(Pose pose) { pose.rotate((float) Math.PI / 2); } }`,
    );

    await expect(inferBehavior(root)).resolves.toEqual({ checks: [], evidence: [], injections: [] });
  });
});
