import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  captureBurst,
  captureTimed,
  clock,
  control,
  observe,
  readTimedCapture,
  readTargetConfig,
  RpcClient,
} from '../../packages/cli/dist/index.js';

// Run on an idle, disposable client at the main menu before the world scenario.
const [config, session, target = 'alice'] = process.argv.slice(2);
assert(config && session, 'Expected config and session');
const options = { config, session, target };
const frames = (action) => control(options, { action, scope: 'frames' });
const paused = await frames('pause');
try {
  const image = await observe({ ...options, screenshot: true });
  assert.equal(image.lifecycle.frame, paused[target].frame, 'Readback advanced rendering');
  assert.equal((await readFile(image.screenshot)).toString('hex', 0, 8), '89504e470d0a1a0a');
  await assert.rejects(captureBurst(options, { frames: 1 }), /Resume rendering/);
  await assert.rejects(captureTimed(options, [{ atMs: 0 }, { atMs: 10 }]), /Resume rendering/);
} finally {
  await frames('resume');
}
const { manifest, samples } = await captureBurst(options, { frames: 2 });
assert.deepEqual(
  samples.map((s) => s.frame),
  [0, 1, 2].map((i) => samples[0].frame + i),
);
for (const sample of samples) {
  assert.equal((await readFile(sample.screenshot)).toString('hex', 0, 8), '89504e470d0a1a0a');
}
console.log('Paused screenshot and consecutive renders verified:', manifest);

const client = await RpcClient.fromEndpoint((await readTargetConfig(options)).endpoint);
const time = (action, args = {}) => clock(options, { action, ...args });
await assert.rejects(time('advance', { ms: 1 }), /Freeze/);
for (const samples of [
  [{ atMs: 1 }, { atMs: 5 }],
  [{ atMs: 0 }, { atMs: 0 }],
  [{ atMs: 0 }, { atMs: 2.5 }],
  [{ atMs: 0 }, { atMs: 3, key: 349 }],
  [{ atMs: 0 }, { atMs: 3, key: 290 }],
]) {
  await assert.rejects(client.call('clock.capture', { samples }), /Expected|strictly increase|last sample/);
}
try {
  assert.equal((await time('freeze')).elapsedMs, 0);
  await assert.rejects(captureTimed(options, [{ atMs: 0 }, { atMs: 10 }]), /manual clock/);
  await client.call('wait.frames', { frames: 2 });
  assert.equal((await time('status')).renderedMs, 0);
  await time('break', { atMs: 200 });
  await assert.rejects(clock(options, { action: 'wait' }, 100), /timed out/i);
  assert.equal((await time('advance', { ms: 300 })).elapsedMs, 200);
  const hit = await time('wait');
  assert.equal(hit.hit.atMs, 200);
  assert.equal(hit.renderedMs, 200);
  assert.equal(hit.rate, 0);
  await time('clear');
  await assert.rejects(time('wait'), /No clock breakpoint/);
  await time('break', { atMs: 260 });
  await time('rate', { rate: 0.5 });
  assert.equal((await time('wait')).hit.atMs, 260);
} finally {
  await time('resume');
}
const timed = await captureTimed(options, [{ atMs: 0 }, { atMs: 17 }, { atMs: 85 }, { atMs: 400 }]);
assert.deepEqual(
  (await readTimedCapture(timed.manifest)).samples.map((s) => s.atMs),
  [0, 17, 85, 400],
);
assert.equal((await time('status')).controlled, false);
console.log('Animation time, breakpoints and irregular samples verified:', timed.manifest);
