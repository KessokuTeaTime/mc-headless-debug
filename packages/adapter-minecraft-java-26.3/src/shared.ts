import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMinecraftJavaAdapter,
  type MinecraftAdapterSpec
} from '@mc-headless-debug/adapter-minecraft-java-runtime';

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(packageDirectory, '..', '..');
const spec: MinecraftAdapterSpec = {
  gameVersion: '26.3',
  javaVersion: 25,
  dockerPlatform: 'linux/amd64',
  packageDirectory,
  bridgeSourceDirectory: join(
    repositoryRoot,
    'adapters',
    'minecraft-java',
    '26.3',
    'bridge'
  ),
  loaders: {
    fabric: {
      id: 'fabric',
      displayName: 'Fabric',
      version: '0.20.1',
      installCommand: 'fabric',
      profileRegex: '.*fabric-loader-0\\.20\\.1-26\\.3.*',
      metadata: 'fabric.mod.json',
      bridgeArtifact: 'fabric.jar',
      bridgeTask: ':fabric:shadowJar'
    },
    neoforge: {
      id: 'neoforge',
      displayName: 'NeoForge',
      version: '26.3.0.119',
      installCommand: 'neoforge',
      installerUrl: 'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.119/neoforge-26.3.0.119-installer.jar',
      profileRegex: '.*neoforge-26\\.3\\.0\\.119.*',
      metadata: 'META-INF/neoforge.mods.toml',
      bridgeArtifact: 'neoforge.jar',
      bridgeTask: ':neoforge:shadowJar'
    }
  }
};

export function createMinecraft263Adapter(loader: 'fabric' | 'neoforge') {
  return createMinecraftJavaAdapter(spec, loader);
}
