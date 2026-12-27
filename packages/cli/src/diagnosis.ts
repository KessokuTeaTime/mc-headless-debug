import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientStatus } from './sessions.js';
import { inspectMod, type InspectionFrame } from './intelligence.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const MAX_TAIL_BYTES = 256 * 1024;
const LAUNCH_CLOCK_SKEW_MS = 5_000;
const MAX_EVIDENCE_PER_FINDING = 3;

export type DiagnosisKind =
  | 'missing-mod-dependency'
  | 'duplicate-mod'
  | 'incompatible-mod'
  | 'mixin-failure'
  | 'java-version'
  | 'download-failure'
  | 'out-of-memory'
  | 'graphics'
  | 'docker'
  | 'game-crash';

export interface DiagnosisEvidence {
  file: string;
  /** Byte offset of the beginning of the bounded excerpt. */
  offset: number;
  excerpt: string;
}

export interface DiagnosisFinding {
  kind: DiagnosisKind;
  severity: 'error' | 'warning';
  title: string;
  explanation: string;
  action: string;
  /** Loader IDs, mod names, versions, mixin configs, or artifacts found in the evidence. */
  hints: string[];
  evidence: DiagnosisEvidence[];
}

export interface DiagnosisReport {
  session: string;
  target: string;
  startedAt: string;
  status: ClientStatus;
  inspected: string[];
  findings: DiagnosisFinding[];
  frames: InspectionFrame[];
}

type ClientRecord = {
  startedAt: string;
  status: ClientStatus;
  logOffset?: number;
  error?: { message?: string };
};

type LogSource = {
  file: string;
  text: string;
  offset: number;
  mtimeMs: number;
};

type Candidate = {
  source: LogSource;
  line: number;
  context: string;
};

type FindingDefinition = Omit<DiagnosisFinding, 'hints' | 'evidence'> & {
  matches: (line: string, context: string) => boolean;
};

