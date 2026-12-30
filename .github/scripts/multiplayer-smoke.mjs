import assert from 'node:assert/strict';
import { writerConfig, verifyComponents, verifyWriter, verifySplit } from './slot-writer-smoke.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

// Requires a running, EULA-accepted test server named server. Replaces a
// temporary platform in its flat world; never point this at a saved game.
const [config, session] = process.argv.slice(2);
assert(config && session, 'Pass a bridge-only config and a disposable session');
const cli = fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url));
const scenario = fileURLToPath(new URL('../../examples/scenarios/multiplayer.yaml', import.meta.url));
const exec = promisify(execFile);
async function run(...args) {
  const { stdout } = await exec(process.execPath, [cli, ...args, '--session', session, '-c', config]);
  return JSON.parse(stdout);
}
const control = command => run('server', 'command', 'server', command);
const target = (name, ...args) => run(...args, '--target', name);
const call = (name, method, params = {}) => target(name, 'call', method, JSON.stringify(params));
const players = ['alice', 'bob'];
const both = task => Promise.all(players.map(task));
async function frame(name, predicate, description) {
  const deadline = Date.now() + 30_000;
  let result;
  do {
    result = await call(name, 'gui.observe');
    if (predicate(result.gui)) return result;
    await call(name, 'wait.frames', { frames: 3 });
  } while (Date.now() < deadline);
  throw new Error(`${name}: ${description}: ${JSON.stringify(result.gui).slice(0, 1200)}`);
}
async function open(name) {
  await target(name, 'act', 'use-block', '0', '65', '0');
  return frame(name, gui => gui.slots?.[0]?.item === 'minecraft:diamond', 'missing chest contents');
}

