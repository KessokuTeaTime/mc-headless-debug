# Bridge protocol

The bridge listens only on a configured loopback address and accepts one NDJSON JSON-RPC request per connection. Every request includes the random session token written to `.mchd/token`.

```json
{"jsonrpc":"2.0","id":"uuid","token":"secret","method":"runtime.status","params":{},"timeoutMs":30000}
```

```json
{"jsonrpc":"2.0","id":"uuid","result":{"ready":true}}
```

Client operations are scheduled on Minecraft's client thread. Integrated-server mutations are then scheduled on the server thread. A response is emitted only after the requested operation and its synchronization barrier complete.

`timeoutMs` is configurable per request from 1 ms through 600,000 ms. CLI scenarios and both MCP tools default to 30,000 ms; world creation and other long operations should set an explicit larger value.

`gui.trace` captures one upcoming client GUI extraction pass (render pass on 1.21.1). Rendering must be running. Only one request may be pending. Selectors are conjunctive: `kind` (`text`, `item`, `texture`), `text`, `contains` (case-sensitive substring), `color` (raw `#aarrggbb`), `shadow`, `item`, `count`, `texture`, `source`, `method`, `mod`. Empty params return all supported submissions. The result includes `found`, `matches`, `truncated`, and the first 512 matching `draws` in submission order. Each contains transformed GUI bounds and scale. Text is in visual order with the call's base color, not per-glyph formatting. Texture UVs are normalized, relative to the sprite for named sprite calls. Raw GPU calls and custom meshes bypass these hooks.

`outside`, `clipped` (scissor), `scaled` (non-unit) and `overlapCount` summarize retained draws. `overlaps` contains up to 128 zero-based intersecting index pairs; intentional layers also intersect. Source class, method and line describe the immediate caller outside GUI helpers. For remapped Fabric frames `runtimeClass` and `runtimeMethod` preserve original names. `mixin`, `handler` and `mixinMod` are additional selectors for the nearest merged handler on the stack. `targetClass` is the transformed owner. Attribution depends on metadata and loader origins; an upstream wrapper is not necessarily responsible for every draw it encloses.

With `screenshot: true` the response includes a `path` to a full-frame PNG read back at the end of that render pass. `captureId` is a per-process trace sequence, not a game tick. A submitted draw is not necessarily visible.

On 26.2 and 26.3 the optional Equator `InkElement.text` hook reports adaptive labels before glyph rasterization. The trace records the input tint, not the final shader-composited color.
`textureOverlapCount` counts intersecting pairs with at least one texture. `contentOverlapCount` and `contentOverlaps` isolate text/item pairs (first 128 indices). Both groups may contain intentional layering, such as stack counts on items.

The stable method families are:

- `runtime.*`: lifecycle status and deterministic shutdown
- `world.leave` (integrated client, `{}`) saves and disconnects to the title screen; wait for `menuReady` before touching saves. It does not delete the world.
- `resources.reload` (client, `{}`) discovers and selects the managed `mchd-iteration` resource pack when present, removes it from selection when absent, and waits for the reload. Both calls require mutation ownership.
- `audio.inspect` (client, no parameters): read category `volumes`, `loaded` and `sources`. A loaded engine also reports the active OpenAL `device`, `noOutput`, `captureEnabled` and `listenerGain`. Each live source includes `event`, resolved `sound`, `category`, `streaming`, `state`, `gain`, `pitch` and `offsetSeconds` within the current buffer queue, not cumulative song time. Both null and loopback devices are silent. An unloaded engine is not evidence of isolation.
- `audio.record` captures `durationMs` (1–60000, default 3000) of real-time stereo PCM at 48 kHz, 16-bit. Set `timeoutMs` above the duration. `audio.start` arms a manual clip with the same optional duration as a cap (default 60000); `audio.stop` saves it. One clip per client; `audio.status` reports `captureEnabled`, `state` (`idle`, `recording`, `full`, `saving`) and, for a pending clip, `manual`, `durationMs`, `limitMs`. Start the client with `--audio` or `runtime.options.audioCapture: true`. `audio.record` and `audio.stop` return a WAV `path`, `durationMs`, `sampleRate` and `channels`. In managed scenarios, `saveAs` moves the WAV alongside its JSON metadata so both survive cleanup.
- `execution.status`, `execution.pause`, `execution.resume`, `execution.step`: clock controls. Raw client scopes are `all`, `ticks`, `frames`, and `server` (integrated simulation). Dedicated targets have only ticks. Step requires a single paused clock and integer `count` between 1 and 10000. Client replies report `tick`, `frame`, `ticksPaused`, `framesPaused`; server replies report simulation time and `ticksPaused`.
- `execution.break` arms one client condition, e.g. `{"field":"health","op":"lt","value":10}`. `execution.wait` returns the hit; `execution.clear` removes it. `execution.changes` is a long-lived state listener reserved for the managed worker.
- `world.*`: create, configure, publish, and inspect the current singleplayer world
- `command.*`: execute integrated-server commands
- `player.*`: inspect, configure, control, and inventory-probe the local player
- `entity.*`: query, spawn, configure, and remove entities
- `gui.*`: inspect, observe, open, click, hover, scale, type, and send keys to screens
- `chat.send`: send a player chat message on the current connection, not a slash command
- `server.command`: run one Minecraft console command on a managed dedicated server and return output lines
- `input.*`: dispatch ordered raw keyboard, text, and mouse events and inspect pointer/button state
- `input.burst`: capture a reference followed by `frames` consecutive renders (1–32); optional `key` taps once after the reference. The result is an ordered array of `{tick, frame, path, ok}`. Only one burst can be active per client. Resume rendering before calling.
- `window.*`: resize the Minecraft client window
- `screenshot.*`: capture named framebuffer images
- `wait.*`: deterministic client-tick, render-frame, lifecycle, screen, and overlay barriers

