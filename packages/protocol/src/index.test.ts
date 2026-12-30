import { describe, expect, it } from 'vitest';
import { projectConfigSchema, scenarioSchema } from './index.js';

describe('projectConfigSchema', () => {
  it('applies deterministic defaults', () => {
    const config = projectConfigSchema.parse({
      schemaVersion: 1,
      runtime: {
        adapter: 'minecraft-java/26.2/fabric'
      },
      endpoint: {}
    });

    expect(config.runtime).toEqual({
      adapter: 'minecraft-java/26.2/fabric',
      backend: 'native',
      options: {}
    });
    expect(config.endpoint.port).toBe(25570);
    expect(config.adapters).toEqual({});
  });
});

describe('RPC timeouts', () => {
  it('applies defaults and accepts explicit long-running calls', () => {
    const defaultStep = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'default timeout',
      steps: [{ call: 'world.create' }]
    }).steps[0];
    const longStep = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'long timeout',
      steps: [{ call: 'world.create', timeoutMs: 600_000 }]
    }).steps[0];

    expect(defaultStep).toMatchObject({ timeoutMs: 30_000 });
    expect(longStep).toMatchObject({ timeoutMs: 600_000 });
    expect(() => scenarioSchema.parse({
      schemaVersion: 1,
      name: 'invalid timeout',
      steps: [{ call: 'world.create', timeoutMs: 600_001 }]
    })).toThrow();
  });
});

describe('scenarioSchema', () => {
  it('rejects unknown bridge calls', () => {
    expect(() => scenarioSchema.parse({
      schemaVersion: 1,
      name: 'bad scenario',
      steps: [{ call: 'invalid' }]
    })).toThrow();
  });

  it('preserves the case of the block interaction RPC and rejects malformed segments', () => {
    const scenario = { schemaVersion: 1, name: 'open chest', steps: [{ call: 'player.useBlock' }] };
    expect(scenarioSchema.parse(scenario).steps[0]).toMatchObject({ call: 'player.useBlock' });
    for (const call of ['Player.useBlock', 'player.UseBlock', 'player..useBlock', 'player.use Block']) {
      expect(scenarioSchema.safeParse({ ...scenario, steps: [{ call }] }).success).toBe(false);
    }
  });
  it('accepts namespaced adapter calls', () => {
    const scenario = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'adapter extension',
      steps: [{ call: 'neoforge.registry.dump' }]
    });
    expect(scenario.steps[0]).toMatchObject({ call: 'neoforge.registry.dump' });
  });

  it('accepts targets, parallel calls, result assertions, and barriers', () => {
    const scenario = scenarioSchema.parse({
      schemaVersion: 1,
      name: 'multiplayer',
      steps: [
        {
          parallel: [
            {
              target: 'alice',
              call: 'gui.inspect',
              assert: { path: 'screen', equals: 'InventoryScreen' },
              saveAs: 'alice-inventory'
            },
            { target: 'bob', call: 'gui.inspect' }
          ]
        },
        {
          barrier: {
            targets: ['alice', 'bob'],
            condition: 'worldReady'
          }
        }
      ]
    });

    expect(scenario.steps[0]).toMatchObject({
      parallel: [
        { target: 'alice', timeoutMs: 30_000 },
        { target: 'bob', timeoutMs: 30_000 }
      ]
    });
    expect(scenario.steps[1]).toMatchObject({
      barrier: { targets: ['alice', 'bob'], condition: 'worldReady', timeoutMs: 30_000 }
    });
  });

  it('rejects invalid targets and duplicate artifact names', () => {
    expect(() => scenarioSchema.parse({
      schemaVersion: 1,
      name: 'bad target',
      steps: [{ target: '../alice', call: 'gui.inspect' }]
    })).toThrow();
    expect(() => scenarioSchema.parse({
      schemaVersion: 1,
      name: 'duplicate artifacts',
      steps: [
        { call: 'gui.inspect', saveAs: 'inventory' },
        {
          parallel: [
            { target: 'alice', call: 'gui.inspect', saveAs: 'inventory' }
          ]
        }
      ]
    })).toThrow(/Duplicate scenario saveAs/);
  });
});