const DEFINITIONS: FindingDefinition[] = [
  {
    kind: 'missing-mod-dependency', severity: 'error',
    title: 'A required mod dependency is missing',
    explanation: 'Fabric or NeoForge could not satisfy a mandatory mod dependency.',
    action: 'Install the dependency and version range named below for this Minecraft loader/version, then relaunch.',
    matches: (line) =>
      /(?:requires|depends on).{0,180}(?:which is missing|but it is missing|not installed|\[missing\])/i.test(line)
      || /missing or unsupported mandatory dependenc(?:y|ies)/i.test(line)
      || /actual version\s*:\s*['"]?\[?missing\]?/i.test(line)
      || /mandatory dependency.{0,120}(?:missing|not found)/i.test(line)
  },
  {
    kind: 'duplicate-mod', severity: 'error',
    title: 'The same mod is installed more than once',
    explanation: 'The loader found duplicate mod IDs or duplicate copies of a mod.',
    action: 'Keep one compatible JAR for each reported mod ID and remove the duplicate copy from the mods directory.',
    matches: (line) => /(?:found )?duplicate mods?|duplicatemodexception|duplicate versions? for mod id|modresolutionexception:.*duplicate/i.test(line)
  },
  {
    kind: 'incompatible-mod', severity: 'error',
    title: 'Installed mods are incompatible',
    explanation: 'The loader rejected a mod version, a conflict between mods, or a mod for another game/loader version.',
    action: 'Replace or remove the named mod so every mod targets the configured Minecraft version and loader.',
    matches: (line) =>
      /incompatible mod set|some of your mods are incompatible/i.test(line)
      || /(?:mod |version ).{0,100}(?:is incompatible with|conflicts with|breaks)\b/i.test(line)
      || /expected range\s*:.*actual version\s*:(?!\s*['"]?\[?missing)/i.test(line)
      || /requires version .{0,80}(?:but|however).{0,80}(?:present|installed)/i.test(line)
      || /mod file .* is for (?:a )?(?:different|unsupported).{0,40}(?:loader|minecraft)/i.test(line)
      || /needs language provider .{1,80} to load|is not a valid mod file/i.test(line)
  },
  {
    kind: 'mixin-failure', severity: 'error',
    title: 'A mod mixin failed to apply',
    explanation: 'Mixin transformation or injection failed while a mod was modifying Minecraft classes.',
    action: 'Use the mixin config/mod hint below to update or remove the responsible mod; also verify its loader and Minecraft version.',
    matches: (line) => /mixinapplyerror|mixintransformererror|invalidmixinexception|mixin.*failed during apply|critical injection failure|injectionerror/i.test(line)
  },
  {
    kind: 'java-version', severity: 'error',
    title: 'The Java runtime version is incompatible',
    explanation: 'A class was compiled for another Java release, or the game/loader explicitly requires a different Java release.',
    action: 'Check the game JDK and mod toolchain. If the trace points to ASM ClassReader, update the launcher or transformer that reads the bytecode.',
    matches: (line) =>
      /unsupportedclassversionerror|class file has wrong version|compiled by a more recent version of the java runtime/i.test(line)
      || /class file version \d+(?:\.\d+)?.{0,100}(?:recognizes|supported|requires)/i.test(line)
      || /unsupported class file major version \d+/i.test(line)
      || /(?:requires|need(?:s)?) java (?:version )?\d{1,2}(?:\s|\+| or (?:newer|later|above))/i.test(line)
  },
  {
    kind: 'download-failure', severity: 'error',
    title: 'A required download failed',
    explanation: 'Minecraft, the loader, an installer, or a library could not be downloaded or verified.',
    action: 'Check DNS/proxy/TLS access to the reported host, then retry; for 404 or checksum errors, verify the configured game and loader versions.',
    matches: (line, context) =>
      /(?:failed|unable|could not) to download|download (?:has )?failed/i.test(line)
      || /(?:checksum|hash) (?:mismatch|verification failed)|unexpected end of (?:file|stream)/i.test(line)
      || /(?:http|status)(?: response)?(?: code)?[: ]+(?:403|404|429|5\d\d)\b/i.test(line)
      || (!isOfflineAuthenticationNoise(context)
        && /(?:unknownhostexception|sslhandshakeexception|connectexception|sockettimeoutexception)/i.test(line))
  },
  {
    kind: 'out-of-memory', severity: 'error',
    title: 'The runtime ran out of memory',
    explanation: 'The JVM or container exhausted its configured memory.',
    action: 'Increase the JVM/container memory limit or reduce memory-heavy mods and resource packs; inspect heap usage before increasing limits repeatedly.',
    matches: (line) => /outofmemoryerror|java heap space|gc overhead limit exceeded|native memory allocation.*failed|cannot allocate memory|oomkilled|killed process \d+.*java/i.test(line)
  },
  {
    kind: 'graphics', severity: 'error',
    title: 'Minecraft could not initialize graphics',
    explanation: 'LWJGL, OpenGL, EGL, GLX, or the virtual display failed during startup.',
    action: 'Verify the backend image has the required Mesa/LWJGL libraries and working virtual display; keep software rendering enabled for headless Docker runs.',
    matches: (line) => /glfw error 6554\d|failed to create (?:the )?(?:opengl|glx|egl).*context|could not initialize class org\.lwjgl\.opengl|no opengl context|libgl error|egl_not_initialized|glx: failed|couldn.?t set pixel format|couldn.?t create window|failed to initialize graphics window|x error of failed request.*(?:glx|opengl)/i.test(line)
  },
  {
    kind: 'docker', severity: 'error',
    title: 'The Docker backend failed',
    explanation: 'Docker could not start or prepare the managed runtime container.',
    action: 'Apply the daemon/image/network/mount fix named in the evidence, then restart the managed instance.',
    matches: (line) => /cannot connect to the docker daemon|error during connect.*docker|permission denied.*docker(?:\.sock| daemon)|no such image|pull access denied|requested access to the resource is denied|manifest (?:unknown|does not exist)|no matching manifest|exec format error|docker: error response from daemon|network .* not found|port is already allocated|bind source path does not exist|mounts denied|container .* is not running|failed to create (?:shim task|task for container)|oci runtime create failed|no space left on device|read-only file system/i.test(line)
  }
];

/** Diagnose startup failures for one managed session target. */
export async function diagnose(options: TargetOptions): Promise<DiagnosisReport> {
  if (!options.session || !options.target) {
    throw new Error('Diagnosis requires both session and target for a managed instance');
  }
  const config = await readTargetConfig(options);
  const stateDirectory = join(config.projectRoot, '.mchd', 'sessions', options.session, options.target);
  const record = await readRecord(join(stateDirectory, 'client.json'));
  const startedAtMs = Date.parse(record.startedAt);
  if (!Number.isFinite(startedAtMs)) throw new Error('Managed instance has an invalid launch timestamp');

  const sources: LogSource[] = [];
  const runtime = await readTail(join(config.artifacts, 'runtime.log'), 'runtime.log', record.logOffset);
  if (runtime && runtime.mtimeMs >= startedAtMs - LAUNCH_CLOCK_SKEW_MS) {
    const current = record.logOffset === undefined ? currentRuntimeTail(runtime, startedAtMs, record.error?.message) : runtime;
    if (current.text) sources.push(current);
  }

  const latest = await readTail(join(stateDirectory, 'game', 'logs', 'latest.log'), 'logs/latest.log');
  if (latest && latest.mtimeMs >= startedAtMs - LAUNCH_CLOCK_SKEW_MS) sources.push(latest);

  const crash = await latestCrashReport(join(stateDirectory, 'game', 'crash-reports'), startedAtMs);
  if (crash) sources.push(crash);

  const findings = DEFINITIONS.flatMap((definition) => {
    if (definition.kind === 'docker' && !['docker','macos'].includes(config.runtime.backend)) return [];
    const candidates = findCandidates(sources, definition);
    if (candidates.length === 0) return [];
    return [{
      kind: definition.kind,
      severity: definition.severity,
      title: definition.title,
      explanation: definition.explanation,
      action: definition.action,
      hints: extractHints(candidates),
      evidence: candidates.slice(0, MAX_EVIDENCE_PER_FINDING).map(toEvidence)
    } satisfies DiagnosisFinding];
  });

  if (crash && !findings.length) {
    const lines = crash.text.split('\n');
    const cause = lines.findIndex(line => /^[\w.$]+(?:Exception|Error)(?:$|:)/.test(line));
    const frame = lines.findIndex((line, index) => index > cause && /^\s+at (?!java\.|jdk\.)/.test(line));
    if (cause >= 0) findings.push({
      kind:'game-crash', severity:'error', title:'Minecraft reported an unclassified crash',
      explanation:'The crash report names the exception but does not establish which mod caused it.',
      action:'Inspect the first game frame and reproduce with a source breakpoint.', hints:[],
      evidence:[cause,frame].filter(index=>index>=0).map(line=>toEvidence({source:crash,line,context:lines[line]!}))
    });
  }

  // A loader's generic "incompatible mod set" header accompanies its more
  // useful missing/duplicate dependency report. Do not report that header as
  // a second root cause unless independent compatibility evidence remains.
  const preciseLoaderFailure = findings.some(({ kind }) =>
    kind === 'missing-mod-dependency' || kind === 'duplicate-mod');
  const filtered = preciseLoaderFailure
    ? findings.filter((finding) => finding.kind !== 'incompatible-mod'
      || finding.evidence.some(({ excerpt }) =>
        /is incompatible with|conflicts with|breaks|requires version .{0,80}(?:but|however).{0,80}(?:present|installed)|different.*(?:loader|minecraft)/i.test(excerpt)))
    : findings;

  const stack = [crash, ...sources.filter(item=>item!==crash)].flatMap(source =>
    source?.text.split('\n').filter(line=>/^\s*at\s+/.test(line)).slice(0,200) ?? []).join('\n');
  const frames = stack && (crash || filtered.length || record.status==='crashed')
    ? (await inspectMod(config, [], stack)).frames : [];
  return {
    frames,
    session: options.session,
    target: options.target,
    startedAt: record.startedAt,
    status: record.status,
    inspected: sources.map(({ file }) => file),
    findings: filtered
  };
}

async function readRecord(path: string): Promise<ClientRecord> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value !== 'object'
    || !('startedAt' in value) || typeof value.startedAt !== 'string'
    || !('status' in value) || typeof value.status !== 'string') {
    throw new Error('Managed instance record is invalid');
  }
  return value as ClientRecord;
}

async function readTail(path: string, file: string, start = 0): Promise<LogSource | undefined> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size === 0) return undefined;
    if (start >= metadata.size) return undefined;
    const length = Math.min(metadata.size - start, MAX_TAIL_BYTES);
    let offset = metadata.size - length;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    let skip = 0;
    if (offset > start) {
      const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
      if (newline < 0) return undefined;
      skip = newline + 1;
      offset += skip;
    }
    const text = buffer.toString('utf8', skip, bytesRead);
    return { file, text, offset, mtimeMs: metadata.mtimeMs };
  } finally {
    await handle.close();
  }
}

