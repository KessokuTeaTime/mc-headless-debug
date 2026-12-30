import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readTargetConfig, RpcClient } from '../../packages/cli/dist/index.js';
import { writerConfig } from './slot-writer-smoke.mjs';

// Requires a running, EULA-accepted dedicated test server named server. The
// disposable flat world and both clients are modified throughout this smoke.
const [config, session] = process.argv.slice(2);
const parallel = process.argv.includes('--parallel');
assert(config && session, 'Pass a bridge-only config and a disposable session');
const mixinJar = process.env.MCHD_TEST_OBSERVED_MIXIN;
assert(mixinJar, 'Set MCHD_TEST_OBSERVED_MIXIN to the observed CountMixin dependency');

const cli = process.env.MCHD_TEST_CLI ?? fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url));
const exec = promisify(execFile);
async function execute(...args) {
  try {
    return await exec(process.execPath, [cli, ...args]);
  } catch (error) {
    if (error.stdout) process.stdout.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    throw error;
  }
}
async function run(...args) {
  const { stdout } = await execute(...args, '--session', session, '-c', config);
  return JSON.parse(stdout);
}
const control = command => run('server', 'command', 'server', command);
const target = (name, ...args) => run(...args, '--target', name);
const call = (name, method, params = {}) => target(name, 'call', method, JSON.stringify(params));
const players = ['alice', 'bob'];
const both = task => Promise.all(players.map(task));

async function frame(name, predicate, description, params = {}) {
  const deadline = Date.now() + 30_000;
  let result;
  do {
    result = await call(name, 'gui.observe', params);
    if (predicate(result.gui)) return result;
    await call(name, 'wait.frames', { frames: 3 });
  } while (Date.now() < deadline);
  throw new Error(`${name}: ${description}: ${JSON.stringify(result?.gui).slice(0, 1600)}`);
}
const slot = (gui, index) => gui.slots?.find(value => value.index === index);
const personalSlots = gui => (gui.slots ?? []).filter(value => value.playerInventory === true);
const personalCount = (gui, item) => personalSlots(gui)
  .filter(value => value.item === item)
  .reduce((sum, value) => sum + value.count, 0);
const personalEmpty = gui => personalSlots(gui).length > 0 && personalSlots(gui).every(value => value.count === 0);
const cursorEmpty = gui => gui.cursor?.index === -1 && gui.cursor.item === 'minecraft:air' && gui.cursor.count === 0;

async function close(name) {
  const { gui } = await call(name, 'gui.observe');
  if (gui.screen === null) return;
  await call(name, 'gui.key', { key: 256 });
  await target(name, 'wait', 'noScreen');
}
async function open(name) {
  await target(name, 'act', 'use-block', '0', '65', '0');
  return frame(name, gui => slot(gui, 0) !== undefined, 'chest did not open', { inventory: true });
}
async function resetAlice(contents) {
  await close('alice');
  await control('kill @e[type=minecraft:item]');
  await control('clear alice');
  await control('setblock 0 65 0 air');
  await control('setblock 0 65 0 chest');
  for (const [index, item, count] of contents) {
    await control(`item replace block 0 65 0 container.${index} with ${item} ${count}`);
  }
  await call('alice', 'wait.ticks', { ticks: 3 });
  const result = await open('alice');
  assert(cursorEmpty(result.gui), 'reset left a carried stack');
  assert.equal(personalCount(result.gui, 'minecraft:diamond'), 0, 'reset left diamonds in Alice inventory');
}
async function gesture(operation, slots, hotbar) {
  const args = ['act', 'slot', operation, slots.join(',')];
  if (hotbar !== undefined) args.push('--hotbar', String(hotbar));
  return target('alice', ...args);
}
async function observed(description, predicate, params = { inventory: true }) {
  return frame('alice', predicate, description, params);
}

async function waitForBaseline(artifacts, previous) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const names = (await readdir(artifacts)).filter(name => /^container-.*\.ndjson$/.test(name) && !previous.has(name));
    for (const name of names) {
      const text = await readFile(join(artifacts, name), 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error));
      if (text.split('\n').some(line => line.includes('"event":"sample"'))) return;
    }
    await delay(25);
  }
  throw new Error('Watch did not record its baseline sample');
}

