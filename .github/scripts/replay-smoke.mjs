import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

// Only run against a disposable, EULA-approved flat server fixture.
const [config, session] = process.argv.slice(2);
assert(config && session, 'Pass a config and session containing a running test server named server');
const cli = fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url));
const exec = promisify(execFile);
const name = `before-${randomUUID()}`;
async function run(...args) {
  const { stdout } = await exec(process.execPath, [cli, ...args, '--session', session, '-c', config]);
  return JSON.parse(stdout);
}
const command = text => run('server', 'command', 'server', text);
async function check(item) {
  const lines = await command('data get block 0 65 0 Items');
  assert(lines.some(line => line.includes(`minecraft:${item}`)), JSON.stringify(lines));
  console.log('Verified server contents:', item);
}
await command('forceload add 0 0');
await command('setblock 0 65 0 chest');
await command('item replace block 0 65 0 container.0 with diamond 12');
await check('diamond');
await run('snapshot', 'create', name);
await assert.rejects(run('snapshot', 'create', name));
await run('record', 'start');
await command('item replace block 0 65 0 container.0 with emerald 3');
await run('record', 'stop');
await check('emerald');
console.log(await run('scenario', 'export'));
await run('snapshot', 'restore', name);
await check('diamond');
await run('replay');
await check('emerald');
console.log('Checkpoint and replay passed:', name);
