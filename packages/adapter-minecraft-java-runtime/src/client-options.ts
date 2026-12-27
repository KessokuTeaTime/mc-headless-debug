import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function configureClientOptions(
  gameDirectory: string,
  { language, guiScale }: { language?: string; guiScale?: number },
) {
  if (language !== undefined && (typeof language !== 'string' || !/^[a-z0-9_]{2,32}$/.test(language))) {
    throw new Error('language must be a Minecraft locale such as en_us or zh_cn');
  }
  if (guiScale !== undefined && (!Number.isInteger(guiScale) || guiScale < 0 || guiScale > 2147483647)) {
    throw new Error('guiScale must be a non-negative integer (0 selects Auto)');
  }
  const path = join(gameDirectory, 'options.txt');
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  // world.open needs TitleScreen, not the first-run accessibility setup screen.
  // Only skip onboarding in the adapter's isolated game, preserving accessibility settings.
  const lines = text
    .split(/\r?\n/)
    .filter(
      (line) =>
        line &&
        !line.startsWith('onboardAccessibility:') &&
        !(language !== undefined && line.startsWith('lang:')) &&
        !(guiScale !== undefined && line.startsWith('guiScale:')),
    );
  if (language !== undefined) lines.push(`lang:${language}`);
  if (guiScale !== undefined) lines.push(`guiScale:${guiScale}`);
  lines.push('onboardAccessibility:false');
  const updated = `${lines.join('\n')}\n`;
  if (updated === text) return;
  await writeFile(`${path}.tmp`, updated);
  await rename(`${path}.tmp`, path);
}
