#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { rpcMethodSchema } from '@mc-headless-debug/protocol';
import {
  createSession, getClientStatus, listSessions, readProjectConfig, readTargetConfig, RpcClient,
  startClient, stopClient, stopSession, observe, actionSchema, act, waitForGame, runScenarioFile, compareContainers, containerOptions,
  watchContainer, watchOptions,
  control, controlSchema, readTimeline, snapshot, forkSnapshot, investigate, investigationSchema, recording, debugJvm, debugSchema,
  regress, regressionSchema, network, networkSchema, consistency, consistencySchema,
  explain, explainSchema,
  conflict, verifyConflict,
  lab, labSchema, behavior, behaviorSchema, cause, causeSchema,
  repro, reproSchema,
  inquire, inquirySchema,
  initializeProject, initSchema, smoke, probe, probeSchema, onboard, onboardSchema,
  focus, focusSchema,
  audio, audioSchema,
  service, serviceSchema, iterationSchema,
  animation, animationRequestSchema, clock, clockSchema,
  runDoctor, diagnose, prefetch, warmup, pruneSession, burstSchema, captureBurst, assist, assistSchema
} from '@mc-headless-debug/cli';
const targetSchema = {
  config: z.string().default('mchd.config.yaml'),
  session: z.string().optional(),
  target: z.string().optional()
};
const timeoutSchema = z.int().positive().max(600_000).default(30_000);
const inputEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('key'),
    key: z.int().min(0),
    scancode: z.int().min(0).default(0),
    action: z.enum(['press', 'release', 'repeat']),
    modifiers: z.int().min(0).default(0),
    delayTicks: z.int().min(0).default(0)
  }),
  z.object({
    type: z.literal('text'),
    text: z.string(),
    modifiers: z.int().min(0).default(0),
    delayTicks: z.int().min(0).default(0)
  }),
  z.object({
    type: z.literal('mouseMove'),
    x: z.number(),
    y: z.number(),
    space: z.enum(['gui', 'window']).default('gui'),
    delayTicks: z.int().min(0).default(0)
  }),
  z.object({
    type: z.literal('mouseButton'),
    button: z.int().min(0),
    action: z.enum(['press', 'release']),
    modifiers: z.int().min(0).default(0),
    delayTicks: z.int().min(0).default(0)
  }),
  z.object({
    type: z.literal('mouseScroll'),
    xOffset: z.number().default(0),
    yOffset: z.number(),
    delayTicks: z.int().min(0).default(0)
  })
]);

const server = new McpServer({
  name: 'mc-headless-debug',
  version: JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
});

server.registerTool('minecraft_clock', {
  description: 'Control client animation time independently of tick stepping and wall deadlines. Freeze, advance, change rate, break at elapsed ms, wait, clear or resume.',
  inputSchema: {...targetSchema, request:clockSchema,timeoutMs:timeoutSchema}
}, async ({request,timeoutMs,...options}) => ({
  content: [{type:'text',text:JSON.stringify(await clock(options,request,timeoutMs))}]
}));

server.registerTool('minecraft_animation', {
  description: 'Capture scheduled frames with optional key taps and curve assertions, analyze an existing capture, or compare two manifests at matching virtual times.',
  inputSchema: {...targetSchema, request:animationRequestSchema}
}, async ({request,...options}) => {
  const result = await animation(options,request);
  return {isError:'equal' in result && !result.equal,content:[{type:'text',text:JSON.stringify(result)}]};
});

server.registerTool('minecraft_behavior', {
  description: 'Locate HUD elements in a PNG, plan controlled mod experiments from source, or run trusted vanilla, individual and combined probes with bounded conflict isolation.',
  inputSchema: behaviorSchema.shape
}, async options => {
  const result = await behavior(options);
  return { isError: 'passed' in result && !result.passed, content: [{type:'text', text:JSON.stringify(result)}] };
});

server.registerTool('minecraft_lab', {
  description: 'Inspect a multi-project lab, warm one-use clients, run trusted jobs or stop idle clients. Use changed or failed with run. Warm and run can launch games and execute project code.',
  inputSchema: labSchema.shape
}, async options => {
  const result = await lab(options);
  return { isError: 'passed' in result && !result.passed, content: [{type:'text', text:JSON.stringify(result)}] };
});

server.registerTool('minecraft_explain', {
  description: 'Read saved regression reports, gui.trace captures, diagnosis JSON or JVM stacks. Map callers and injected handlers to source directories and contrast versions or loaders for the same suite. Never starts Minecraft.',
  inputSchema: explainSchema.shape
}, async options => ({ content: [{ type: 'text', text: JSON.stringify(await explain(options)) }] }));

