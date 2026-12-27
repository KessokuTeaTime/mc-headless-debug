import assert from 'node:assert/strict';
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
  await both(name => run('client', 'start', name, '--connect', 'server'));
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
  const [alice] = await both(open);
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
  await run('client', 'start', 'bob');
  await target('bob', 'wait', 'worldReady');
  assert.equal((await run('client', 'status', 'alice')).pid, before.pid);
  assert((await control('list')).some(line => line.includes('bob')));
  console.log('Bob rejoined without restarting Alice');
} finally {
  const records = await Promise.allSettled(players.map(name => run('client', 'stop', name)));
  for (const record of records) console.log(record.status === 'fulfilled' ? record.value.status : record.reason.message);
}