async function latestCrashReport(directory: string, startedAtMs: number): Promise<LogSource | undefined> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const reports: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.txt')) continue;
    try {
      const metadata = await stat(join(directory, entry.name));
      if (metadata.mtimeMs >= startedAtMs - LAUNCH_CLOCK_SKEW_MS) {
        reports.push({ name: entry.name, mtimeMs: metadata.mtimeMs });
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  reports.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
  const report = reports[0];
  return report
    ? readTail(join(directory, report.name), `crash-reports/${report.name}`)
    : undefined;
}

function currentRuntimeTail(source: LogSource, startedAtMs: number, error?: string): LogSource {
  const lines = source.text.split('\n');
  if (error) {
    const anchor = error.trim().split(/\r?\n/, 1)[0]?.slice(0, 120);
    if (anchor) {
      const index = lines.findLastIndex((line) => line.includes(anchor));
      if (index >= 0) return sliceSource(source, lines, index);
    }
  }

  const timestamps = inferLineTimestamps(lines, source.mtimeMs);
  const first = timestamps.findIndex((timestamp) =>
    timestamp !== undefined && timestamp >= startedAtMs - LAUNCH_CLOCK_SKEW_MS);
  return first >= 0 ? sliceSource(source, lines, first) : { ...source, text: '' };
}

function inferLineTimestamps(lines: string[], endMs: number): Array<number | undefined> {
  const result: Array<number | undefined> = new Array(lines.length);
  let day = new Date(endMs);
  day.setHours(0, 0, 0, 0);
  let nextClock: number | undefined;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    const absolute = line.match(/\b(20\d\d-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:[.,](\d{1,3}))?/);
    if (absolute) {
      const parsed = Date.parse(`${absolute[1]}T${absolute[2]}.${(absolute[3] ?? '0').padEnd(3, '0')}`);
      if (Number.isFinite(parsed)) result[index] = parsed;
      continue;
    }
    const clock = line.match(/(?:^|\[)(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?(?:\]|\s)/);
    if (!clock) continue;
    const clockMs = Number(clock[1]) * 3_600_000 + Number(clock[2]) * 60_000
      + Number(clock[3]) * 1_000 + Number((clock[4] ?? '0').padEnd(3, '0'));
    if (nextClock !== undefined && clockMs > nextClock + 12 * 3_600_000) {
      day = new Date(day.getTime() - 86_400_000);
    }
    result[index] = day.getTime() + clockMs;
    nextClock = clockMs;
  }
  return result;
}

function sliceSource(source: LogSource, lines: string[], firstLine: number): LogSource {
  const prefix = lines.slice(0, firstLine).join('\n');
  return {
    ...source,
    offset: source.offset + Buffer.byteLength(prefix) + (firstLine > 0 ? 1 : 0),
    text: lines.slice(firstLine).join('\n')
  };
}

function findCandidates(sources: LogSource[], definition: FindingDefinition): Candidate[] {
  const candidates: Candidate[] = [];
  for (const source of sources) {
    const lines = source.text.split('\n');
    for (let line = 0; line < lines.length; line++) {
      const value = lines[line]!;
      const context = lines.slice(Math.max(0, line - 6), line + 7).join(' ');
      if (!definition.matches(value, context)) continue;
      candidates.push({ source, line, context });
      if (candidates.length >= MAX_EVIDENCE_PER_FINDING) return candidates;
    }
  }
  return candidates;
}

function toEvidence(candidate: Candidate): DiagnosisEvidence {
  const lines = candidate.source.text.split('\n');
  const before = lines.slice(0, candidate.line).join('\n');
  return {
    file: candidate.source.file,
    offset: candidate.source.offset + Buffer.byteLength(before) + (candidate.line > 0 ? 1 : 0),
    excerpt: redact(lines.slice(Math.max(0, candidate.line - 1), candidate.line + 2).join(' ')).slice(0, 500)
  };
}

function extractHints(candidates: Candidate[]): string[] {
  const hints = new Set<string>();
  for (const { context } of candidates) {
    const clean = redact(context);
    for (const pattern of [
      /Mod ['"]([^'"]+)['"]\s*\(([-\w.]+)\)\s*([\w.+-]+)?/gi,
      /Mod ID\s*:?\s*['"]?([-\w.]+)['"]?/gi,
      /Requested by\s*:\s*['"]?([-\w.]+)['"]?/gi,
      /(?:^|\s)-\s+([-\w.]+)\s+([\w.+-]+)\s+(?:at|from)\b/gi,
      /Expected range\s*:\s*['"]([^'"]+)['"]/gi,
      /Actual version\s*:\s*['"]([^'"]+)['"]/gi,
      /\b([\w.+-]+\.jar)\b/gi,
      /\b([\w./-]+\.mixins?\.json(?::[\w$.-]+)?)\b/gi,
      /\bclass file version\s+(\d+(?:\.\d+)?)/gi,
      /\b(?:requires|needs?) Java (?:version )?(\d{1,2}(?:\+)?)\b/gi
    ]) {
      for (const match of clean.matchAll(pattern)) {
        const hint = match.slice(1).filter(Boolean).join(' ').trim();
        if (hint && hint.length <= 160) hints.add(hint);
      }
    }
    const requirement = clean.match(/(?:Mod ['"].{1,80}|mod [-\w.]+).{0,160}(?:requires|depends on).{1,120}(?:missing|installed|present)/i)?.[0];
    if (requirement) hints.add(requirement.slice(0, 240));
  }
  return [...hints].slice(0, 12);
}

function isOfflineAuthenticationNoise(value: string): boolean {
  return /(?:authserver|sessionserver)\.mojang\.com|api\.minecraftservices\.com|authentication servers?|failed to (?:verify authentication|log in)|couldn.?t verify username|invalid session|offline (?:mode|account)|microsoft account/i.test(value);
}

function redact(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\b[a-f0-9]{64}\b/gi, '[REDACTED]')
    .replace(/\b(authorization\s*[:=]\s*)(?:bearer\s+)?\S+/gi, '$1[REDACTED]')
    .replace(/\b((?:access|refresh|client|id)?_?token|password|secret|api[-_]?key)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[REDACTED]')
    .replace(/([?&][^=\s&]*(?:token|key|secret|signature|credential)[^=\s&]*=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(--?(?:access[-_]?token|token|password|secret|api[-_]?key)\s+)\S+/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(/[\t\r\n ]+/g, ' ')
    .trim();
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