server.registerTool('minecraft_assist', {
  description: 'Inspect source and mod metadata, plan or verify a feature (hud checks F1 fade and restoration), diff report files or refresh a trusted mod. Build and restart only on explicit request.',
  inputSchema: assistSchema.shape
}, async options => {
  const result = await assist(options);
  return { isError: 'passed' in result && result.passed === false, content: [{type:'text', text:JSON.stringify(result)}] };
});

server.registerTool('minecraft_audio', {
  description: 'Inspect sound or capture the silent game mix. Launch with audioCapture first. Record a duration or start then stop. Slice and spectrum accept a saved WAV without a client. Set inline for audio (up to 10 seconds) or a PNG.',
  inputSchema: { ...targetSchema, request: audioSchema, inline: z.boolean().default(false) }
}, async ({ request, inline, ...options }) => {
  const result = await audio(options, request);
  const summary = { type: 'text' as const, text: JSON.stringify(result) };
  if (!inline || !['record', 'stop', 'slice', 'spectrum'].includes(request.action)) return { content: [summary] };
  const { path, durationMs } = z.object({ path: z.string(), durationMs: z.number() }).parse(result);
  if (request.action === 'spectrum') {
    return { content: [summary, { type: 'image', mimeType: 'image/png', data: (await readFile(path)).toString('base64') }] };
  }
  if (durationMs > 10_000) {
    return { content: [summary, { type: 'text', text: 'Saved WAV; use slice with at most 10000 ms for inline audio.' }] };
  }
  return { content: [summary, { type: 'audio', mimeType: 'audio/wav', data: (await readFile(path)).toString('base64') }] };
});

server.registerTool('minecraft_burst', {
  description: 'Capture a reference and consecutive render frames, optionally tapping a GLFW key once. Does not freeze tick or wall clocks.',
  inputSchema: { ...targetSchema, ...burstSchema.shape }
}, async ({frames,key,...options}) => ({
  content: [{type:'text', text:JSON.stringify(await captureBurst(options,{frames,key}))}]
}));

server.registerTool('minecraft_environment', {
  description: 'Check configuration and prerequisites, warm dependencies by launching a disposable game, diagnose a session target, or preview/prune stopped private installations.',
  inputSchema: { ...targetSchema, action: z.enum(['doctor', 'prefetch', 'warmup', 'diagnose', 'prune']), adapter: z.string().min(1).optional(),
    check: z.boolean().optional(), apply: z.boolean().default(false), timeoutMs: z.int().positive().default(900000) }
}, async ({ action, apply, timeoutMs, ...options }) => {
  let result: unknown;
  let isError = false;
  if (action === 'doctor') {
    const checks = await runDoctor(options.config);
    isError = checks.some(check => check.status === 'error');
    result = checks;
  } else if (action === 'prefetch') {
    result = await prefetch(options.config, options.adapter, options.check);
  } else if (action === 'warmup') {
    const launch = await warmup(options.config, timeoutMs);
    isError = !launch.ready;
    result = launch;
  } else if (action === 'diagnose') result = await diagnose(options);
  else {
    if (!options.session) throw new Error('Prune requires a session');
    result = await pruneSession(await readProjectConfig(options.config), options.session, apply);
  }
  return { isError, content: [{type:'text', text:JSON.stringify(result)}] };
});

server.registerTool(
  'minecraft_session',
  {
    description: 'Manage persistent sessions. Supply session except for list; supply target for client actions. Starting a client does not imply game readiness.',
    inputSchema: {
      ...targetSchema,
      action: z.enum(['list', 'create', 'startClient', 'startServer', 'clientStatus', 'stopClient', 'stopSession']),
      connect: z.string().optional(),
      audioCapture: z.boolean().optional().describe('Enable silent OpenAL loopback on startClient; does not start recording.'),
      username: z.string().optional(),
      jar: z.string().optional().describe('Local server JAR. Requires previously accepted eula.txt; use the CLI for first launch.'),
      mods: z.array(z.string()).optional(),
      backend: z.string().min(1).optional()
    }
  },
  async ({ config, action, session, target, backend, username, connect, audioCapture, jar, mods }) => {
    const project = await readProjectConfig(config);
    let result;
    if (action === 'list') {
      result = await listSessions(project);
    } else {
      if (!session) throw new Error('session is required');
      if (action === 'create') {
        result = await createSession(project, session, backend ?? project.runtime.backend);
      } else if (action === 'stopSession') {
        result = await stopSession(project, session);
      } else {
        if (!target) throw new Error('target is required');
        if (action === 'startServer') {
          if (!jar) throw new Error('jar is required');
          result = await startClient(project, session, target, { server: { jar, mods, eula: false } });
        } else if (action === 'startClient') {
          result = await startClient(project, session, target, { username, connect, audioCapture });
        } else {
          const control = action === 'clientStatus' ? getClientStatus : stopClient;
          result = await control(project, session, target);
        }
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  }
);

server.registerTool(
  'minecraft_call',
  {
    description: 'Call any authenticated MC Headless Debug bridge capability',
    inputSchema: {
      method: rpcMethodSchema,
      params: z.record(z.string(), z.unknown()).default({}),
      ...targetSchema,
      timeoutMs: timeoutSchema
    }
  },
  async ({ method, params, timeoutMs, ...options }) => {
    const project = await readTargetConfig(options);
    const client = await RpcClient.fromEndpoint(project.endpoint);
    const result = await client.call(method, params, timeoutMs);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(result, null, 2)
      }]
    };

  }
);