try {
  await target('server', 'wait', 'ready');
  const bobConfig = await writerConfig(config, mixinJar, false);
  await Promise.all(players.map(name => execute('client', 'start', name, '--connect', 'server',
    '--session', session, '-c', name === 'bob' ? bobConfig : config)));
  await both(name => target(name, 'wait', 'worldReady'));
  await both(name => target(name, 'wait', 'noScreen'));

  for (const command of [
    'forceload add 0 0',
    'fill -3 64 -3 3 64 3 minecraft:stone',
    'setblock 0 65 0 air',
    'setblock 0 65 0 chest',
    'tp alice 0.5 65 2.5 180 30',
    'tp bob 2.5 65 0.5 90 30'
  ]) await control(command);
  await both(name => call(name, 'wait.ticks', { ticks: 10 }));

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('left', [0]);
  let state = await observed('left did not pick up the stack', gui => slot(gui, 0)?.empty && gui.cursor?.count === 12,
    { inventory: true, components: true, componentData: true });
  assert.equal(state.gui.cursor.index, -1);
  assert.equal(state.gui.cursor.item, 'minecraft:diamond');
  assert.deepEqual(state.gui.cursor.components, {});
  assert.equal(state.gui.cursor.componentData, '{}');
  assert(personalSlots(state.gui).length > 0, 'inventory observation omitted personal slots');
  assert(personalSlots(state.gui).every(value => value.components !== undefined && value.componentData !== undefined),
    'component inventory observation omitted personal component data');

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('right', [0]);
  await observed('right did not split the stack', gui => slot(gui, 0)?.count === 6 && gui.cursor?.count === 6);

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('shift', [0]);
  await observed('shift did not transfer the stack', gui => slot(gui, 0)?.empty && personalCount(gui, 'minecraft:diamond') === 12);

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('swap', [0], 0);
  await observed('swap did not move the stack to hotbar 0', gui => slot(gui, 0)?.empty && personalCount(gui, 'minecraft:diamond') === 12);

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('left', [0]);
  await gesture('drag', [1, 2, 3]);
  await observed('left drag did not distribute evenly', gui => [1, 2, 3].every(index => slot(gui, index)?.count === 4) && cursorEmpty(gui));

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('left', [0]);
  await gesture('drag-right', [1, 2, 3]);
  await observed('right drag did not place one per slot', gui => [1, 2, 3].every(index => slot(gui, index)?.count === 1) && gui.cursor?.count === 9);

  await resetAlice([[0, 'diamond', 4], [1, 'diamond', 5]]);
  await gesture('left', [0]);
  await gesture('collect', [0]);
  await observed('collect did not pick up all matching stacks', gui => slot(gui, 0)?.empty && slot(gui, 1)?.empty && gui.cursor?.count === 9);

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('drop', [0]);
  await observed('drop did not throw one item', gui => slot(gui, 0)?.count === 11 && cursorEmpty(gui));

  await resetAlice([[0, 'diamond', 12]]);
  await gesture('drop-stack', [0]);
  await observed('drop-stack did not throw the stack', gui => slot(gui, 0)?.empty && cursorEmpty(gui));

  await close('alice');
  await control('kill @e[type=minecraft:item]');
  await control('clear alice');
  await control('clear bob');
  await control('setblock 0 65 0 air');
  await control('setblock 0 65 0 chest');
  await control('item replace block 0 65 0 container.0 with diamond 26');
  if (parallel) await control('item replace block 0 65 0 container.2 with emerald 8');
  await both(name => call(name, 'wait.ticks', { ticks: 5 }));
  await both(open);
  await both(async name => {
    const clean = await frame(name, gui => slot(gui, 0)?.count === 26, 'missing final control stack', { inventory: true });
    assert(cursorEmpty(clean.gui), `${name} cursor was not empty before watch`);
    assert(personalEmpty(clean.gui), `${name} inventory was not empty before watch`);
  });

  const { artifacts } = await readTargetConfig({ config, session, target: 'alice' });
  await mkdir(artifacts, { recursive: true });
  const previous = new Set((await readdir(artifacts)).filter(name => /^container-.*\.ndjson$/.test(name)));
  const [report] = await Promise.all([
    run('watch', 'container', 'alice', 'bob', '--inventory', '--server-block', '0,65,0', '--duration-ms', '16000'),
    (async () => {
      await waitForBaseline(artifacts, previous);
      await gesture('left', [1]);
      if (parallel) {
        const [alice, bob] = await both(async target => RpcClient.fromEndpoint((await readTargetConfig({ config, session, target })).endpoint));
        await Promise.all([alice.call('gui.slot', { operation: 'right', slots: [0] }),
          bob.call('gui.slot', { operation: 'shift', slots: [2] })]);
      } else await gesture('right', [0]);
      await gesture('left', [1]);
    })()
  ]);

  assert(report.firstMismatch, 'watch did not detect the observed client divergence');
  const records = (await readFile(report.evidence, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const divergent = records.findLast(record => record.event === 'sample');
  assert.deepEqual(divergent?.server?.differences?.map(value => value.index), [0, 1],
    'final watch sample did not contain both divergent shared slots');
  for (const difference of divergent.server.differences) {
    assert.equal(difference.expected.count, 13);
    assert.deepEqual(difference.mismatched.map(value => [value.target, value.actual?.count]), [['bob', 14]]);
  }
  const end = records.findLast(record => record.event === 'end');
  const actions = end.gestures.map(({ target: name, params }) => [name, params.operation, params.slots]);
  if (parallel) {
    assert(end.gestures[2].startedAt < end.gestures[1].recordedAt, 'RPCs did not overlap');
    assert.deepEqual(actions.splice(1, 2).sort(), [['alice', 'right', [0]], ['bob', 'shift', [2]]]);
    assert.equal(divergent.personal.bob.find(s => s.item === 'minecraft:emerald')?.count, 8);
  } else assert.deepEqual(actions.splice(1, 1), [['alice', 'right', [0]]]);
  assert.deepEqual(actions, [['alice', 'left', [1]], ['alice', 'left', [1]]]);
  console.log(`Gesture evidence: ${report.evidence}`);
} finally {
  const stopped = await Promise.allSettled(players.map(name => run('client', 'stop', name)));
  for (const result of stopped) {
    if (result.status === 'fulfilled') console.log(result.value.status);
    else console.error(result.reason?.stack ?? result.reason);
  }
}