## Current Minecraft bridge boundaries

- Client tick and render gates leave the task loop and debugger alive. With rendering paused, `gui.observe` reports current logical state and the **last rendered image**. Step a frame to draw new state. Waits on a stopped clock require another caller to advance it. Server controls use Minecraft's native freeze semantics: networking, players and exempt entities can continue. Dedicated clocks report `time query gametime` modulo 2,147,483,647. Neither gate virtualizes wall time, interpolation, audio or independent mod threads. Long pauses may trigger timeouts outside the debugger.

- Integrated-server mutations still require a singleplayer world. For a dedicated session, target the server with `server.command` and each client with `player.list`, `player.useBlock`, input or UI methods. The supervisor uses its own authenticated loopback endpoint, not RCON. Console output can include concurrent game logs; inspect the output or assert the resulting game state.
- `gui.observe` accepts an optional PNG `name` and returns `gui`, `input`, `lifecycle` and optional `screenshot` sampled at a render boundary. The GUI includes container slots with absolute GUI bounds, item IDs, counts and player-inventory flags, hovered item tooltip text, recent chat and overlay identity. `gui.hover` and `gui.click` accept a current `ref` or GUI coordinates. Refresh references after resizing or changing screens. `gui.scale` takes a non-negative `scale` (`0` for Auto).
- `gui.observe` with `components: true` adds `components` to each non-player slot, including `{}` for empty stacks. Keys are persistent `DataComponentPatch` codec keys, including removals. Values are lowercase SHA-256 hex fingerprints of UTF-8 JSON with recursively sorted object keys and preserved array order. Compare within a matching game and mod configuration. An absent map is not an empty patch.
- `gui.observe` with `componentData: true` also returns `componentData`, an SNBT string encoded via the registry-aware NBT patch codec (`"{}"` for no changes). This implies `components: true`. It preserves typed numbers, lists, arrays and component removals. Only request it for private replay evidence; it may contain player-authored text.
- `gui.observe` with `inventory: true` in an open menu adds `gui.cursor` (index `-1`) and extends requested component evidence to personal slots and the cursor. Without it, personal component data is excluded.
- `gui.slot` takes `operation` (`left`, `right`, `shift`, `swap`, `drag`, `drag-right`, `collect`, `drop`, `drop-stack`) and `slots` (one menu index, or ordered distinct indices for a drag). Only `swap` takes `hotbar` (0–8). Menu dispatch is not server acknowledgement; observe the resulting slots before inferring success.
- `gui.observe.crosshair` reports `type` (`block`, `entity`, `miss`, or `unavailable`) and the current main-hand item in-world. Block hits include `block`, `x/y/z`, `face`, `correctTool` and, when measurable in survival, `breakTicks` and `breakSeconds` from client-side destroy progress at 20 TPS. These are estimates, not text recognition. `block.inspect` queries a server position using `{"position":[x,y,z]}` independently of the crosshair.
- `window.resize` takes integer `width` (320–4096) and `height` (240–2160) in window units. The client switches to windowed mode. Wait for rendering before checking the actual framebuffer size; display scaling can affect it.
- `input.dispatch` calls Minecraft keyboard and mouse handlers on the client thread. It does not synthesize operating-system input, control launchers or native dialogs, or provide clipboard/IME automation. Event order and `delayTicks` are deterministic relative to client ticks.
- Key, button and modifier codes use the GLFW convention across versions, including `gui.key` and `gui.click`. The 26.3 bridge translates supported physical keys to SDL (US layout shortcuts); F1 is 290 and left click is 0. Use text events for text input. `world.publish` uses LAN publishing from the client thread. On 26.3, where the publish command no longer accepts a game mode, the requested mode sets the world's default game type.
- `gui.inspect` enumerates the active `Screen` children. Full bounds and labels are available for `AbstractWidget` children; custom-drawn controls require framebuffer inspection and raw coordinate input. `gui.open` directly supports only `none`, `pause`, and `inventory`.
- `wait.until` supports `gameReady`, `menuReady`, `worldLoaded`, `worldReady`, `phase`, `screen`, `noScreen`, `overlay`, and `noOverlay`. Other conditions require polling a probe or an adapter extension.
- Gameplay probes expose the current world, one block position, the local player, and the local inventory. They do not expose arbitrary Java object graphs or arbitrary code execution.
- Screenshots capture the current client framebuffer. Baseline storage and image-diff assertions remain outside the bridge.

The protocol is intentionally independent of mappings, loaders, and Minecraft versions. Bridge adapters translate these calls into version-specific game APIs.
