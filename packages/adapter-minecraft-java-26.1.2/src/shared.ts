import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMinecraftJavaAdapter,
  type MinecraftAdapterSpec
} from '@mc-headless-debug/adapter-minecraft-java-runtime';

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(packageDirectory, '..', '..');
const spec: MinecraftAdapterSpec = {
  gameVersion: '26.1.2',
  javaVersion: 25,
  dockerPlatform: 'linux/amd64',
  packageDirectory,
  bridgeSourceDirectory: join(
    repositoryRoot,
    'adapters',
    'minecraft-java',
    '26.1.2',
    'bridge'
  ),
  loaders: {
    fabric: {
      id: 'fabric',
      displayName: 'Fabric',
      version: '0.19.3',
      installCommand: 'fabric',
      installerUrl: 'https://maven.fabricmc.net/net/fabricmc/fabric-installer/1.0.3/fabric-installer-1.0.3.jar',
      installerArguments: [
        'client',
        '-dir',
        '{minecraftDirectory}',
        '-mcversion',
        '26.1.2',
        '-loader',
        '0.19.3'
      ],
      profileRegex: '.*fabric-loader-0\\.19\\.3-26\\.1\\.2.*',
      metadata: 'fabric.mod.json',
      bridgeArtifact: 'fabric.jar',
      bridgeTask: ':fabric:shadowJar'
    },
    neoforge: {
      id: 'neoforge',
      displayName: 'NeoForge',
      version: '26.1.2.86',
      installCommand: 'neoforge',
      installerUrl: 'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.1.2.86/neoforge-26.1.2.86-installer.jar',
      profileRegex: '.*neoforge-26\\.1\\.2\\.86.*',
      metadata: 'META-INF/neoforge.mods.toml',
      bridgeArtifact: 'neoforge.jar',
      bridgeTask: ':neoforge:shadowJar'
    }
  }
};

export function createMinecraft2612Adapter(loader: 'fabric' | 'neoforge') {
  return createMinecraftJavaAdapter(spec, loader);
}
