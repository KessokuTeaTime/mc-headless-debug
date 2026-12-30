import { z } from 'zod';

export const endpointSchema = z.object({
  host: z.enum(['127.0.0.1', '::1']).default('127.0.0.1'),
  port: z.int().min(1).max(65535).default(25570),
  tokenFile: z.string().default('.mchd/token')
});
export type Endpoint = z.infer<typeof endpointSchema>;

export const adapterIdSchema = z.string()
  .min(1)
  .regex(/^[a-z0-9][a-z0-9./_-]*$/);

export const runtimeSchema = z.object({
  adapter: adapterIdSchema,
  backend: z.string().min(1).default('native'),
  options: z.record(z.string(), z.unknown()).default({})
});
export type RuntimeConfig = z.infer<typeof runtimeSchema>;

export const adapterManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: adapterIdSchema,
  displayName: z.string().min(1),
  engineApi: z.int().positive(),
  target: z.object({
    game: z.string().min(1),
    gameVersion: z.string().min(1),
    loader: z.string().min(1).optional(),
    loaderVersion: z.string().min(1).optional()
  }),
  capabilities: z.array(z.string().min(1)).default([]),
  requirements: z.record(z.string(), z.unknown()).default({})
});
export type AdapterManifest = z.infer<typeof adapterManifestSchema>;

export const projectConfigSchema = z.object({
  schemaVersion: z.literal(1),
  projectRoot: z.string().default('.'),
  artifacts: z.string().default('artifacts'),
  runtime: runtimeSchema,
  endpoint: endpointSchema,
  adapters: z.record(adapterIdSchema, z.string().min(1)).default({})
});
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export const rpcMethodSchema = z.string()
  .min(3)
  .regex(/^[a-z][a-z0-9_-]*(\.[a-z][a-zA-Z0-9_-]*)+$/);
export type RpcMethod = z.infer<typeof rpcMethodSchema>;

export const rpcTimeoutSchema = z.int().positive().max(600_000).default(30_000);

export const scenarioTargetSchema = z.string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
  .refine((target) => target !== '.' && target !== '..', 'Invalid scenario target');

export const scenarioAssertionSchema = z.object({
  path: z.string().min(1).optional(),
  where: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean(), z.null()])).refine(fields => Object.keys(fields).length > 0).optional(),
  equals: z.unknown()
}).strict().refine(
  (assertion) => Object.hasOwn(assertion, 'equals'),
  { message: 'Scenario assertion must specify equals', path: ['equals'] }
).refine(value => !value.where || (typeof value.equals === 'number' && Number.isSafeInteger(value.equals) && value.equals >= 0),
  { message: 'With where, equals must be the expected number of matching rows' });
export type ScenarioAssertion = z.infer<typeof scenarioAssertionSchema>;

export const scenarioCallStepSchema = z.object({
  name: z.string().min(1).optional(),
  target: scenarioTargetSchema.optional(),
  call: rpcMethodSchema,
  with: z.record(z.string(), z.unknown()).default({}),
  timeoutMs: rpcTimeoutSchema,
  saveAs: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).optional(),
  assert: scenarioAssertionSchema.optional()
}).strict();
export type ScenarioCallStep = z.infer<typeof scenarioCallStepSchema>;

export const scenarioParallelStepSchema = z.object({
  name: z.string().min(1).optional(),
  parallel: z.array(scenarioCallStepSchema).min(1)
}).strict();
export type ScenarioParallelStep = z.infer<typeof scenarioParallelStepSchema>;

export const scenarioBarrierSchema = z.object({
  targets: z.array(scenarioTargetSchema).min(2),
  condition: z.string().min(1),
  with: z.record(z.string(), z.unknown()).default({}),
  timeoutMs: rpcTimeoutSchema
}).strict().superRefine((barrier, context) => {
  const seen = new Set<string>();
  for (const [index, target] of barrier.targets.entries()) {
    if (seen.has(target)) {
      context.addIssue({
        code: 'custom',
        message: `Duplicate barrier target: ${target}`,
        path: ['targets', index]
      });
    }
    seen.add(target);
  }
});
export type ScenarioBarrier = z.infer<typeof scenarioBarrierSchema>;

export const scenarioBarrierStepSchema = z.object({
  name: z.string().min(1).optional(),
  barrier: scenarioBarrierSchema
}).strict();
export type ScenarioBarrierStep = z.infer<typeof scenarioBarrierStepSchema>;

export const scenarioStepSchema = z.union([
  scenarioCallStepSchema,
  scenarioParallelStepSchema,
  scenarioBarrierStepSchema
]);
export type ScenarioStep = z.infer<typeof scenarioStepSchema>;

export const scenarioSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string().min(1),
  runtime: runtimeSchema.partial().optional(),
  steps: z.array(scenarioStepSchema).min(1)
}).superRefine((scenario, context) => {
  const saves = new Set<string>();
  for (const [stepIndex, step] of scenario.steps.entries()) {
    const calls = 'parallel' in step ? step.parallel : 'call' in step ? [step] : [];
    for (const [parallelIndex, call] of calls.entries()) {
      if (call.saveAs === undefined) continue;
      const path = 'parallel' in step
        ? ['steps', stepIndex, 'parallel', parallelIndex, 'saveAs']
        : ['steps', stepIndex, 'saveAs'];
      if (saves.has(call.saveAs)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate scenario saveAs: ${call.saveAs}`,
          path
        });
      } else {
        saves.add(call.saveAs);
      }
    }
  }
});
export type Scenario = z.infer<typeof scenarioSchema>;

export const rpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.string().min(1),
  token: z.string().min(1),
  method: rpcMethodSchema,
  params: z.record(z.string(), z.unknown()).default({}),
  timeoutMs: rpcTimeoutSchema
});

export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export const rpcErrorSchema = z.object({
  code: z.int(),
  message: z.string(),
  data: z.unknown().optional()
});

export const rpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.string().min(1),
  result: z.unknown().optional(),
  error: rpcErrorSchema.optional()
}).refine(
  (response) => (
    (response.result !== undefined) !== (response.error !== undefined)
  ),
  'RPC response must contain exactly one of result or error'
);
export type RpcResponse = z.infer<typeof rpcResponseSchema>;
