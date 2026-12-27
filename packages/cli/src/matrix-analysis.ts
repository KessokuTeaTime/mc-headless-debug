import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { canvas } from './visual.js';
import { writeJson } from './sessions.js';

type Value = string | number | boolean;
interface Row {
  params: Record<string, Value>;
  passed: boolean;
  assertionFailed: boolean;
  output: string | undefined;
  files: string[];
}

function associations(rows: Row[]) {
  const failures = rows.filter(row => !row.passed).length;
  if (!failures || failures === rows.length) return [];
  const scores = [];
  for (const axis of Object.keys(rows[0]!.params)) {
    const groups = new Map<Value, { total: number; failed: number }>();
    for (const row of rows) {
      const value = row.params[axis]!;
      const group = groups.get(value) ?? { total: 0, failed: 0 };
      group.total++;
      if (!row.passed) group.failed++;
      groups.set(value, group);
    }
    if (groups.size < 2) continue;
    for (const [value, { total, failed }] of groups) {
      const otherTotal = rows.length - total;
      const otherFailed = failures - failed;
      const gap = failed / total - otherFailed / otherTotal;
      if (gap > 0) scores.push({ axis, value, failed, total, otherFailed, otherTotal, gap });
    }
  }
  return scores.sort((a, b) => b.gap - a.gap || b.total - a.total);
}

interface Change { path: string; before: unknown; after: unknown }
function fields(before: unknown, after: unknown, changes: Change[], path = '') {
  if (before === after) return;
  if (before && after && typeof before === 'object' && typeof after === 'object' && Array.isArray(before) === Array.isArray(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const get = (obj: object) => Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
      fields(get(before), get(after), changes, `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`);
    }
  } else changes.push({ path, before, after });
}

function thumbnail(sheet: PNG, image: PNG, column: number, row: number) {
  const scale = Math.min(320 / image.width, 180 / image.height, 1);
  const width = Math.floor(image.width * scale), height = Math.floor(image.height * scale);
  const left = column * 320 + Math.floor((320 - width) / 2);
  const top = row * 180 + Math.floor((180 - height) / 2);
  for (let y = 0; y < height; y++) {
    const line = Math.floor(y / scale) * image.width;
    for (let x = 0; x < width; x++) {
      const offset = (line + Math.floor(x / scale)) * 4;
      sheet.data.writeUInt32LE(image.data.readUInt32LE(offset), ((top + y) * sheet.width + left + x) * 4);
    }
  }
}

async function motion(path: string) {
  try { return PNG.sync.read(await readFile(`${path}.motion`)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function clusters(mask: PNG) {
  const { width, height, data } = mask;
  const regions = [];
  const queue: number[] = [];
  // Consume the mask only after its PNG has been saved.
  for (let start = 0; start < width * height; start++) {
    if (!data[start * 4 + 3]) continue;
    let left = width, top = height, right = 0, bottom = 0, pixels = 0;
    queue.push(start);
    data[start * 4 + 3] = 0;
    while (queue.length) {
      const p = queue.pop()!, x = p % width, y = Math.floor(p / width);
      pixels++;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
        const next = p + dy * width + dx;
        if (!data[next * 4 + 3]) continue;
        data[next * 4 + 3] = 0;
        queue.push(next);
      }
    }
    regions.push({ x: left, y: top, width: right - left + 1, height: bottom - top + 1, pixels });
  }
  return { count: regions.length, largest: regions.sort((a,b) => b.pixels - a.pixels).slice(0, 32) };
}

async function visualDelta(base: PNG, image: PNG, path: string, first?: PNG, second?: PNG) {
  const width = Math.max(base.width, image.width), height = Math.max(base.height, image.height);
  const mask = new PNG({ width, height });
  const a = canvas(base, width, height).data, b = canvas(image, width, height).data;
  const m1 = first && canvas(first, width, height).data, m2 = second && canvas(second, width, height).data;
  pixelmatch(a, b,
    mask.data, width, height, { threshold: 0, includeAA: true, diffMask: true });
  const resized = base.width !== image.width || base.height !== image.height;
  let pixels = 0, ignored = 0, alphaChanged = 0, appeared = 0, disappeared = 0;
  let left = width, top = height, right = 0, bottom = 0;
  for (let i = 0; i < width * height; i++) {
    const offset = i * 4 + 3;
    if (m1?.[offset] || m2?.[offset]) {
      mask.data[offset] = 0;
      ignored++;
      continue;
    }
    if (a[offset] !== b[offset]) {
      alphaChanged++;
      if (!a[offset]) appeared++;
      if (!b[offset]) disappeared++;
      mask.data[offset - 3] = mask.data[offset] = 255;
    }
    if (!mask.data[offset]) continue;
    pixels++;
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  if (!pixels) return { pixels, resized, ignored };
  await writeFile(path, PNG.sync.write(mask));
  return { pixels, resized, ignored, alphaChanged, appeared, disappeared, regions: clusters(mask),
    mask: path, bounds: { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } };
}

export async function analyzeMatrix(directory: string, rows: Row[]) {
  const first = rows.findIndex(row => row.passed && row.output);
  const reference = first < 0 ? rows.findIndex(row => row.output) : first;
  const base = rows[reference];
  const lastAxis = Object.keys(rows[0]!.params).at(-1)!;
  const columns = Math.min(8, new Set(rows.map(row => row.params[lastAxis])).size);
  const sheets = [];
  const details = rows.map(({ params, passed }, index) => ({ row: index + 1, params, passed, differences: [] as unknown[] }));
  for (const file of new Set(rows.flatMap(row => row.files))) {
    const source = base?.output && base.files.includes(file) ? await readFile(join(base.output, file)) : undefined;
    const visual = file.endsWith('.png');
    const image = visual && source ? PNG.sync.read(source) : undefined;
    const firstMask = image && base?.output ? await motion(join(base.output, file)) : undefined;
    const json: unknown = !visual && source ? JSON.parse(source.toString()) : undefined;
    const sheet = visual ? new PNG({ width: columns * 320, height: Math.ceil(rows.length / columns) * 180 }) : undefined;
    for (const [index, row] of rows.entries()) {
      const changes = details[index]!.differences;
      if (!row.output || !row.files.includes(file)) {
        if (source) changes.push({ file, missing: true });
        continue;
      }
      const path = join(row.output, file);
      if (!source) changes.push({ file, added: true });
      if (sheet) {
        const current = index === reference && image ? image : PNG.sync.read(await readFile(path));
        thumbnail(sheet, current, index % columns, Math.floor(index / columns));
        if (image && index !== reference) {
          const delta = await visualDelta(image, current, join(directory, `diff-${index + 1}-${file}`), firstMask, await motion(path));
          if (delta.pixels || delta.resized || delta.ignored) changes.push({ file, ...delta });
        }
      } else if (source && index !== reference) {
        const edits: Change[] = [];
        fields(json, JSON.parse(await readFile(path, 'utf8')), edits);
        if (edits.length) changes.push({ file, edits });
      }
    }
    if (sheet) {
      const path = join(directory, `sheet-${file}`);
      await writeFile(path, PNG.sync.write(sheet));
      sheets.push({ file, path, columns });
    }
  }
  const analysis = join(directory, 'analysis.json');
  const summary = { referenceRow: reference < 0 ? null : reference + 1, sheets,
    associations: associations(rows.filter(row => row.passed || row.assertionFailed)) };
  await writeJson(analysis, { ...summary, rows: details });
  return { analysis, ...summary };
}