try {
  await target('server', 'wait', 'ready');
  const observed = !!process.env.MCHD_TEST_OBSERVED_MIXIN;
  const mixinJar = process.env.MCHD_TEST_OBSERVED_MIXIN || process.env.MCHD_TEST_JDI_MIXIN;
  const bob = mixinJar ? await writerConfig(config, mixinJar, !observed) : config;
  await both(name => exec(process.execPath, [cli, 'client', 'start', name, '--connect', 'server',
    '--session', session, '-c', name === 'bob' ? bob : config]));
  await both(name => target(name, 'wait', 'worldReady'));
  await both(name => target(name, 'wait', 'noScreen'));
  const online = await control('list');
  console.log(online);
  for (const name of players) assert(online.some(line => line.includes(name)));
  await assert.rejects(run('client', 'start', 'duplicate', '--connect', 'server', '--username', 'Alice'), /already connected/);
  await control('tp alice 0 -59 0 0 0');
  await control('tp bob 0 -59 4 180 0');
  await both(name => call(name, 'wait.ticks', { ticks: 15 }));
  await exec(process.execPath, [cli, 'scenario', 'run', scenario, '--session', session, '-c', config]);
  await frame('bob', gui => gui.chat.some(line => line.text.includes('Hello Bob')), 'chat not received');
  console.log('Bob received Alice’s chat:', (await target('bob', 'observe', '--screenshot')).screenshot);

  for (const command of ['forceload add 0 0', 'fill -3 64 -3 3 64 3 minecraft:stone',
    'setblock 0 65 0 air', 'setblock 0 65 0 chest', 'item replace block 0 65 0 container.0 with diamond 12',
    'tp alice 0.5 65 2.5 180 30', 'tp bob 2.5 65 0.5 90 30']) {
    console.log(command, await control(command));
  }
  await both(name => call(name, 'wait.ticks', { ticks: 15 }));
  // Two distinct chests isolate component differences from item and count differences.
  for (const command of ['setblock 2 65 2 air', 'setblock 2 65 2 chest',
    'item replace block 2 65 2 container.0 with diamond 12',
    'item replace block 0 65 0 container.1 with diamond_sword[damage=7]',
    'item replace block 2 65 2 container.1 with diamond_sword[damage=9]']) await control(command);
  await open('alice');
  await target('bob', 'act', 'use-block', '2', '65', '2');
  await both(name => frame(name, gui => gui.slots?.[1]?.item === 'minecraft:diamond_sword', 'missing control sword'));
  assert.equal((await run('compare', ...players)).equal, true);
  const mismatch = await run('compare', ...players, '--components', '--server-block', '0,65,0');
  assert.equal(mismatch.server.differences[0].expected.damage, 7);
  assert.deepEqual(mismatch.server.differences.flatMap(d => d.mismatched.map(m => m.target)), ['bob']);
  assert.equal(mismatch.equal, false);
  assert.deepEqual(mismatch.changedComponents, { 1: ['minecraft:damage'] });
  const watch = (...args) => run('watch', 'container', ...players, '--components', '--server-block', '0,65,0', ...args);
  const detected = await watch('--stop-on', 'mismatch');
  assert.equal(detected.reason, 'mismatch');
  assert.ok(detected.firstMismatch.screenshots.every(s => s.path));
  const [recovered] = await Promise.all([watch('--stop-on', 'recovery'), (async () => {
    await new Promise(resolve => setTimeout(resolve, 4000));
    await control('item replace block 2 65 2 container.1 with diamond_sword[damage=7]');
  })()]);
  assert.equal(recovered.reason, 'recovery');
  assert.ok(recovered.recovery.sample > recovered.firstMismatch.sample);
  console.log('Recovered:', recovered.evidence);
  assert.equal((await run('compare', ...players, '--components', '--server-block', '0,65,0', '--timeout-ms', '5000')).equal, true);
  console.log('Equal item IDs and counts; damage difference detected and resolved');
  await control('item replace block 0 65 0 container.1 with air');
  await call('bob', 'gui.key', { key: 256 });
  await target('bob', 'wait', 'noScreen');
  await open('bob');
  if (mixinJar) {
    await verifyWriter(config, session, target, control, watch, observed);
    await both(name => frame(name, gui => gui.slots?.[0]?.count === 12, 'failed to restore control stack'));
    if (observed) {
      await control(`item replace block 0 65 0 container.3 with diamond_sword[custom_name='"Tempered, blade"',enchantments={levels:{"minecraft:sharpness":2}},custom_data={serial:9007199254740993L,flags:[I;3,1]}]`);
      await both(name => frame(name, gui => gui.slots?.[3]?.item === 'minecraft:diamond_sword', 'missing component guard'));
      await verifyComponents(config, session, control, watch);
    }
  }
  if (process.env.MCHD_TEST_NETEM === '1') {
    const report = await target('bob', 'network', 'experiment', '--server-block', '0,65,0', '--slot', '4', '--repeat', '3');
    console.log(JSON.stringify(report.results));
    assert.equal(report.results.length, 3);
    assert.ok(report.results.every(r => r.p50 !== null));
    await frame('bob', gui => gui.slots?.[4]?.empty, 'probe not removed');
  }
  const alice = await frame('alice', gui => gui.slots?.[1]?.empty, 'control sword still present');
  assert.equal((await run('compare', ...players)).equal, true);
  const ref = alice.gui.slots[0].ref;
  await assert.rejects(target('bob', 'act', 'hover', '--ref', ref), /stale/i);
  await target('alice', 'act', 'hover', '--ref', ref);
  const hovered = await frame('alice', gui => gui.tooltip?.some(line => line.includes('Diamond')), 'tooltip not visible');
  assert.equal(hovered.gui.slots[0].hovered, true);
  console.log('Shared inventory and tooltip:', (await target('alice', 'observe', '--screenshot')).screenshot);
  await target('alice', 'act', 'scale', '1');
  await frame('alice', gui => gui.guiScale === 1, 'GUI scale unchanged');
  await assert.rejects(target('alice', 'act', 'click', '--ref', ref), /stale/i);
  await target('alice', 'act', 'hover', '--x', '100', '--y', '70');
  const pointer = await target('alice', 'observe', '--screenshot');
  assert.equal(pointer.input.guiX, 100);
  assert.equal(pointer.input.guiY, 70);
  await target('alice', 'act', 'click', '--slot', '0');
  await both(name => frame(name, gui => gui.slots?.[0]?.count === 0, 'inventory was not synchronized'));
  assert.equal((await run('compare', ...players)).equal, true);
  assert((await control('data get block 0 65 0 Items')).some(line => line.includes('[]')));
  console.log('Slot change synchronized; old references rejected');
  const before = await run('client', 'status', 'alice');
  await run('client', 'stop', 'bob');
  assert(!(await control('list')).some(line => line.includes('bob')));
  await exec(process.execPath, [cli, 'client', 'start', 'bob', '--connect', 'server', '--session', session, '-c', bob]);
  await target('bob', 'wait', 'worldReady');
  assert.equal((await run('client', 'status', 'alice')).pid, before.pid);
  assert((await control('list')).some(line => line.includes('bob')));
  console.log('Bob rejoined without restarting Alice');
  if (observed) {
    await call('alice', 'gui.key', { key: 256 });
    await target('bob', 'wait', 'noScreen');
    await control('tp bob 2.5 65 0.5 90 30');
    for (const [type, size] of [['barrel', 27], ['dispenser', 9], ['dropper', 9], ['hopper', 5], ['shulker_box', 27]]) {
      await control('setblock 0 65 0 air');
      await control(`setblock 0 65 0 ${type}`);
      await control(`item replace block 0 65 0 container.${size - 1} with diamond 7`);
      await both(name => call(name, 'wait.ticks', { ticks: 10 }));
      await both(name => target(name, 'act', 'use-block', '0', '65', '0'));
      await both(name => frame(name, gui => gui.slots?.[size - 1]?.count === 7, `missing ${type} contents`));
      const result = await run('compare', ...players, '--server-block', '0,65,0', '--container-type', type);
      assert.equal(result.equal, true);
      await both(name => call(name, 'gui.key', { key: 256 }));
      console.log('Verified layout:', type, size);
    }
    await control('setblock 0 65 0 air');
    await control('setblock 1 65 0 air');
    await control('setblock 0 65 0 chest[facing=south,type=right]');
    await control('setblock 1 65 0 chest[facing=south,type=left]');
    await control('item replace block 0 65 0 container.0 with diamond 26');
    await both(name => call(name, 'wait.ticks', { ticks: 10 }));
    await both(open);
    await assert.rejects(run('compare', ...players, '--server-block', '1,65,0', '--second-block', '0,65,0'), /GUI half order/);
    await verifySplit(config, session, control, watch);
  }
} finally {
  const records = await Promise.allSettled(players.map(name => run('client', 'stop', name)));
  for (const record of records) console.log(record.status === 'fulfilled' ? record.value.status : record.reason.message);
}
