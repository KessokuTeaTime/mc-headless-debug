import { setTimeout as delay } from 'node:timers/promises';
import type { Command } from 'commander';
import { z } from 'zod';
import { lab } from './lab.js';

export function registerLab(program: Command) {
  const command = program.command('lab').description('Schedule isolated clients across mod projects');
  for (const action of ['warm', 'run', 'status', 'stop', 'watch'] as const) {
    const sub = command.command(`${action} <file>`).option('--jobs <names...>', 'select named jobs');
    if (action === 'run')
      sub.option('--changed', 'run new or changed inputs').option('--failed', 'retry failed jobs');
    if (action === 'watch') sub.option('--interval-ms <ms>', 'delay between input scans', Number, 5000);
    sub.action(async (file, { intervalMs, ...selection }) => {
      if (action !== 'watch') {
        const result = await lab({ action, file, ...selection });
        console.log(JSON.stringify(result, null, 2));
        if ('passed' in result && !result.passed) process.exitCode = 1;
        return;
      }
      const interval = z.int().min(500).max(3600000).parse(intervalMs);
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        // Do not interrupt a running suite while it owns clients. Drain the batch before exiting.
        while (!controller.signal.aborted) {
          const result = await lab({ action: 'run', file, ...selection, changed: true });
          if ('report' in result) console.log(JSON.stringify(result));
          if ('passed' in result) process.exitCode = result.passed ? 0 : 1;
          await delay(interval, undefined, { signal: controller.signal }).catch((error) => {
            if (!controller.signal.aborted) throw error;
          });
        }
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
    });
  }
}
