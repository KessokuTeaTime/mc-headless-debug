import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProjectConfig } from './config.js';
import { diagnose } from './diagnosis.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(error?: string) {
  const root = await mkdtemp(join(tmpdir(), 'mchd-diagnosis-'));
  roots.push(root);
  const config = join(root, 'mchd.config.yaml');
  await writeFile(config, JSON.stringify({
    schemaVersion: 1,
    runtime: { adapter: 'test/client', backend: 'docker' },
    endpoint: { port: 25_571 }
  }));
  const project = await readProjectConfig(config);
  const state = join(project.projectRoot, '.mchd', 'sessions', 'demo', 'alice');
  const artifacts = join(root, 'artifacts', 'sessions', 'demo', 'alice');
  await mkdir(join(state, 'game', 'logs'), { recursive: true });
  await writeFile(join(state, '..', 'session.json'), JSON.stringify({ session:'demo', backend:'docker' }));
  await mkdir(artifacts, { recursive: true });
  const startedAt = new Date(Date.now() - 1_000).toISOString();
  await writeFile(join(state, 'config.json'), JSON.stringify({
    ...project,
    artifacts,
    endpoint: { ...project.endpoint, port: 25_572, tokenFile: join(state, 'token') }
  }));
  await writeFile(join(state, 'client.json'), JSON.stringify({
    session: 'demo', target: 'alice', status: 'crashed', startedAt,
    ...(error ? { error: { message: error } } : {})
  }));
  return {
    root,
    options: { config, session: 'demo', target: 'alice' },
    state,
    artifacts,
    startedAt
  };
}