server.registerTool(
  'minecraft_input',
  {
    description: 'Dispatch an ordered sequence of raw keyboard, text, and mouse events through Minecraft input handlers',
    inputSchema: {
      events: z.array(inputEventSchema).min(1).max(1024),
      ...targetSchema,
      timeoutMs: timeoutSchema
    }
  },
  async ({ events, timeoutMs, ...options }) => {
    const project = await readTargetConfig(options);
    const client = await RpcClient.fromEndpoint(project.endpoint);
    const result = await client.call('input.dispatch', { events }, timeoutMs);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(result, null, 2)
      }]
    };
  }
);

server.registerTool('minecraft_focus', {
  description:'Capture a live crosshair target and centered PNG strip. Optional at aims the player; block and item replace world and inventory contents in a test world. Cycle taps a key between shots.',
  inputSchema:{config:targetSchema.config,session:z.string(),target:z.string(),...focusSchema.shape}
},async({config,session,target,...spec})=>{
  const result=await focus({config,session,target},spec);
  return {content:[{type:'text',text:JSON.stringify(result)},{type:'image',mimeType:'image/png',data:await readFile(result.strip,'base64')}]};
});

server.registerTool('minecraft_observe', {
  description: 'Read UI, slots, crosshair hit, held item, tooltip, recent chat, cursor and lifecycle on one rendered frame.',
  inputSchema: { ...targetSchema, screenshot: z.boolean().default(false), inventory: z.boolean().optional() }
}, async options => {
  const frame = await observe(options);
  const text = { type: 'text' as const, text: JSON.stringify(frame) };
  if (!frame.screenshot) return { content: [text] };
  return { content: [text, { type: 'image', mimeType: 'image/png', data: await readFile(frame.screenshot, 'base64') }] };
});

server.registerTool('minecraft_act', {
  description: 'Use type slot for menu gestures (operation, ordered slots and zero-based hotbar for swap). Also click or hover by ref, text, slot or coordinates; change GUI scale, chat or use a block.',
  inputSchema: { ...targetSchema, action: actionSchema }
}, async ({ action, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await act(options, action)) }]
}));

server.registerTool('minecraft_wait', {
  description: 'Wait for managed ready, menuReady, worldReady or noScreen.',
  inputSchema: { ...targetSchema, condition: z.string(), timeoutMs: timeoutSchema }
}, async ({ condition, timeoutMs, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await waitForGame(options, condition, timeoutMs)) }]
}));

server.registerTool('minecraft_scenario', {
  description: 'Run a local YAML scenario, optionally targeting several instances in the session.',
  inputSchema: { ...targetSchema, file: z.string().min(1) }
}, async ({ file, ...options }) => {
  const steps: string[] = [];
  await runScenarioFile(file, options, line => steps.push(line));
  return { content: [{ type: 'text', text: steps.join('\n') }] };
});
server.registerTool('minecraft_watch_container', {
  description: 'Watch shared slots. inventory includes private slots, carried items and gui.slot actions for observed replay. componentData saves patches including private text. Use traceTarget separately for JDI; traceSlot filters stack identity and source indexes a local mod project.',
  inputSchema: { config: targetSchema.config, session: z.string(), targets: z.array(z.string()).min(2), ...watchOptions.shape }
}, async ({ targets, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await watchContainer(options, targets)) }]
}));

server.registerTool('minecraft_compare', {
  description: 'Compare shared slots and item flows. Supply serverBlock and secondBlock in GUI order for a double chest. Retry mismatches with timeoutMs and retain the first difference.',
  inputSchema: { config: targetSchema.config, session: z.string(), targets: z.array(z.string()).min(2), ...containerOptions.shape }
}, async ({ targets, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await compareContainers(options, targets)) }]
}));

