import { bytecode } from './bytecode.js';
import type { BehaviorInjection } from './behavior-source.js';

export async function inspectTargets(sites: BehaviorInjection[], jar?: string, dependencies: string[] = [], mappings?: string, namespace?: string) {
  const lookup = jar && await bytecode([jar, ...dependencies], mappings, namespace);
  const checks = [];
  const prior: Array<{
    id: number; className: string; method: string; descriptor: string | undefined;
    handler: string | undefined; file: string; injector: string | undefined;
    sliced: boolean; cancellable: boolean;
    points: Array<{ at: string | undefined; target: string | undefined; ordinal: number }>;
  }> = [];
  for (const site of sites) {
    const { className, method, selector, injector, annotation = '' } = site;
    const result = lookup ? await lookup(className, method) : null;
    const descriptors = result?.matches.map(member => member.descriptor) ?? [];
    const descriptor = selector?.slice(method.length);
    const member = result?.matches.find(item => descriptor ? item.descriptor === descriptor : descriptors.length === 1);
    const status = !jar ? 'unchecked' : !result ? 'unresolved-class' : member ? member.owner === className ? 'matched' : 'inherited'
      : !descriptor && descriptors.length > 1 ? 'overloaded' : result.incomplete ? 'incomplete-hierarchy'
      : !descriptors.length ? 'missing-method' : 'descriptor-mismatch';
    const points = [...annotation.matchAll(/@?\bAt\s*\(((?:"[^"]*"|[^"()])*)\)/g)].map(match => {
      const body = match[1]!;
      const at = body.match(/(?:^|value\s*=)\s*"([^"]+)"/)?.[1];
      const target = body.match(/target\s*=\s*"([^"]+)"/)?.[1];
      const ordinal = Number(body.match(/ordinal\s*=\s*(-?\d+)/)?.[1] ?? -1);
      const hits = member && target && /^L[^;]+;[^:()]+[:(]/.test(target) && ['INVOKE','FIELD'].includes(at ?? '') && !/\b(?:slice|opcode)\s*=/.test(annotation)
        ? member.instructions.filter(i => i === target).length : undefined;
      return { at, target, ordinal, hits, available: hits === undefined ? undefined : hits > Math.max(0, ordinal) };
    });
    const cancellable = /cancellable\s*=\s*true/.test(annotation);
    const sliced = /\bslice\s*=/.test(annotation);
    const peers = prior.filter(other => other.className === className && other.method === method && other.file !== site.source &&
      (!descriptor || !other.descriptor || descriptor === other.descriptor));
    const conflicts = peers.map(other => {
      const same = !sliced && !other.sliced && points.some(p => p.at && other.points.some(q => p.at === q.at && p.target === q.target && p.ordinal === q.ordinal));
      const risk = same && injector === 'Redirect' && other.injector === 'Redirect' ? 'competing-redirects'
        : same && (cancellable || other.cancellable) ? 'cancellation-order' : same ? 'shared-point' : 'review-method';
      return { peer: other.id, risk, experiment: `Compare ${other.handler} alone, ${site.handler} alone and both with the same scenario.` };
    });
    prior.push({ id: checks.length, className, method, descriptor, handler: site.handler, file: site.source, points, sliced, cancellable, injector });
    checks.push({ id: checks.length, className, method, descriptor, handler: site.handler, file: site.source, line: site.line,
      injector, points, cancellable, sliced, status, descriptors, conflicts,
      declaredBy: member?.owner,
      breakpoint: status === 'matched' ? { className, method, descriptor: descriptor || descriptors[0] } : undefined });
  }
  return checks;
}
