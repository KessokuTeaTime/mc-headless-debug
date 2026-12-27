import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const [config, session = 'smoke'] = process.argv.slice(2);
assert(config, 'Pass the path to a bridge-only Minecraft configuration');
const cli = fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url));
const exec = promisify(execFile);

async function mchd(...args) {
  const { stdout } = await exec(process.execPath, [cli, ...args, '-c', config]);
  return JSON.parse(stdout);
}

function target(name, ...args) {
  return mchd(...args, '--session', session, '--target', name);
}

async function menu(name) {
  await target(name, 'wait', 'menuReady', '--timeout-ms', '1800000');
  const status = await mchd('client', 'status', name, '--session', session);
  assert.equal(status.status, 'ready');
  const screen = await target(name, 'call', 'gui.inspect');
  if (screen.widgets.some(widget => widget.message === 'Continue')) {
    await target(name, 'act', 'click', '--text', 'Continue');
    await target(name, 'wait', 'menuReady');
  }
  await target(name, 'call', 'wait.frames', '{"frames":3}');
  const observation = await target(name, 'observe', '--screenshot');
  assert(observation.gui.widgets.some(widget => widget.message === 'Singleplayer'), 'Title menu not visible');
  const image = await readFile(observation.screenshot);
  assert.equal(image.toString('hex', 0, 8), '89504e470d0a1a0a');
  assert(image.readUInt32BE(16) > 0 && image.readUInt32BE(20) > 0);
  console.log(`${name}: ${observation.gui.screen} ${observation.screenshot}`);
  return { status, observation };
}

await mchd('session', 'create', session);
let succeeded = false;
try {
  const [first, second] = await Promise.all(['alice', 'bob'].map(name =>
    mchd('client', 'start', name, '--session', session)
  ));
  assert.notEqual(first.port, second.port);
  assert.notEqual(first.log, second.log);
  const [alice, bob] = await Promise.all([menu('alice'), menu('bob')]);
  assert.notEqual(alice.observation.screenshot, bob.observation.screenshot);
  const label = alice.observation.gui.widgets.find(widget => /^Options(?:\.\.\.|…)$/.test(widget.message))?.message;
  assert(label, 'No Options widget on the title screen');
  await target('alice', 'act', 'click', '--text', label);
  await target('alice', 'call', 'wait.frames', '{"frames":3}');
  const options = await target('alice', 'observe', '--screenshot');
  assert.notEqual(options.gui.screen, alice.observation.gui.screen);
  assert(options.gui.widgets.some(widget => widget.message === 'Done'), 'Options menu not visible');
  assert(!(await readFile(options.screenshot)).equals(await readFile(alice.observation.screenshot)));
  assert.equal((await target('bob', 'call', 'gui.inspect')).screen, bob.observation.gui.screen);
  console.log(`Alice changed screens independently: ${options.screenshot}`);
  const stopped = await mchd('client', 'stop', 'alice', '--session', session);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.exitCode, 0, 'Alice did not shut down cleanly');
  assert.deepEqual(await target('alice', 'view'), options);
  await mchd('client', 'start', 'alice', '--session', session);
  const restored = await menu('alice');
  assert.notEqual(restored.status.pid, alice.status.pid);
  assert.equal((await mchd('client', 'status', 'bob', '--session', session)).pid, bob.status.pid);
  assert.equal((await target('bob', 'call', 'runtime.status')).menuReady, true);
  console.log('Alice restarted; Bob remained connected');
  succeeded = true;
} finally {
  const result = await mchd('session', 'stop', session);
  console.log(`Stopped ${result.stopped.length} clients`);
  if (succeeded) {
    assert.equal(result.stopped.length, 2);
    for (const client of result.stopped) {
      assert.equal(client.status, 'stopped', `See ${client.log}`);
      assert.equal(client.exitCode, 0, `Unclean shutdown; see ${client.log}`);
    }
  }
}
