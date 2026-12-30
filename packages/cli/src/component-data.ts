// Component patches use registry-aware NBT, not JSON. Keep typed numeric tokens
// (including 64-bit integers) intact and never interpolate unparsed log text.
export type ComponentData = Record<string, string>;

const resource = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const bare = /^[a-zA-Z0-9_.+-]+$/;
const invalid = () => new Error('Unsupported or incomplete component SNBT');

// Split only at this depth: names, lore and nested inventories may contain commas.
export function parts(text: string, open: string, close: string) {
  if (!text.startsWith(open) || !text.endsWith(close)) throw invalid();
  const rows: string[] = [];
  const ends: string[] = [];
  let start = 1, quote = '';
  for (let i = 1; i < text.length - 1; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{' || c === '[') {
      if (ends.length >= 64) throw invalid();
      ends.push(c === '{' ? '}' : ']');
    } else if (c === '}' || c === ']') {
      if (ends.pop() !== c) throw invalid();
    } else if (!ends.length && c === ',') {
      rows.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || ends.length) throw invalid();
  const last = text.slice(start, -1).trim();
  if (last) rows.push(last);
  else if (rows.length) throw invalid();
  return rows;
}

function unquote(text: string) {
  if (bare.test(text)) return text;
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text.length < 2 || !text.endsWith(quote)) throw invalid();
  let result = '';
  for (let i = 1; i < text.length - 1; i++) {
    const c = text[i]!;
    if (c === quote) throw invalid();
    if (c !== '\\') result += c;
    else {
      const escaped = text[++i];
      if (i >= text.length - 1 || (escaped !== quote && escaped !== '\\')) throw invalid();
      result += escaped;
    }
  }
  return result;
}

export function fields(text: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const field of parts(text, '{', '}')) {
    const match = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[\w.+-]+)\s*:\s*(.+)$/.exec(field);
    if (!match) throw invalid();
    const key = unquote(match[1]!);
    if (Object.hasOwn(result, key)) throw invalid();
    result[key] = match[2]!;
  }
  return result;
}

function canonical(value: string): string {
  if (value.startsWith('{')) {
    const entries = fields(value);
    return '{' + Object.keys(entries).sort().map(k => `${JSON.stringify(k)}:${canonical(entries[k]!)}`).join(',') + '}';
  }
  if (value.startsWith('[')) {
    const prefix = /^\[([BIL]);/i.exec(value)?.[1]?.toUpperCase();
    const list = parts(prefix ? '[' + value.slice(3) : value, '[', ']');
    return '[' + (prefix ? prefix + ';' : '') + list.map(canonical).join(',') + ']';
  }
  if (value === 'true' || value === 'false') return value === 'true' ? '1b' : '0b';
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[bsLfd]?$/i.test(value)) {
    return value.replace(/[bslfd]$/i, suffix => suffix.toLowerCase() === 'l' ? 'L' : suffix.toLowerCase());
  }
  return JSON.stringify(unquote(value));
}

export function componentData(text: string): ComponentData {
  if (text === '{}') return {};
  if (text.length > 32768 || /[\x00-\x1f\x7f\u2028\u2029]/.test(text)) throw invalid();
  const command = text.startsWith('[');
  const entries = command ? parts(text, '[', ']').map(entry => {
    const match = /^(!?[a-z0-9_.:/-]+)(?:\s*=\s*(.+))?$/.exec(entry);
    if (!match || match[1]!.startsWith('!') !== (match[2] === undefined)) throw invalid();
    return [match[1]!, match[2] ?? '{}'] as const;
  }) : Object.entries(fields(text));
  const result: ComponentData = {};
  for (const [key, raw] of entries) {
    const removed = key.startsWith('!');
    const id = removed ? key.slice(1) : key;
    const name = id.includes(':') ? id : `minecraft:${id}`;
    if (!resource.test(name) || Object.hasOwn(result, name) || Object.hasOwn(result, `!${name}`)) throw invalid();
    const value = canonical(raw);
    if (removed && value !== '{}') throw invalid();
    result[removed ? `!${name}` : name] = value;
  }
  return result;
}

export function componentArgument(data: ComponentData) {
  const keys = Object.keys(data);
  if (!keys.length) return '';
  return '[' + keys.sort().map(key => key.startsWith('!') ? key : `${key}=${data[key]}`).join(',') + ']';
}
