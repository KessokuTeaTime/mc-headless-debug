import { describe, expect, it } from 'vitest';
import {
  checkModRequirements,
  parseModMetadata,
  satisfiesVersion,
  type ParsedModMetadata,
} from './mod-requirements.js';

const neoforgeMetadata = `
modLoader = "javafml"
loaderVersion = "[4,)"

[[mods]]
modId = "verticality"
version = "4.2.0"

[[dependencies.verticality]]
modId = "neoforge"
type = "required"
versionRange = "[26.3.0.119,)"
side = "CLIENT"

[[dependencies.verticality]]
modId = "minecraft"
type = "required"
versionRange = "[26.3,26.4)"
side = "CLIENT"

[[dependencies.verticality]]
modId = "cloth_config"
type = "required"
versionRange = "[26.3.172,)"
side = "CLIENT"

[[dependencies.verticality]]
modId = "raised"
type = "optional"
versionRange = "[6.0.3,)"
side = "CLIENT"

[[dependencies.verticality]]
modId = "server_support"
type = "required"
side = "SERVER"
`;

describe('parseModMetadata', () => {
  it('normalizes Fabric IDs, provides, required versions, and nested JARs', () => {
    const parsed = parseModMetadata([
      {
        path: '/mods/api.jar!/fabric.mod.json',
        content: JSON.stringify({
          id: 'fabric-api',
          provides: ['fabric-resource-loader-v0'],
          depends: { fabricloader: '>=0.20.0', minecraft: ['26.3', '26.4'] },
          jars: [{ file: 'META-INF/jars/module.jar' }],
        }),
      },
    ]);

    expect(parsed).toEqual([
      {
        source: '/mods/api.jar',
        loader: 'fabric',
        ids: ['fabric-api'],
        provides: ['fabric-resource-loader-v0'],
        dependencies: [
          { id: 'fabricloader', version: '>=0.20.0', optional: false, serverOnly: false },
          { id: 'minecraft', version: '26.3 || 26.4', optional: false, serverOnly: false },
        ],
        bundlesDependencies: true,
      },
    ]);
  });

  it('normalizes required NeoForge dependencies and ignores optional/server-only requirements', () => {
    const [parsed] = parseModMetadata([
      {
        path: '/mods/verticality.jar!/META-INF/neoforge.mods.toml',
        content: neoforgeMetadata,
      },
    ]);

    expect(parsed).toMatchObject({
      source: '/mods/verticality.jar',
      loader: 'neoforge',
      ids: ['verticality'],
      dependencies: [
        { id: 'neoforge', version: '[26.3.0.119,)', optional: false, serverOnly: false },
        { id: 'minecraft', version: '[26.3,26.4)', optional: false, serverOnly: false },
        { id: 'cloth_config', version: '[26.3.172,)', optional: false, serverOnly: false },
        { id: 'raised', version: '[6.0.3,)', optional: true, serverOnly: false },
        { id: 'server_support', optional: false, serverOnly: true },
      ],
    });
  });

  it('marks NeoForge jar-in-jar metadata without guessing embedded mod IDs', () => {
    const [parsed] = parseModMetadata([
      { path: '/mods/verticality.jar!/META-INF/neoforge.mods.toml', content: neoforgeMetadata },
      { path: '/mods/verticality.jar!/META-INF/jarjar/metadata.json', content: '{"jars":[]}' },
    ]);

    expect(parsed?.bundlesDependencies).toBe(true);
  });

  it('does not classify server-only or malformed Fabric metadata', () => {
    expect(
      parseModMetadata([
        { path: '/mods/server.jar!/fabric.mod.json', content: '{"id":"server","environment":"server"}' },
        { path: '/mods/broken.jar!/fabric.mod.json', content: '{' },
      ]),
    ).toEqual([]);
  });
});

describe('checkModRequirements', () => {
  it('reports an incompatible loader, missing runtime mod, and ignores optional/server-only mods', () => {
    const mods = parseModMetadata([
      {
        path: '/mods/verticality.jar!/META-INF/neoforge.mods.toml',
        content: neoforgeMetadata,
      },
    ]);

    expect(
      checkModRequirements(mods, {
        loader: 'neoforge',
        minecraftVersion: '26.3',
        loaderVersion: '26.3.0.76',
      }),
    ).toEqual([
      {
        kind: 'incompatible-version',
        id: 'neoforge',
        requiredBy: 'verticality',
        required: '[26.3.0.119,)',
        actual: '26.3.0.76',
      },
      {
        kind: 'missing-dependency',
        id: 'cloth_config',
        requiredBy: 'verticality',
        version: '[26.3.172,)',
      },
    ]);
  });

  it('honors provided IDs and suppresses opaque nested dependencies conservatively', () => {
    const consumer: ParsedModMetadata = {
      source: '/mods/consumer.jar',
      loader: 'fabric',
      ids: ['consumer'],
      provides: [],
      dependencies: [{ id: 'provided-api', optional: false, serverOnly: false }],
      bundlesDependencies: false,
    };
    const bundled: ParsedModMetadata = {
      source: '/mods/bundled.jar',
      loader: 'fabric',
      ids: ['bundled'],
      provides: [],
      dependencies: [{ id: 'embedded-library', optional: false, serverOnly: false }],
      bundlesDependencies: true,
    };
    const provider: ParsedModMetadata = {
      source: '/mods/provider.jar',
      loader: 'fabric',
      ids: ['provider'],
      provides: ['provided-api'],
      dependencies: [],
      bundlesDependencies: false,
    };

    expect(checkModRequirements([consumer, bundled, provider], { loader: 'fabric' })).toEqual([]);
  });

  it('reports wrong-loader JARs and duplicate IDs from separate JARs', () => {
    const first: ParsedModMetadata = {
      source: '/mods/one.jar',
      loader: 'fabric',
      ids: ['same'],
      provides: [],
      dependencies: [],
      bundlesDependencies: false,
    };
    const second = { ...first, source: '/mods/two.jar' };
    const neo = { ...first, source: '/mods/neo.jar', loader: 'neoforge' as const, ids: ['neo'] };

    expect(checkModRequirements([first, second, neo], { loader: 'fabric' })).toEqual([
      { kind: 'wrong-loader', source: '/mods/neo.jar', expected: 'fabric', actual: ['neoforge'] },
      { kind: 'duplicate-id', id: 'same', sources: ['/mods/one.jar', '/mods/two.jar'] },
    ]);
  });
});

describe('satisfiesVersion', () => {
  it.each([
    ['26.3.0.119', '[26.3.0.119,)', true],
    ['26.3.0.76', '[26.3.0.119,)', false],
    ['26.3', '[26.3,26.4)', true],
    ['26.4', '[26.3,26.4)', false],
    ['0.20.1', '>=0.20 <0.21', true],
    ['26.2.0.32-beta', '[26.2.0.32-beta,)', true],
    ['1.21.1', '1.21.x', true],
    ['opaque', '${version}', undefined],
  ] as const)('%s against %s is %s', (actual, requirement, expected) => {
    expect(satisfiesVersion(actual, requirement)).toBe(expected);
  });
});
