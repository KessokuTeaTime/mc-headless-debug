import { describe, expect, it } from 'vitest';
import { createMinecraftJavaAdapter } from './index.js';
import { resolveHostBackend } from './host-backends.js';

const spec = {
  gameVersion: '1.21.1',
  javaVersion: 21,
  packageDirectory: '/adapter',
  bridgeSourceDirectory: '/bridge',
  loaders: {
    fabric: {
      id: 'fabric',
      displayName: 'Fabric',
      version: '0.19.3',
      installCommand: 'fabric',
      profileRegex: 'fabric',
      metadata: 'fabric.mod.json',
      bridgeArtifact: 'fabric.jar',
      bridgeTask: ':fabric:shadowJar'
    }
  }
};

describe('Minecraft Java runtime adapter', () => {
  it('declares the complete bridge contract', () => {
    const adapter = createMinecraftJavaAdapter(spec, 'fabric');

    expect(adapter.manifest.id).toBe('minecraft-java/1.21.1/fabric');
    expect(adapter.manifest.requirements.java).toBe(21);
    expect(adapter.manifest.capabilities).toContain('world.publish');
    expect(adapter.manifest.capabilities).toContain('player.list');
    expect(adapter.manifest.capabilities).toContain('runtime.lifecycle');
    expect(adapter.manifest.capabilities).toContain('audio.inspect');
    expect(adapter.manifest.capabilities).toContain('wait.frames');
    expect(adapter.manifest.capabilities).toContain('input.dispatch');
    expect(adapter.manifest.capabilities).toContain('input.state');
    expect(adapter.manifest.capabilities).toContain('world.inspect');
    expect(adapter.manifest.capabilities).toContain('block.inspect');
    expect(adapter.manifest.capabilities).toContain('player.get');
    expect(adapter.manifest.capabilities).toContain('player.inventory');
    expect(adapter.manifest.capabilities).toContain('window.resize');
  });

  it('rejects unknown loaders', () => {
    expect(() => createMinecraftJavaAdapter(spec, 'neoforge'))
      .toThrow('Unknown Minecraft 1.21.1 loader: neoforge');
  });

  it('publishes configured game ports from Docker runtimes', async () => {
    const backend = resolveHostBackend('macos');
    const process = await backend.launchJava(
      'java',
      ['-version'],
      '/state/runtime',
      {},
      { dockerImage: 'mchd-test', dockerPlatform: 'linux/amd64', publishPorts: [25565], containerMemoryMiB: 4096 },
      { projectRoot: '/project', runtimeDirectory: '/state/runtime', port: 25570 }
    );

    expect(process.args).toContain('127.0.0.1:25570:65000');
    expect(process.args).toContain('127.0.0.1:25565:25565');
    expect(process.args).toContain('linux/amd64');
    expect(process.args[process.args.indexOf('--memory') + 1]).toBe('4096m');
    expect(process.args).toContain('/state:/state');
  });

  it('isolates and silences native virtual desktops', async () => {
    const backend = resolveHostBackend('native');
    const process = await backend.launchJava(
      'java',
      ['-version'],
      '/state/a/runtime',
      { LIBGL_ALWAYS_SOFTWARE: '1', ALSOFT_DRIVERS: 'pulse', SDL_AUDIO_DRIVER: 'alsa' },
      {},
      { projectRoot: '/project', runtimeDirectory: '/state/a/runtime', port: 25570 }
    );

    expect(process.args.slice(0, 2)).toEqual([
      '--auto-servernum',
      '--server-args=-screen 0 1280x1024x24 -nolisten tcp -noreset'
    ]);
    expect(process.env).toMatchObject({
      HOME: '/state/a/runtime/desktop/home',
      XDG_RUNTIME_DIR: '/state/a/runtime/desktop/run',
      ALSOFT_DRIVERS: 'null',
      SDL_AUDIODRIVER: 'dummy',
      SDL_AUDIO_DRIVER: 'dummy',
      ALSA_CONFIG_PATH: '/state/a/runtime/desktop/config/alsa.conf',
      PULSE_SERVER: 'unix:/dev/null',
      PIPEWIRE_REMOTE: '/dev/null',
      LIBGL_ALWAYS_SOFTWARE: '1'
    });
  });

  it('assigns independent silent desktops to concurrent Docker clients', async () => {
    const backend = resolveHostBackend('docker');
    const first = await backend.launchJava(
      'java', ['-version'], '/state/client-a/runtime', {},
      { dockerImage: 'mchd-test' },
      {
        projectRoot: '/project',
        runtimeDirectory: '/state/client-a/runtime',
        port: 25570
      }
    );
    const second = await backend.launchJava(
      'java', ['-version'], '/state/client-b/runtime', {},
      { dockerImage: 'mchd-test' },
      {
        projectRoot: '/project',
        runtimeDirectory: '/state/client-b/runtime',
        port: 25571
      }
    );
    const envValue = (args: string[], key: string) => args.find(
      (value) => value.startsWith(`${key}=`)
    );

    expect(first.args).toContain('--init');
    expect(first.args).not.toContain('/project:/project');
    expect(first.args).toContain('/state/client-a:/state/client-a');
    expect(envValue(first.args, 'MCHD_DISPLAY'))
      .not.toBe(envValue(second.args, 'MCHD_DISPLAY'));
    expect(envValue(first.args, 'HOME')).toBe('HOME=/state/client-a/runtime/desktop/home');
    expect(envValue(first.args, 'ALSOFT_DRIVERS')).toBe('ALSOFT_DRIVERS=null');
    expect(envValue(first.args, 'SDL_AUDIODRIVER')).toBe('SDL_AUDIODRIVER=dummy');
    expect(envValue(first.args, 'SDL_AUDIO_DRIVER')).toBe('SDL_AUDIO_DRIVER=dummy');
    expect(envValue(first.args, 'ALSA_CONFIG_PATH')).toBe('ALSA_CONFIG_PATH=/state/client-a/runtime/desktop/config/alsa.conf');
    expect(first.stopCommand?.args).toEqual([
      'stop', '--time', '5', expect.stringMatching(/^mchd-[0-9a-f]{12}$/)
    ]);
    expect(first.stopCommand?.args.at(-1)).not.toBe(second.stopCommand?.args.at(-1));
  });

  it('translates only filesystem paths when starting a WSL game', async () => {
    const backend = resolveHostBackend('wsl');
    backend.mapPath = async path => `/mnt/c${path}`;
    const { args } = await backend.launchJava('java', [], '/work', { ALSOFT_DRIVERS: 'pipewire' }, {}, {
      projectRoot: '/work', runtimeDirectory: '/work/runtime', port: 25570
    });
    expect(args).toEqual(expect.arrayContaining([
      'ALSA_CONFIG_PATH=/mnt/c/work/runtime/desktop/config/alsa.conf', 'ALSOFT_DRIVERS=null',
      'SDL_AUDIO_DRIVER=dummy', 'SDL_AUDIODRIVER=dummy', 'PULSE_SERVER=unix:/dev/null', 'PIPEWIRE_REMOTE=/dev/null'
    ]));
  });

  it('rejects invalid Docker game ports', async () => {
    const backend = resolveHostBackend('macos');

    await expect(backend.launchJava(
      'java',
      [],
      '/runtime',
      {},
      { dockerImage: 'mchd-test', publishPorts: [70000] },
      { projectRoot: '/project', runtimeDirectory: '/runtime', port: 25570 }
    )).rejects.toThrow('publishPorts must contain TCP port numbers from 1 to 65535');
  });
});
