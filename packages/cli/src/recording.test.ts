import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { recordSuccessfulRpc, recording } from './recording.js';

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mchd-recording-'));
  roots.push(root);
  await mkdir(join(root, '.mchd'), { recursive: true });
  const config = join(root, 'mchd.config.yaml');
  await writeFile(config, [
    'schemaVersion: 1',
    'projectRoot: .',
    'artifacts: artifacts',
    'runtime:',
    '  adapter: test',
    'endpoint:',
    '  tokenFile: .mchd/token',
    ''
  ].join('\n'));
  return {
    options: { config, session: 'playthrough' },
    destination: {
      artifacts: join(root, 'artifacts', 'sessions', 'playthrough', 'client'),
      session: 'playthrough',
      target: 'client'
    }
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('recording', () => {
  it('binds slot references and coordinates to the observing player only', async () => {
    const { options, destination } = await fixture();
    const bob = { ...destination, target: 'bob', artifacts: join(destination.artifacts, '..', 'bob') };
    await recording(options, 'start');
    const slot = { ref: 'same', x: 10, y: 20, width: 16, height: 16 };
    await recordSuccessfulRpc(destination, 'gui.inspect', {}, { slots: [{ ...slot, index: 0 }] });
    await recordSuccessfulRpc(bob, 'gui.observe', {}, { gui: { slots: [{ ...slot, index: 53 }] } });
    await recordSuccessfulRpc(destination, 'gui.click', { ref: 'same', button: 0 }, {});
    await recordSuccessfulRpc(bob, 'gui.hover', { x: 26, y: 21 }, {});
    await recordSuccessfulRpc(bob, 'gui.click', { x: 25, y: 21, button: 1 }, {});
    await recordSuccessfulRpc(bob, 'gui.click', { x: 25, y: 21, button: 0 }, {});
    await recordSuccessfulRpc(bob, 'gui.slot', { operation: 'drag', slots: [53, 4] }, { handled: true });
    await recording(options, 'stop');
    const output = join(destination.artifacts, '..', 'slots.yaml');
    await recording(options, 'export', output);
    expect(parse(await readFile(output, 'utf8')).steps.map((s: { with: unknown }) => s.with)).toEqual([
      { slot: 0, button: 0 }, { x: 26, y: 21 }, { slot: 53, button: 1 }, { x: 25, y: 21, button: 0 },
      { operation: 'drag', slots: [53, 4] }
    ]);
  });
  it('records successful actions with stable selectors and tick timing while excluding probes and secrets', async () => {
    const { options, destination } = await fixture();
    await recording(options, 'start');
    await recordSuccessfulRpc(destination, 'gui.inspect', {}, {
      lifecycle: { tick: 10 },
      widgets: [{ ref: 'stale-1', message: 'Play', visible: true, active: true }]
    });
    await recordSuccessfulRpc(destination, 'runtime.status', {}, { tick: 11 });
    await recordSuccessfulRpc(destination, 'gui.click', { ref: 'stale-1', button: 0 }, { tick: 13, handled: true });
    await recordSuccessfulRpc(destination, 'server.command', { command: 'item replace block 0 0 0 container.0 with stone' }, { tick: 15 });
    await recordSuccessfulRpc(destination, 'chat.send', { token: 'do-not-record', message: 'secret' }, { tick: 16 });
    await recording(options, 'stop');

    const output = join(destination.artifacts, '..', 'scenario.yaml');
    const exported = await recording(options, 'export', output);
    expect(exported).toMatchObject({ session: 'playthrough', output, steps: 3 });
    const scenario = parse(await readFile(output, 'utf8'));
    expect(scenario.steps).toEqual([
      { target: 'client', call: 'wait.ticks', with: { ticks: 3 }, timeoutMs: 30_000 },
      { target: 'client', call: 'gui.click', with: { text: 'Play', button: 0 }, timeoutMs: 30_000 },
      { target: 'client', call: 'server.command', with: { command: 'item replace block 0 0 0 container.0 with stone' }, timeoutMs: 30_000 }
    ]);
  });

  it('exports world reopening, virtual controls and timed input but not trace reads', async () => {
    const {options,destination}=await fixture();
    await recording(options,'start');
    await recordSuccessfulRpc(destination,'world.open',{name:'seeded'},{});
    await recordSuccessfulRpc(destination,'execution.trace',{action:'start'},{});
    await recordSuccessfulRpc(destination,'clock.freeze',{},{});
    await recordSuccessfulRpc(destination,'clock.advance',{ms:125},{});
    await recording(options,'stop');
    const {output}=await recording(options,'export');
    const {steps}=parse(await readFile(String(output),'utf8'));
    expect(steps.map((step:{call:string})=>step.call)).toEqual(['world.open','clock.freeze','clock.advance']);
    expect(steps.at(-1).with.ms).toBe(125);
  });

  it('allows only one active recorder per managed session', async () => {
    const { options } = await fixture();
    await recording(options, 'start');
    await expect(recording(options, 'start')).rejects.toThrow('already active');
    await recording(options, 'stop');
    await expect(recording({ config: options.config }, 'start')).rejects.toThrow('managed session');
  });
});
