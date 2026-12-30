import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startDebugger } from '../../packages/cli/dist/debug-worker.js';
import { drainWindow } from '../../packages/cli/dist/write-window.js';
import {
  assist,
  createSession,
  debugJvm,
  readProjectConfig,
  readTimeline,
} from '../../packages/cli/dist/index.js';

const root = await mkdtemp(join(await realpath(tmpdir()), 'mchd-jdi-'));
const options = { config: join(root, 'config.json'), session: 'test', target: 'fixture' };
const dir = join(root, '.mchd', 'sessions', 'test', 'fixture');
let child, close;
try {
  await writeFile(
    join(root, 'Fixture.java'),
    `public class Fixture {
  static int total; int count = 42; String token = "alpha";
  int read(int value) {
    return value + count;
  }
  void run() {
    int n = 7;
    int result = read(n);
    Writer.update(this, result);
    Writer.updateTotal(result);
    Writer.updateToken(this, "secret-" + result);
    if (result == 49) throw new IllegalStateException(); else System.out.println(result);
  }
  public static void main(String[] args) throws Exception {
    int ch;
    while ((ch = System.in.read()) >= 0) {
      if (ch == 'z') Class.forName("Deferred").getMethod("fire").invoke(null);
      else try { new Fixture().run(); } catch (IllegalStateException e) {}
    }
  }
}`,
  );
  await writeFile(
    join(root, 'Writer.java'),
    `class Writer {
  static void update(Fixture target, int value) {
    target.count = value;
  }
  static void updateTotal(int value) {
    Fixture.total += value;
  }
  static void updateToken(Fixture target, String value) {
    target.token = value;
  }
}`,
  );
  await writeFile(
    join(root, 'Deferred.java'),
    `public class Deferred {
  static int pending;
  public static void fire() {
    pending = 9;
  }
}`,
  );
  await writeFile(
    join(root, 'names.tiny'),
    'tiny\t2\t0\tintermediary\tnamed\n' +
      'c\tFixture\tExample\n' +
      '\tf\tI\ttotal\taggregate\n' +
      '\tf\tI\tcount\tscore\n' +
      '\tf\tLjava/lang/String;\ttoken\tsecret\n' +
      '\tm\t()V\trun\twork\n' +
      'c\tWriter\tScribe\n' +
      '\tm\t(LFixture;I)V\tupdate\twriteScore\n',
  );
  execFileSync('javac', ['-g', 'Fixture.java', 'Writer.java', 'Deferred.java'], { cwd: root });
  await writeFile(
    join(root, 'Launcher.java'),
    'class Launcher { public static void main(String[] args) throws Exception { Fixture.main(args); } }',
  );
  execFileSync('javac', ['-g:none', 'Launcher.java'], { cwd: root });
  execFileSync(
    'jar',
    ['cf', 'fixture.jar', 'Fixture.class', 'Writer.class', 'Deferred.class', 'Launcher.class'],
    { cwd: root },
  );
  child = spawn(
    'java',
    [
      '-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:0',
      '-cp',
      'fixture.jar',
      'Launcher',
    ],
    { cwd: root },
  );
  const port = Number(/address: (\d+)/.exec(String((await once(child.stdout, 'data'))[0]))[1]);
  await writeFile(
    options.config,
    JSON.stringify({
      schemaVersion: 1,
      endpoint: {},
      runtime: {
        adapter: 'test/client',
        backend: 'native',
        options: {
          jdwpPort: port,
          debugMappings: 'names.tiny',
          mods: ['fixture.jar'],
          buildCommand: [
            'jar',
            'cf',
            'fixture.jar',
            'Fixture.class',
            'Writer.class',
            'Deferred.class',
            'Launcher.class',
          ],
        },
      },
    }),
  );
  const project = await readProjectConfig(options.config);
  await createSession(project, 'test', 'native');
  await mkdir(join(dir, 'game', 'mods'), { recursive: true });
  await copyFile(join(root, 'fixture.jar'), join(dir, 'game', 'mods', 'fixture.jar'));
  await writeFile(
    join(dir, 'client.json'),
    JSON.stringify({
      session: options.session,
      target: options.target,
      role: 'client',
      status: 'ready',
      startedAt: new Date().toISOString(),
      pid: process.pid,
    }),
  );
  const config = {
    ...project,
    artifacts: join(project.artifacts, 'sessions', 'test', 'fixture'),
    endpoint: { ...project.endpoint, tokenFile: join(dir, 'token') },
  };
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  close = await startDebugger(config, dir, port);
  const call = (action, args = {}) => debugJvm(options, { action, ...args });
  async function stopped(reason) {
    for (let i = 0; i < 100; i++) {
      const state = await call('status');
      if (state.paused) {
        assert.equal(state.hit.reason, reason);
        return state;
      }
      await delay(20);
    }
    assert.fail(`Missing ${reason} stop`);
  }
  const hit = async (reason) => (await stopped(reason)).hit;
  async function drained(minimum) {
    const events = [];
    for (let i = 0; i < 100 && events.length < minimum; i++) {
      events.push(...(await call('drain')).events);
      if (events.length < minimum) await delay(20);
    }
    assert.ok(events.length >= minimum, `Missing trace events (${events.length}/${minimum})`);
    return events;
  }
  await call('method', { className: 'Example', method: 'work' });
  child.stdin.write('a');
  const first = await hit('method');
  assert.equal(first.method, 'work');
  await assert.rejects(call('reload'), /Clear breakpoints/);
  const traced = await assist({ ...options, action: 'inspect' });
  assert.equal(traced.frames[0].className, 'Example');
  const caller = traced.frames.at(-1);
  assert.equal(caller.className, 'Launcher');
  assert.equal(caller.method, 'main');
  assert.equal(caller.line, undefined);
  assert.equal(caller.source, undefined);
  assert.ok((await call('threads')).threads.some((t) => t.id === first.thread));
  assert.equal((await call('stack', { thread: first.thread })).stack[0].className, 'Example');
  assert.equal((await call('fields')).fields.find((f) => f.name === 'count').value, '42');
  await call('clear');
  await call('over');
  assert.equal((await hit('step')).line, 8);
  assert.equal((await call('locals')).locals.find((v) => v.name === 'n').value, '7');
  await call('into');
  assert.equal((await hit('step')).method, 'read');
  await call('out');
  await hit('step');
  await call('exception', { className: 'java.lang.IllegalStateException' });
  await call('resume');
  await hit('exception');
  await call('clear');
  await call('line', { className: 'Example', line: 8 });
  await call('resume');
  child.stdin.write('b');
  assert.equal((await hit('line')).line, 8);
  await call('clear');
  await call('resume');

  await assert.rejects(call('watch', { className: 'Example', field: 'missing' }), /No field missing/);
  const namedWatch = await call('watch', { className: 'Example', field: 'score' });
  assert.deepEqual(
    namedWatch.breakpoints.map(({ action, bound, className, field }) => ({
      action,
      bound,
      className,
      field,
    })),
    [{ action: 'watch', bound: true, className: 'Example', field: 'score' }],
  );
  child.stdin.write('c');
  const initialized = await stopped('watch');
  assert.equal(initialized.hit.method, '<init>');
  assert.equal(initialized.write.before, '0');
  assert.equal(initialized.write.after, '42');
  await call('resume');
  const watched = await stopped('watch');
  assert.equal(watched.hit.className, 'Scribe');
  assert.equal(watched.hit.method, 'writeScore');
  assert.equal(watched.write.className, 'Example');
  assert.equal(watched.write.field, 'score');
  assert.equal(watched.write.before, '42');
  assert.equal(watched.write.after, '49');
  assert.ok(watched.write.object);
  const watchedStack = (await call('stack')).stack;
  assert.equal(watchedStack[0].className, 'Scribe');
  assert.equal(watchedStack[1].className, 'Example');
  assert.equal(
    (await call('fields', { object: watched.write.object })).fields.find((f) => f.name === 'count').value,
    '42',
  );
  assert.deepEqual((await call('clear')).breakpoints, []);
  await call('resume');

  await call('watch', { className: 'Example', field: 'aggregate' });
  child.stdin.write('d');
  const staticWatch = await stopped('watch');
  assert.equal(staticWatch.write.className, 'Example');
  assert.equal(staticWatch.write.field, 'aggregate');
  assert.equal(staticWatch.write.object, undefined);
  await call('clear');
  await call('resume');

  await call('method', { className: 'Example', method: 'work', trace: true });
  await call('line', { className: 'Example', line: 8, trace: true });
  await call('watch', { className: 'Example', field: 'score', trace: true });
  await call('watch', { className: 'Example', field: 'secret', trace: true });
  await call('watch', { className: 'Example', field: 'score' });
  child.stdin.write('e');
  assert.equal((await stopped('watch')).hit.method, '<init>');
  const constructorEvents = await drained(1);
  assert.equal(constructorEvents[0].write.after, '42');
  await call('resume');
  const guarded = await stopped('watch');
  assert.equal(guarded.write.field, 'score');
  const window = await drainWindow(options, 2);
  assert.equal(window.sample, 2);
  assert.equal(window.target, options.target);
  assert.equal(window.overflow, false);
  assert.equal(window.writers.at(-1).field, 'Example.score');
  assert.equal(window.writers.at(-1).writer.className, 'Scribe');
  const [initialToken,...beforeResume] = window.events;
  assert.equal(initialToken.hit.method, '<init>');
  assert.equal(initialToken.write.after, '<redacted:string>');
  assert.deepEqual(
    beforeResume.map((event) => event.hit.reason),
    ['method', 'line', 'watch'],
  );
  await call('resume');
  const afterResume = await drained(1);
  const automatic = [...beforeResume, ...afterResume];
  assert.deepEqual(
    automatic.map((event) => event.hit.reason),
    ['method', 'line', 'watch', 'watch'],
  );
  assert.ok(automatic.every((event) => typeof event.id === 'string' && event.stack.length <= 24));
  assert.ok(automatic.every((event) => !('locals' in event)));
  const tracedScore = automatic.find((event) => event.write?.field === 'score');
  assert.equal(tracedScore.write.className, 'Example');
  assert.equal(tracedScore.hit.className, 'Scribe');
  const tracedSecret = automatic.find((event) => event.write?.field === 'secret');
  assert.equal(tracedSecret.write.before, '<redacted:string>');
  assert.equal(tracedSecret.write.after, '<redacted:string>');
  assert.deepEqual(await call('drain'), { events: [], overflow: false });
  await call('clear');

  await call('method', { className: 'Example', method: 'work', trace: true });
  const deferred = await call('watch', { className: 'Deferred', field: 'pending' });
  assert.equal(deferred.breakpoints.find((point) => point.className === 'Deferred').bound, false);
  child.stdin.write('x'.repeat(205) + 'z');
  const prepared = await stopped('watch');
  assert.equal(prepared.write.className, 'Deferred');
  assert.equal(prepared.write.field, 'pending');
  assert.equal(prepared.write.before, '0');
  assert.equal(prepared.write.after, '9');
  assert.equal(prepared.write.object, undefined);
  assert.equal(prepared.breakpoints.find((point) => point.className === 'Deferred').bound, true);
  const overflow = await call('drain');
  assert.equal(overflow.events.length, 200);
  assert.equal(overflow.overflow, true);
  assert.ok(
    overflow.events.slice(1).every((event, index) => Number(event.id) > Number(overflow.events[index].id)),
  );
  await call('clear');
  await call('resume');

  assert.ok(
    (await readTimeline(options, 100)).some((e) => e.method === 'debug.stop' && e.hit.reason === 'exception'),
  );
  assert.deepEqual((await call('reload')).reloaded, []);
  const src = join(root, 'Fixture.java');
  const original = await readFile(src, 'utf8');
  await writeFile(src, original.replace('value + count', 'value + count + 1'));
  execFileSync('javac', ['-g', 'Fixture.java'], { cwd: root });
  const refresh = await assist({ ...options, action: 'refresh', build: true });
  assert.deepEqual(refresh.reloaded, ['Fixture']);
  assert.deepEqual((await call('reload')).reloaded, []);
  const value = once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
  child.stdin.write('c');
  assert.equal(String((await value)[0]).trim(), '50');
  await writeFile(join(root, 'asset.txt'), 'changed resource');
  execFileSync('jar', ['uf', 'fixture.jar', 'asset.txt'], { cwd: root });
  await assert.rejects(call('reload'), /restart required/);
  await writeFile(src, original.replace('int count = 42', 'int extra; int count = 42'));
  execFileSync('javac', ['-g', 'Fixture.java'], { cwd: root });
  await assert.rejects(
    assist({ ...options, action: 'refresh', build: true }),
    /schema|field|redefin|supported/i,
  );
  const unchanged = once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
  child.stdin.write('d');
  assert.equal(String((await unchanged)[0]).trim(), '50');
  console.log(
    'JDI breakpoints, mapped field watchpoints, bounded traces, deferred prepare, stepping and HotSwap passed',
  );
} finally {
  close?.();
  child?.kill();
  await rm(root, { recursive: true, force: true });
}