describe('managed instance diagnosis', () => {
  it('requires a managed session target', async () => {
    const instance = await fixture();
    await expect(diagnose({ config: instance.options.config }))
      .rejects.toThrow('requires both session and target');
  });

  it('reports a Fabric missing dependency with useful hints and redacted evidence', async () => {
    const instance = await fixture();
    await writeFile(join(instance.state, 'game', 'logs', 'latest.log'), [
      '[12:00:00] [main/ERROR]: Incompatible mod set!',
      "Mod 'Example Tools' (example_tools) 2.3.1 requires version 12.0.0 or later of cloth-config, which is missing!",
      'Authorization: Bearer do-not-return-this-token'
    ].join('\n'));

    const report = await diagnose(instance.options);

    expect(report).toMatchObject({
      session: 'demo', target: 'alice', status: 'crashed',
      inspected: ['logs/latest.log']
    });
    expect(report.findings.map(({ kind }) => kind)).toEqual(['missing-mod-dependency']);
    expect(report.findings[0]).toMatchObject({
      severity: 'error',
      evidence: [{ file: 'logs/latest.log', offset: expect.any(Number) }]
    });
    expect(report.findings[0]?.hints.join(' ')).toContain('Example Tools example_tools 2.3.1');
    expect(JSON.stringify(report)).not.toContain('do-not-return-this-token');
  });

  it('separates unclocked launcher logs by byte offset across restarts', async () => {
    const instance = await fixture();
    const old = '上次启动: java.lang.OutOfMemoryError\n';
    await writeFile(join(instance.state,'client.json'),JSON.stringify({startedAt:instance.startedAt,status:'crashed',logOffset:Buffer.byteLength(old)}));
    await writeFile(join(instance.artifacts,'runtime.log'),old+'InvalidMixinException: bad.mixins.json');
    const report = await diagnose(instance.options);
    expect(report.findings.map(f=>f.kind)).toEqual(['mixin-failure']);
  });

  it('recognizes NeoForge dependency and duplicate-mod reports', async () => {
    const instance = await fixture();
    await writeFile(join(instance.state, 'game', 'logs', 'latest.log'), [
      '[main/ERROR] Missing or unsupported mandatory dependencies:',
      "Mod ID: 'curios', Requested by: 'backpacked', Expected range: '[7.2,)', Actual version: '[MISSING]'",
      'net.neoforged.fml.loading.DuplicateModException: Found duplicate mods:',
      'Mod ID: jei from mod files jei-19.1.0.jar and jei-19.2.0.jar'
    ].join('\n'));

    const report = await diagnose(instance.options);

    expect(report.findings.map(({ kind }) => kind))
      .toEqual(['missing-mod-dependency', 'duplicate-mod']);
    expect(report.findings.flatMap(({ hints }) => hints)).toEqual(expect.arrayContaining([
      'curios', 'backpacked', '[7.2,)', 'jei-19.1.0.jar', 'jei-19.2.0.jar'
    ]));
  });

  it('finds compatibility, mixin, Java, download, memory, and graphics failures in real log forms', async () => {
    const instance = await fixture();
    await writeFile(join(instance.state, 'game', 'logs', 'latest.log'), [
      "Mod 'Iris' (iris) 1.7.0 is incompatible with mod 'Canvas' (canvas) 1.0.0",
      'org.spongepowered.asm.mixin.throwables.MixinApplyError: Mixin [sodium.mixins.json:render.MixinWorldRenderer] from phase [DEFAULT] FAILED during APPLY',
      'java.lang.UnsupportedClassVersionError: Example has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version only recognizes class file versions up to 61.0',
      'Failed to download https://libraries.minecraft.net/example/library.jar: HTTP response code: 503',
      'java.lang.OutOfMemoryError: Java heap space',
      'GLFW error 65542: GLX: Failed to create context: GLXBadFBConfig'
    ].join('\n'));

    const report = await diagnose(instance.options);

    expect(report.findings.map(({ kind }) => kind)).toEqual([
      'incompatible-mod', 'mixin-failure', 'java-version', 'download-failure',
      'out-of-memory', 'graphics'
    ]);
    expect(report.findings.find(({ kind }) => kind === 'mixin-failure')?.hints)
      .toContain('sodium.mixins.json:render.MixinWorldRenderer');
    expect(report.findings.find(({ kind }) => kind === 'java-version')?.hints)
      .toContain('65.0');
  });

  it('uses only the current runtime failure and ignores routine offline authentication noise', async () => {
    const failure = 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock';
    const instance = await fixture(failure);
    await writeFile(join(instance.artifacts, 'runtime.log'), [
      'net.fabricmc.loader.impl.discovery.ModResolutionException: Found duplicate mods:',
      failure,
      'Error: permission denied while trying to connect to the Docker daemon socket'
    ].join('\n'));
    await writeFile(join(instance.state, 'game', 'logs', 'latest.log'), [
      "Couldn't verify username because authentication servers are unavailable",
      'java.net.UnknownHostException: sessionserver.mojang.com'
    ].join('\n'));

    const report = await diagnose(instance.options);

    expect(report.inspected).toEqual(['runtime.log', 'logs/latest.log']);
    expect(report.findings.map(({ kind }) => kind)).toEqual(['docker']);
  });

  it('retains the exception and first game frame when no specific cause is known', async () => {
    const instance = await fixture();
    const crashes = join(instance.state,'game','crash-reports');
    await mkdir(crashes);
    await writeFile(join(crashes,'crash.txt'), 'Description: Render Frame\njava.lang.IndexOutOfBoundsException: Index 0\n\tat java.base/java.util.ArrayList.get(ArrayList.java:428)\n\tat net.minecraft.ChatComponent.forEachLine(ChatComponent.java:102)');
    const source = join(instance.root,'src','main','java','net','minecraft');
    await mkdir(source,{recursive:true});
    await writeFile(join(source,'ChatComponent.java'),'package net.minecraft; class ChatComponent {}');
    const report = await diagnose(instance.options);
    expect(report.frames).toContainEqual(expect.objectContaining({className:'net.minecraft.ChatComponent',line:102,source:expect.stringContaining('ChatComponent.java')}));
    expect(report.findings[0]?.kind).toBe('game-crash');
    expect(report.findings[0]?.evidence[1]?.excerpt).toContain('ChatComponent.java:102');
  });

  it('inspects only the newest crash report associated with the latest launch', async () => {
    const instance = await fixture();
    const crashes = join(instance.state, 'game', 'crash-reports');
    await mkdir(crashes, { recursive: true });
    await writeFile(join(crashes, 'crash-2026-12-24_10.00.00-client.txt'),
      'org.spongepowered.asm.mixin.injection.throwables.InjectionError: Critical injection failure in old.mixins.json');
    const newest = join(crashes, 'crash-2026-12-24_10.00.01-client.txt');
    await writeFile(newest, [
      '---- Minecraft Crash Report ----',
      'java.lang.OutOfMemoryError: GC overhead limit exceeded'
    ].join('\n'));
    const future = new Date(Date.now() + 1_000);
    await utimes(newest, future, future);

    const report = await diagnose(instance.options);

    expect(report.inspected).toContain('crash-reports/crash-2026-12-24_10.00.01-client.txt');
    expect(report.findings.map(({ kind }) => kind)).toEqual(['out-of-memory']);
  });
});
