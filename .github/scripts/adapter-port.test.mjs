import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectLoaders, verifyClient } from './adapter-metadata.mjs';
import { selectors } from './bridge-hooks.mjs';
import { diagnose } from './adapter-diagnose.mjs';

const owner = 'net.minecraft.client.gui.screens.inventory.AbstractContainerScreen';
const slot = { owner, id: 'hoveredSlot', descriptor: 'Lnet/minecraft/world/inventory/Slot;' };
const getter = { owner, id: 'getHoveredSlot', descriptor: '()Lnet/minecraft/client/gui/components/inventory/SlotWidget;' };
const diff = { game: '26.4.1', baseline: '26.3', changes: [slot], added: [getter], hooks: { checked: 1, missing: [] } };

test('distinguishes a superseded accessor from a broken active selector', async () => {
  const result = await diagnose(diff);
  assert.equal(result.blockers, 0);
  assert.equal(result.tasks[0].kind, 'overridden-selector');
  assert.deepEqual(result.tasks[0].candidates, [getter]);
  const missing = [{ owner, field: true, choices: ['hoveredSlot'], mixin: 'AbstractContainerScreenAccessor' }];
  const broken = await diagnose({ ...diff, game: '26.3', hooks: { checked: 1, missing } });
  assert.equal(broken.blockers, 1);
  assert.equal(broken.tasks.length, 1);
  assert.ok(broken.tasks[0].source.line > 0);
  assert.ok(broken.tasks[0].checks.includes('gui.hover'));
});

test('maps generated compiler failures to the active overlay, not the baseline', async () => {
  const result = await diagnose(diff, '/tmp/bridge/common/src/main/java/dev/mchd/bridge/BridgeApi.java:22: error: cannot find symbol\n  MouseHandler handler');
  assert.equal(result.blockers, 1);
  const task = result.tasks.find(t => t.blocking);
  assert.match(task.source.path, /ports\/26\.4\/.+BridgeApi.java$/);
  assert.equal(task.source.line, 22);
  assert.ok(task.checks.includes('input.state'));
});

const fabric = [{ loader: { version: '0.21.0', stable: false } }, { loader: { version: '0.20.1', stable: true } }];
const neo = ['26.4.1.9', '26.4.10.99', '26.4.1.11-beta', '26.4.1.10', '26.4.0.3-beta'].map(v => `<version>${v}</version>`).join('');

test('matches the full game version and orders stable builds numerically', () => {
  assert.deepEqual(selectLoaders('26.4.1', fabric, neo, {}), { fabric: '0.20.1', neoforge: '26.4.1.10' });
  assert.equal(selectLoaders('26.4', fabric, neo, {}).neoforge, '26.4.0.3-beta');
  assert.equal(selectLoaders('26.4.1', fabric, neo, { neoforge: '26.4.1.9' }).neoforge, '26.4.1.9');
});

test('rejects unrelated pins without silently changing loader coverage', () => {
  assert.throws(() => selectLoaders('26.4.1', fabric, neo, { neoforge: '26.4.10.99' }), /NeoForge/);
  assert.throws(() => selectLoaders('26.4.1', fabric, neo, { fabric: '0.19.3' }), /Fabric/);
  assert.deepEqual(selectLoaders('26.4.1', fabric, '', { loader: 'fabric' }), { fabric: '0.20.1' });
});

test('does not accept a mislabeled client', async () => {
  await assert.rejects(verifyClient(import.meta.filename, { size: 0, sha1: '0'.repeat(40) }), /manifest/);
});

test('separates fields, invokers and alternative descriptors from the invocation target', () => {
  assert.deepEqual(selectors(`@Accessor("leftPos")\n@Invoker("getHoveredSlot")\n@Inject(method = {"item(I)V", "item(II)V"}, at=@At(value="INVOKE", target="La;b()V"))`), [
    { field: true, choices: ['leftPos'] }, { field: false, choices: ['getHoveredSlot'] },
    { field: false, choices: ['item(I)V', 'item(II)V'] },
  ]);
});
