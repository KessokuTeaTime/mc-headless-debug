import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

// Run against an already approved, disposable session with a ready server.
const [config, session] = process.argv.slice(2);
assert(config && session, 'Pass the project config and test session');
const cli = fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url));
const exec = promisify(execFile);
async function run(...args) {
  const { stdout } = await exec(process.execPath, [cli, ...args, '--session', session, '-c', config]);
  return JSON.parse(stdout);
}
const players = ['alice', 'bob'];
const both = fn => Promise.all(players.map(fn));
const alice = (...args) => run(...args, '--target', 'alice');
try {
  await run('wait', 'ready', '--target', 'server');
  await both(name => run('client', 'start', name, '--connect', 'server'));
  await both(name => run('wait', 'worldReady', '--target', name));
  await both(name => run('wait', 'noScreen', '--target', name));
  await assert.rejects(run('step', '--ticks', '1'), /Pause/);
  const paused = await run('pause');
  for (const name of ['server', ...players]) assert.equal(paused[name].ticksPaused, true);
  for (const name of players) assert.equal(paused[name].framesPaused, true);
  const first = await alice('observe', '--screenshot');
  const second = await alice('observe', '--screenshot');
  assert((await readFile(first.screenshot)).equals(await readFile(second.screenshot)), 'Paused framebuffer changed');
  assert.deepEqual(await run('clocks'), paused);
  console.log('Paused and observable', paused);

  const stepped = await run('step', '--ticks', '2');
  for (const name of ['server', ...players]) assert.equal(stepped[name].tick, paused[name].tick + 2);
  for (const name of players) assert.equal(stepped[name].frame, paused[name].frame);
  const frames = await run('step', '--frames', '1');
  for (const name of players) {
    assert.equal(frames[name].frame, paused[name].frame + 1);
    assert.equal(frames[name].tick, stepped[name].tick);
  }
  const independent = await run('step', '--scope', 'server', '--ticks', '3');
  assert.equal(independent.server.tick, stepped.server.tick + 3);
  const after = await run('clocks');
  assert.deepEqual(after.alice, frames.alice);
  assert.deepEqual(after.bob, frames.bob);
  console.log('Tick, frame and server-only steps', after);

  const trigger = after.alice.tick + 2;
  await alice('break', 'when', `tick >= ${trigger}`);
  const stopped = await run('step', '--ticks', '5');
  assert.equal(stopped.alice.hit.actual, trigger);
  assert.equal(stopped.bob.tick, after.bob.tick + 2);
  assert.equal(stopped.server.tick, after.server.tick + 2);
  assert.equal((await alice('break', 'wait')).alice.hit.tick, trigger);
  await alice('break', 'clear');
  await assert.rejects(alice('break', 'wait'), /No breakpoint/);
  const renderTrigger = stopped.alice.frame + 3;
  await alice('break', 'when', `frame == ${renderTrigger}`);
  await alice('resume', '--scope', 'frames');
  const renderHit = (await alice('break', 'wait')).alice;
  assert.equal(renderHit.frame, renderTrigger);
  assert.equal(renderHit.tick, trigger);
  assert(renderHit.framesPaused && renderHit.ticksPaused);
  console.log('Tick and frame breakpoints', stopped.alice.hit, renderHit.hit);
  await alice('break', 'clear');
  await alice('break', 'when', 'health < 1');
  await assert.rejects(alice('break', 'wait', '--timeout-ms', '250'), /timed out/);
  await alice('break', 'clear');
  await run('resume');
  const running = await run('clocks');
  for (const name of ['server', ...players]) assert.equal(running[name].ticksPaused, false);
  const hit = (await alice('break', 'when', 'worldReady == true')).alice.hit;
  assert.equal(hit.actual, true);
  await run('pause');
  const history = await alice('timeline', '--limit', '100');
  assert(history.some(event => event.method === 'execution.changes' && event.hit?.actual === trigger));
  assert(history.some(event => event.method === 'execution.wait' && event.status === 'error'));
  console.log('Autonomous timeline and wall deadlines verified');
} finally {
  const outcomes = await Promise.allSettled(players.map(name => run('client', 'stop', name)));
  for (const result of outcomes) console.log(result.status === 'fulfilled' ? result.value.status : result.reason.message);
  await run('resume', '--target', 'server');
}