server.registerTool('minecraft_regress', {
  description: 'Run a trusted YAML regression suite. Omit session for isolated cases. Only update baselines with explicit approval.',
  inputSchema: regressionSchema.shape
}, async options => {
  const report = await regress(options);
  return { isError: !report.passed, content: [{ type: 'text', text: JSON.stringify(report) }] };
});
server.registerTool('minecraft_network', {
  description: 'Shape outgoing Docker traffic or stop and reconnect a managed multiplayer test client.',
  inputSchema: { config: targetSchema.config, session: z.string(), target: z.string(), request: networkSchema }
}, async ({ request, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await network(options, request)) }]
}));
server.registerTool('minecraft_consistency', {
  description: 'Compare container, inventory, players, selected player fields or client-visible entities across a session.',
  inputSchema: { config: targetSchema.config, session: z.string(), request: consistencySchema }
}, async ({ request, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await consistency(options, request)) }]
}));

server.registerTool('minecraft_debug', {
  description: 'External JDI debugger. Use line/method/watch/exception, threads, stack, locals, fields, into/over/out, clear and resume. Set trace:true on watch/line/method to collect auto-resuming hits, then drain.',
  inputSchema: { config: targetSchema.config, session: z.string(), target: z.string(), request: debugSchema }
}, async ({ request, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await debugJvm(options, request)) }]
}));

server.registerTool('minecraft_control', {
  description: 'Inspect, pause, step or resume simulation ticks and client rendering. Arm, wait for or clear a one-shot client breakpoint.',
  inputSchema: { ...targetSchema, request: controlSchema, timeoutMs: timeoutSchema }
}, async ({ request, timeoutMs, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await control(options, request, timeoutMs)) }]
}));

server.registerTool('minecraft_timeline', {
  description: 'Read recent actions, clock changes, observations and failures, including after session stop.',
  inputSchema: { ...targetSchema, limit: z.int().positive().max(1000).default(50) }
}, async ({ limit, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await readTimeline(options, limit)) }]
}));

server.registerTool('minecraft_snapshot', {
  description: 'List, create, restore or fork a session checkpoint. Create and restore interrupt games; fork launches a fresh branch without modifying the source.',
  inputSchema: { config: targetSchema.config, session: z.string(), action: z.enum(['create', 'restore', 'list','fork']), name: z.string().optional(),branch:z.string().optional() }
}, async ({ action, name, branch, ...options }) => {
  const result = action==='fork' ? await forkSnapshot(options,z.string().parse(name),z.string().parse(branch)) : await snapshot(options,action,name);
  return {content: [{ type: 'text', text: JSON.stringify(result) }]};
});

server.registerTool('minecraft_service',{description:'Submit trusted background investigations, read events and history or coordinate live agent leases.',inputSchema:{request:serviceSchema}},async({request})=>({content:[{type:'text',text:JSON.stringify(await service(request))}]}));
server.registerTool('minecraft_init', {
  description:'Preview a project configuration without launching Gradle. Set preview:false only to create new files in a trusted project.',
  inputSchema:{...initSchema.shape,directory:z.string().default('.'),preview:z.boolean().default(true)}
},async ({directory,...options})=>({content:[{type:'text',text:JSON.stringify(await initializeProject(directory,options))}]}));

server.registerTool('minecraft_iterate', {
  description: 'Warm, reuse, inspect or stop a Docker client on mchd serve. Run an in-world scenario with optional matrix YAML path and checkpoint scopes. To replay one case set scenario to its matrix report path and row to its 1-based number. Use project for external Gradle detection or config for explicit JARs.',
  inputSchema: iterationSchema.shape,
}, async request => {
  const result = await service({ action: 'iterate', request });
  return { isError: !!result && typeof result === 'object' && 'passed' in result && !result.passed,
    content: [{ type: 'text', text: JSON.stringify(result) }] };
});

server.registerTool('minecraft_onboard', {
  description: 'Preflight a trusted mod. Select its configured smoke suite or an external Docker probe. Set probe:true to ignore existing config. No build or game launch unless run:true.',
  inputSchema: onboardSchema.shape,
}, async input => {
  const result = await onboard(input);
  return { isError: !result.ready || ('passed' in result && !result.passed), content: [{ type: 'text', text: JSON.stringify(result) }] };
});

server.registerTool('minecraft_probe', {
  description: 'Preview an external mod test without changing the source project. Set preview:false to run a disposable Docker smoke test or prepareOnly:true with preview:false to just stage it. Use build:true only for a trusted Gradle wrapper. Optional scenario runs after world creation.',
  inputSchema: { ...probeSchema.shape, preview: z.boolean().default(true) },
}, async input => {
  const result = await probe(input);
  return { isError: result.mode === 'run' && !result.passed, content: [{ type: 'text', text: JSON.stringify(result) }] };
});

server.registerTool('minecraft_smoke', {
  description:'Check the trusted initialized project, launch a disposable client, run its smoke suite and clean up.',
  inputSchema:{config:targetSchema.config}
},async ({config})=>{const result=await smoke(config);return {isError:!result.passed,content:[{type:'text',text:JSON.stringify(result)}]};});

server.registerTool('minecraft_inquire', {
  description:'Plan an investigation from a trusted YAML file. Set run:true to execute bounded diagnostics, controls and repair checks.',
  inputSchema:inquirySchema.shape
},async options=>{
  const result=await inquire(options);
  return {isError:'passed' in result&&!result.passed,content:[{type:'text',text:JSON.stringify(result)}]};
});

server.registerTool('minecraft_repro', {
  description: 'Plan recorded container mismatches offline. Use observed: true for untraced watches. Reduce or verify launches disposable Docker sessions with trusted JARs and an accepted eula.txt. For intermittent faults set repeats per gap, minHits for original replay, tickGaps for gestures and delayMs for subject egress (netem).',
  inputSchema: { config: targetSchema.config, request: reproSchema }
}, async ({ config, request }) => {
  const result = await repro(config, request);
  return { isError: 'passed' in result && !result.passed, content: [{ type: 'text', text: JSON.stringify(result) }] };
});

server.registerTool('minecraft_cause', {
  description:'Plan source and field probes, trace a trusted failure, or verify one replacement JAR against the original on fresh branches of the same checkpoint. Running executes project and mod code.',
  inputSchema:{config:targetSchema.config,request:causeSchema}
}, async ({config,request})=>{
  const result=await cause(config,request);
  return {isError:'passed' in result && !result.passed, content:[{type:'text',text:JSON.stringify(result)}]};
});

server.registerTool('minecraft_conflict', {
  description: 'Launch fresh clients to reduce a reproducible failure. Supply all trusted JARs including dependencies. Budget includes baseline and confirmation. May take several minutes.',
  inputSchema: {
    config: z.string().min(1).default('mchd.config.yaml'), mods: z.array(z.string().min(1)).min(2),
    scenario: z.string().min(1), budget: z.int().min(2).default(12), offline: z.boolean().optional(),
    source: z.array(z.string().min(1)).optional(), jar: z.string().min(1).optional(),
  }
}, async options => {
  const { config, mods, scenario, budget, offline = false, source = [], jar } = options;
  const result = await conflict({ config, mods, scenario, budget, offline, source, ...(jar ? { jar } : {}) });
  return { isError: result.outcome !== 'verified', content: [{ type: 'text', text: JSON.stringify(result) }] };
});

server.registerTool('minecraft_verify_conflict', {
  description: 'Replay a trusted local conflict directory with original and replacement builds. Runs fresh clients for reduced and full sets and optional guard scenarios.',
  inputSchema: {
    conflict: z.string().min(1), replace: z.string().min(1),
    guards: z.array(z.string().min(1)).optional(), offline: z.boolean().optional(),
  }
}, async options => {
  const { conflict: directory, replace, guards = [], offline = false } = options;
  const result = await verifyConflict({ conflict: directory, replace, guards, offline });
  return { isError: result.outcome !== 'verified', content: [{ type: 'text', text: JSON.stringify(result) }] };
});

server.registerTool('minecraft_investigate', {
  description:'Run a trusted scenario on isolated checkpoint branches, locate a state transition in a saved trace, or recover a pre-action checkpoint into a new live session.',
  inputSchema:{config:targetSchema.config,request:investigationSchema}
}, async ({config,request})=>{
  const result=await investigate(config,request);
  return {isError:('outcome' in result && result.outcome!=='passed') || ('consistent' in result && !result.consistent), content:[{type:'text',text:JSON.stringify(result)}]};
});

server.registerTool('minecraft_recording', {
  description: 'Start or stop recording game actions, export YAML or replay the recorded actions in this session.',
  inputSchema: { config: targetSchema.config, session: z.string(), action: z.enum(['start', 'stop', 'export', 'replay']), output: z.string().optional() }
}, async ({ action, output, ...options }) => ({
  content: [{ type: 'text', text: JSON.stringify(await recording(options, action, output)) }]
}));

await server.connect(new StdioServerTransport());
