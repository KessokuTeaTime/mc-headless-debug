# MC Headless Debug reference

[Installation and quick start](../README.md) · [Bridge protocol](protocol.md) · [Adapters](adapters.md)

- [Preparing dependencies](#preparing-dependencies)
- [First run in a Gradle project](#first-run-in-a-gradle-project)
- [Fast iteration](#fast-iteration)
- [Project detection](#project-detection)
- [Start with a built mod](#start-with-a-built-mod)
- [Configuration](#configuration)
- [Persistent sessions](#persistent-sessions)
- [Recording game audio](#recording-game-audio)
- [Interacting with a client](#interacting-with-a-client)
- [Dedicated multiplayer](#dedicated-multiplayer)
- [Execution control](#execution-control)
- [Virtual animation time](#virtual-animation-time)
- [Checkpoints and replay](#checkpoints-and-replay)
- [Shared investigation service](#shared-investigation-service)
- [Automated investigation](#automated-investigation)
- [Field writes and fix verification](#field-writes-and-fix-verification)
- [Source and compatibility diagnosis](#source-and-compatibility-diagnosis)
- [Assisted mod debugging](#assisted-mod-debugging)
- [Inspect a live crosshair HUD](#inspect-a-live-crosshair-hud)
- [HUD behavior experiments](#hud-behavior-experiments)
- [Multi-project lab](#multi-project-lab)
- [Regression suites](#regression-suites)
- [Local viewer](#local-viewer)
- [JVM source debugger](#jvm-source-debugger)
- [Agent installation](#agent-installation)
- [Development](#development)
- [Releasing](#releasing)
- [Security](#security)

## Preparing dependencies

After online preparation, `mchd warmup --offline`, `mchd smoke --offline`, `mchd iterate warm --offline` and `mchd iterate run test.yaml --offline` require a local Docker image, packaged bridge and verified game cache. Use prebuilt mod JARs. Repeat the flag on every iteration. The container runs with `--network none --pull never`; only local bridge RPC is forwarded through Docker exec. Multiplayer and published ports are incompatible. This isolates the game, not host-side commands or custom adapters.

Set `MCHD_DOWNLOAD_STRATEGY` to `official` (ignore mirrors), `fallback` (default), `mirror-first`, or `auto` (sample origins during this preparation and favor higher verified throughput on subsequent files). No strategy skips content checks. `MCHD_PROGRESS=json` adds a five-second resource heartbeat, `etaSeconds` (null until the first completed file), and `minecraft.resume` events for detected partial transfers. An offset describes a resume attempt, not a guarantee the origin accepts ranges.

`mchd upstreams` sends bounded HEAD requests to Mojang, Fabric, NeoForge, Maven Central and configured mirrors. `reachable` means an HTTP response arrived; check `status` separately. `MCHD_MIRRORS=https://bmclapi2.bangbang93.com` opts into BMCLAPI-style fallback for manifest-verified vanilla downloads only. List multiple HTTPS bases separated by commas. Official URLs are tried first; mirrors receive the asset path under `/assets`, libraries under `/maven`, and client/index paths unchanged. Loader and mod repositories are not rewritten. Set `MCHD_PROGRESS=json` for newline-delimited progress on stderr during asset and library downloads. Rates measure verified file bytes, not network traffic.

To transfer templates between trusted machines with matching OS, architecture, loader and backend settings, stop installs and run `mchd cache export /media/drive/mchd`. Transfer the resulting `sha256` separately. On the destination set `MCHD_CACHE_DIR` to a **new**, unused path and run `mchd cache import /media/drive/mchd --sha256 <digest>`. Use `prefetch --check` to verify the target adapter. The export includes launcher JARs and completed game templates, not project state, Docker images or runtime logs. Treat it as executable code; keep it private and respect upstream licenses.

On Linux ARM64, HeadlessMC can substitute architecture-specific LWJGL natives under x86 filenames. `resources.loaderManaged` lists those exceptions: only presence and nonzero size are checked, not the x86 digest.

`mchd prefetch --check --adapter minecraft-java/26.3/fabric` inspects the local template without downloading or starting Docker (MCP `check: true`). `resources.missing` lists missing or damaged manifest files. `estimatedBytes` is their uncompressed file size before local reuse, or null without the version manifest or asset index. `offlineCacheReady` checks the marker, launcher and loader profile presence and vanilla resource hashes, not the Docker image, loader-specific Maven dependencies or network behavior of mods. Use `warmup` to test a real launch. For an already published but damaged template, set `MCHD_CACHE_DIR` to a fresh folder before running `prefetch` again.

For portable HMCL or PCL, point `MCHD_RESOURCE_ROOTS` at the launcher folder or its `.minecraft` directory. Renamed version JARs are matched by content. For MultiMC, PolyMC, Prism and compatible forks point at the shared folder containing `libraries` and `assets`, not the instance's saves. Common user data locations are detected automatically; custom drives are never scanned. For example in PowerShell: `$env:MCHD_RESOURCE_ROOTS='D:\Games\PCL;E:\MultiMC'`.

Missing vanilla libraries and asset objects are fetched with up to eight workers and verified before loader installation. `downloads` covers these files, excluding initial manifest/client setup and upstream loader downloads. Transient launcher network errors get up to two retries; Gradle builds are never retried.

Run `mchd prefetch --adapter minecraft-java/26.3/fabric` without a project, or `mchd prefetch -c mchd.config.yaml` for the configured runtime. MCP: `minecraft_environment` with `action: prefetch` and optional `adapter`. This skips mod builds, game launch and world creation. Use `warmup` to verify a real launch, or `iterate warm` to retain a running client. `cacheHit` indicates that this process did not have to install the template. `timings` separates backend and launcher preparation, metadata, resources, loader and final dependency resolution. Zero installation times are normal on a hit.

On a miss, mchd checks the official launcher, Prism Launcher, Fabric Loom and completed caches for matching client JARs, asset indexes, objects and libraries. Add nonstandard launcher roots with `MCHD_RESOURCE_ROOTS` (separate with `:` on Unix or `;` on Windows). Only manifest-sized files with matching SHA-1 are imported. No accounts, saves or mods are imported. `reused` reports local imports, not network bytes saved. Metadata and missing dependencies can still require network access.
## First run in a Gradle project

In a trusted project with a built JAR, run `mchd onboard` to check prerequisites without starting Minecraft. Check `ready` and the selected backend, then run `mchd onboard --run`. No `init` is needed. An existing `mchd.config.yaml` selects its smoke suite. Otherwise the tool uses an external Docker probe.

To ignore existing configuration, use `mchd probe`. It detects the loader and JARs, checks prerequisites, launches Minecraft in Docker, creates a disposable world and captures the HUD. All generated files stay outside the source tree.

```bash
mchd probe ../my-mod --preview
mchd probe ../my-mod
mchd probe ../my-mod --loader fabric --scenario checks/hotbar.yaml
mchd probe ../my-mod --adapter minecraft-java/26.3/fabric --mods build/libs/example.jar mods/helper.jar
```

`--preview` does not write, build or launch. Select `--loader fabric` or `--loader neoforge` for dual-loader builds. `--mods` and `--scenario` resolve relative to the input directory. The optional single-client scenario runs **after** entering the world and capturing the HUD. To try without a mod, use `mchd probe --adapter minecraft-java/26.3/fabric --bridge-only`.

For source-only projects, `mchd probe ../my-mod --build` runs `gradlew --no-daemon build` in a temporary copy, then detects the new JARs. Only use this with trusted code: the wrapper runs on the host, not in a security sandbox. Symlinks and special files are rejected. Builds needing Git history, sibling projects or custom tasks should use prebuilt JARs. The copy is removed even on failure; the build log is kept.

The result gives `workspace`, `config`, preflight `checks` and, when launched, the regression `report` and `rows`. The game session is removed even on assertion failure. Replay staged JARs with `mchd smoke -c <config>`; re-probe to pick up changes. `--prepare-only` stages a reusable external config without launching. `--debug` and `--audio` enable JVM debugging and silent audio capture. Runs occupy separate `run-*` directories under `~/.mchd/probes` or `--output <parent>`. Removing a run does not remove the shared game cache. Keep outputs and caches outside the source tree.

For a project-owned configuration instead, run `mchd init --detect --backend docker`, then `mchd smoke`. Use `mchd doctor --json` for preflight alone. For [JVM debugging](#jvm-source-debugger), set `JAVA_HOME` to a full host JDK 21+ with `jdk.jdi`. Docker provides the game's own Java runtime. See [agent installation](#agent-installation) for MCP setup.

## Fast iteration

For repeated singleplayer tests, start `mchd serve` in a separate terminal under the same user. Run these commands in a trusted project with a built mod JAR:

```bash
mchd iterate warm --project .
mchd iterate run checks/hotbar.yaml --project .
# Rebuild the mod, then run the same test again.
mchd iterate run checks/hotbar.yaml --project .
mchd iterate status
mchd iterate stop --project .
```

`warm` starts a Docker client, creates a creative world (seed 1), saves it and keeps the JVM at the title screen. `run` also works cold. Supply **in-world** scenario steps, not `world.create` or `runtime.stop`. Each run opens a private copy of the baseline, then disconnects. An optional `--setup setup.yaml` prepares the baseline before saving. Repeat the same `--setup`, `--debug` and loader options on each call. Scenario and setup paths are relative to the caller. Use `--loader fabric` or `--loader neoforge` for dual-loader detection. `--project` reads prebuilt JARs without writing into the project; keep `MCHD_SERVICE_DIR` and `MCHD_CACHE_DIR` outside that directory.

Alternatively use `-c mchd.config.yaml` instead of `--project` with explicit `runtime.options.mods` or a bridge-only configuration. Only configured projects allow `--build` (runs the trusted build command or Gradle in that project). `--debug` needs a host JDK with JDI. The broker's environment supplies Java, Docker and cache settings.

Unchanged clients reuse the JVM. Compatible client assets use a resource pack overlay. With debugging enabled, loaded method bodies use JDI HotSwap. Mixins, metadata, unsupported or mixed deltas, failed reloads and changes affecting a custom setup cause a full restart. Use `--restart` for changes outside tracked JARs. A save reset restores world and player data, **not arbitrary static mod state or global preferences**. Scenarios that change window size, GUI scale, execution clocks or start manual recording retire the client. Use disposable `smoke` for clean-process acceptance.

`report` points to per-run evidence. `refresh`, `reason`, `reused` and `retained` distinguish reuse from fallback. `timings` separates build, refresh, shutdown, launch, world preparation, restore, scenario, disconnect and total wall time. `startupAvoidedMs` is the retained client's original startup cost, not net savings. Compare `totalMs` on identical cold and warm runs.

Idle clients count against `serve` JVM, container and memory budgets. `--memory-mib` sets a Docker RAM cap and reservation (4096 MiB by default). Stop before resizing. `--idle-seconds` defaults to 300. The broker rejects overlapping runs on the same project or over-budget launches, and stops idle clients on expiry or orderly shutdown. MCP: `minecraft_iterate` with `action: warm | run | status | stop`, `project` or `config`, and `scenario` for run. Allow for a cold launch on the first call.

### Inspecting GUI draw calls

`mchd call gui.trace` records the next GUI pass. Use an assertion in an in-world scenario to verify a visible hotbar submission without decoding a screenshot:

```yaml
- call: gui.trace
  with: {item: 'minecraft:diamond', count: 2, screenshot: true}
  saveAs: diamond
  assert: {path: found, equals: true}
```

`screenshot: true` saves `diamond.trace.png` from the same render pass alongside `diamond.json`. Use `contains` for text, `texture` for sprites, `mixinMod` for the injecting mod, or omit filters to inspect layout. GUI units are not framebuffer pixels. A submission may be clipped or covered. On 1.21.1 Fabric set `runtime.options.debugMappings` to a local Tiny v2 file with `intermediary` and `named` namespaces. A single layered mapping in the local Gradle Loom cache is detected automatically; without it runtime names remain usable.

### Isolating HUD changes

In a managed scenario use `screenshot.capture` with `saveAs` and the following options. Coordinates are framebuffer pixels from the top left; omit `region` for the full image.

```yaml
- call: screenshot.capture
  saveAs: hotbar
  with:
    layer: hud
    region: {x: 200, y: 400, width: 454, height: 80}
    samples: 3
    stableFrames: 2
    maxSamples: 12
    tolerance: 2
```

`hud` replaces the world with black and white on two successive GUI passes and estimates straight RGBA. Use an isolated client: those frames are visible in the game. Moving UI, inverse blending and shaders can distort alpha. This captures the GUI pass including menus, not world-space overlays. `frame` keeps the ordinary background. Use sequential steps on one client. `samples` learns moving pixels, then `stableFrames` requires consecutive matching frames outside that mask within the per-channel tolerance. Both default to one. Timeout or an entirely dynamic crop fails the step. The saved PNG remains unmasked. Matrix analysis ignores motion detected on either side, reports opacity changes and the 32 largest connected change regions in crop coordinates. Raw hashes still include movement.

### Parameter matrices

Run `mchd iterate run test.yaml --matrix axes.yaml --checkpoint inventory` or pass `matrix: "axes.yaml"` to `minecraft_iterate`. The axes file contains, for example:

```yaml
matrix:
  item: [diamond, stick]
  count: [1, 2]
```

In the scenario use `with: {command: 'give @s ${item} ${count}'}` on `command.execute`. A whole value like `'${count}'` preserves its scalar type. Use trusted inputs: strings are inserted literally, not command-escaped. Up to 16 distinct axes and 128 combinations run in declaration order, last axis fastest. `--build` and `--restart` apply once. Without checkpoints or reset each row uses a clean save.

Use `saveAs` on observations and `screenshot.capture` to retain evidence. Each row has its own directory and report. `changed` lists JSON and PNG byte differences from the first passing row, not assertion failures. Assertions continue to the next case from a clean save; operational errors stop the batch and report skipped cases. Any failure yields a nonzero exit.

The report links `analysis.json` with JSON Pointer edits, changed pixel counts, bounding boxes and red pixel masks. The reference is the first passing row, or the first row with saved output if all fail. Each `sheet-*.png` follows row order left to right, then top to bottom; blank cells indicate missing captures. `associations` ranks parameter values by excess failure rate over other values on that axis. Counts exclude skipped rows and describe correlations, not causes.

Replay a single recorded combination with `mchd iterate run path/to/report.json --row 2` (MCP: `scenario` is the report path, `row` is 1-based). Keep the report directory together: it contains the expanded scenarios and setup/reset snapshots. Use only trusted reports. Supply the project or config and runtime flags as usual; replay uses the current build, not a frozen JVM.

### Same-world iteration

`mchd iterate run test.yaml --checkpoint player,inventory,region:0:64:0:8:4:8` captures selected state after loading the clean save and restores it before each repeat. MCP `minecraft_iterate` takes the same `checkpoint` string. Choose any subset, at most one loaded region (minimum corner followed by dimensions 1–16). Use `--setup` to prepare it. Omit `--checkpoint` to return to save isolation. Do not combine with `--reset`.

`player` covers position, view, velocity, health, hunger and saturation; `inventory` covers items and selected slot. A region uses vanilla structures, including air and block entities. Restoration discards non-player entities intersecting the box and recreates saved entities with new IDs. Use enclosed, disposable fixtures: entities that leave the box are not reclaimed. Scheduled ticks, time, effects, mod state and random events are not rolled back. Keep the screen closed and the player alive, alone and unmounted.

`mchd iterate run checks/test.yaml --project . --reset checks/reset.yaml` runs the reset scenario before every test, including the first. Successful runs keep the world ticking. `worldReused` and `timings.resetMs` distinguish this from save restoration. MCP `minecraft_iterate` accepts the same `reset` path. Changing or omitting reset returns to the clean save. A failed reset aborts the test and retires the client.

Only use this mode for controlled fixtures. Explicitly restore and assert all relevant state (position, inventory, blocks, tagged entities and time) in the reset scenario. Other changes, including random ticks and mod state, persist. Omit `--reset` for ordinary save isolation.

## Project detection

Detection reads Minecraft version pins from `gradle.properties` or `gradle/libs.versions.toml`, and mod metadata under `src/main/resources` and `build/libs` in the root or loader module. It never runs Gradle. Multiple matching artifacts are an error. Required client dependencies are matched against `mods/` and pinned Fabric API and Cloth Config artifacts in the local Gradle cache. No dependency downloads are performed by detection. For unsupported layouts, provide `--adapter` and `--mods` explicitly.

`init` writes new files only. A detected runtime JAR is pinned by path; rebuild it before testing changes. With no built JAR and no external dependencies the generated config uses Gradle discovery at launch. `smoke` runs preflight and `scenarios/smoke-suite.yaml` next to the config. It launches a disposable game, checks world readiness, captures a screenshot and returns a report path and exit status. Use `mchd smoke -c path/to/mchd.config.yaml` from another directory. Existing projects without this suite can run `mchd regress <suite>` instead. For controlled HUD timing use `mchd assist verify --feature hud --duration-ms 400 --frames 8`.

For a managed `screenshot.capture` with `saveAs`, the PNG and its JSON reference stay together in the scenario artifacts directory, even after the game is removed. Find the directory in the regression step's `artifacts` field.

Isolated client profiles skip the first-run accessibility prompt so restored worlds can open from the title screen. Other accessibility preferences are preserved. `doctor` checks declared mod IDs, loader and Minecraft ranges where metadata is unambiguous; it does not execute a full loader dependency resolution. A successful preflight is not proof of gameplay compatibility.

## Start with a built mod

`mchd probe . --adapter minecraft-java/26.3/fabric --mods build/libs/example.jar --dependencies ../helper/build/libs/helper.jar /opt/mods/fabric-api.jar --preview` checks a snapshot before launch. Remove `--preview` to run it. `--mods` is relative to the source directory; `--dependencies` accepts absolute paths or paths relative to the invoking directory. Only pass trusted, regular JARs with unique filenames. Also available with Gradle detection, `onboard --probe`, and MCP `dependencies`.

Regression rows record `connectedDuringRun: true` when bridge readiness or scenario progress was observed. An absent value means unknown. The `environment` fingerprint's `serverConfigured` only describes the multiplayer configuration. Inspect `traces` for matched texts and local file URLs. To check one matching draw independent of order:

```yaml
- call: gui.trace
  with: {screenshot: true}
  saveAs: ore
  assert: {path: draws, where: {mixinMod: aperture_hud, text: Diamond Ore}, equals: 1}
```

`where` counts array entries matching every listed scalar field exactly. `equals: 0` asserts absence in the returned array. Check `truncated` before treating a partial trace as exhaustive.

Run from the mod project's root:

```bash
mchd init --adapter minecraft-java/26.3/fabric --backend docker --mods build/libs/my-mod.jar
mchd doctor --json
mchd warmup
mchd session create demo
mchd client start alice --session demo
mchd wait menuReady --session demo --target alice
mchd scenario run scenarios/smoke.yaml --session demo --target alice
mchd burst --session demo --target alice --key 290 --frames 8
mchd session stop demo
```

`init` defaults to Linux native or Docker on other hosts. Pass all required mod JARs to `--mods`; omit it to build and discover Gradle outputs, or use `--bridge-only` for an unmodded bridge probe. `doctor` fails on missing configuration, unresolved adapters, missing explicit JARs or a missing host JDI toolchain when debug is enabled. `warmup` performs a real disposable launch and cleanup, retaining the installation cache and logs. Only run it in trusted projects: it can execute builds, download dependencies and build Docker images. The 26.x Docker defaults use `linux/amd64` for Minecraft's native libraries; ARM hosts need x86-64 emulation. Matching client, asset and library files from Gradle caches are verified against Minecraft metadata before reuse. This reduces downloads, but does not guarantee offline startup.

`burst` records a reference PNG and 1–32 consecutive rendered frames with tick/frame indices in `frames.json`. The optional GLFW key is pressed and released once after the reference (290 = F1). Start with rendering enabled. This preserves frame order, not real-time animation speed. On slow software rendering a short transition can finish between frames.

On failure run `mchd diagnose --session demo --target alice` before restarting. Findings include evidence excerpts and suggested actions; inspect raw logs privately before attributing a failure to a mod. `mchd session prune demo` previews rebuildable installation directories for a stopped session. Add `--apply` to reclaim only those directories; saved worlds, options, logs, snapshots and shared caches remain. MCP exposes `minecraft_environment` (`doctor`, `warmup`, `diagnose`, `prune`) and `minecraft_burst`.

## Configuration

```yaml
schemaVersion: 1
projectRoot: .
artifacts: artifacts
runtime:
  adapter: minecraft-java/26.2/fabric
  backend: native
  options: {}
endpoint:
  host: 127.0.0.1
  port: 25570
  tokenFile: .mchd/token
adapters:
  minecraft-java/1.21.1/fabric: "@mc-headless-debug/adapter-minecraft-java-1.21.1/fabric"
  minecraft-java/1.21.1/neoforge: "@mc-headless-debug/adapter-minecraft-java-1.21.1/neoforge"
  minecraft-java/26.1.2/fabric: "@mc-headless-debug/adapter-minecraft-java-26.1.2/fabric"
  minecraft-java/26.1.2/neoforge: "@mc-headless-debug/adapter-minecraft-java-26.1.2/neoforge"
  minecraft-java/26.2/fabric: "@mc-headless-debug/adapter-minecraft-java-26.2/fabric"
  minecraft-java/26.2/neoforge: "@mc-headless-debug/adapter-minecraft-java-26.2/neoforge"
  minecraft-java/26.3/fabric: "@mc-headless-debug/adapter-minecraft-java-26.3/fabric"
  minecraft-java/26.3/neoforge: "@mc-headless-debug/adapter-minecraft-java-26.3/neoforge"
```

## Persistent sessions

Set `runtime.options.language` (e.g. `en_us` or `zh_cn`) and `runtime.options.guiScale` (`0` for Auto) to control startup settings per client. For different settings, start each client with its own `-c` configuration sharing the same project root. `observe` includes Minecraft's `input` coordinates in window and GUI units. With `--screenshot`, `framebuffer.cursorX` and `cursorY` locate the game cursor in image pixels; the PNG itself is unmodified. These are game input coordinates, not the host OS pointer.

Run these commands from a configured mod project. Docker runs the game on a private virtual display, not on the host desktop. The first launch may need to build the image, download Minecraft and prepare the mod.

Managed clients default to OpenAL Soft's **No Output** device. Mixing and playback continue without changing Minecraft volume sliders. Run `mchd audio inspect --session demo --target alice` to check `loaded`, `noOutput`, `volumes`, `listenerGain` and each sound's event, state, gain and buffer offset. Use Docker for mods with their own audio libraries: the container has no host sound device or desktop audio socket.

If a local Gradle launch is unavoidable, use `mchd silent -- ./gradlew --no-daemon :fabric:runClient`. This redirects OpenAL Soft and SDL for that command and its children, **not** the display or arbitrary native audio APIs. Check the game log for `OpenAL initialized on device No Output`. A bare `runClient` bypasses mchd.

```bash
mchd session create demo --backend docker
mchd client start alice --session demo
mchd client status alice --session demo
mchd wait menuReady --session demo --target alice
mchd observe --screenshot --session demo --target alice
mchd act click --text 'Options...' --session demo --target alice
mchd observe --screenshot --session demo --target alice
mchd session stop demo
mchd view --session demo --target alice
```

Use the exact visible label from `observe` for the current language. `view` reads the last saved observation, not a live stream. `client restart alice --session demo` restarts only Alice. Start another named client for an independent game directory, not a shared multiplayer world. `session destroy demo` removes session state, including saves.

Pass both `--session` and `--target` to `call` or `scenario run` to reconnect from another process. Omit both for the original foreground `mchd run` workflow. MCP exposes `minecraft_session` for lifecycle operations; `minecraft_call` and `minecraft_input` accept the same `session` and `target` pair.

`client start` returns immediately in `preparing`. `launching` means the installation is prepared, not that the game is ready. `ready` requires an authenticated `runtime.status` response with `gameReady` set; use `wait menuReady` for the title menu. Pass `--timeout-ms` to extend the default 15-minute startup budget. `client status` (MCP: `clientStatus`) and `session list` show `stopping`, `stopped` or `crashed` with the log path and available exit details. Screenshots and logs are kept under `<artifacts>/sessions/<session>/<target>/`.

Probes, sessions and iteration share `~/.mchd/probes/cache` by default, even with different output directories. Templates are keyed by game, loader and runtime platform. Set `MCHD_CACHE_DIR` to an existing trusted cache (including an older project's `.mchd/cache`) to avoid downloading it again. An explicit `runtime.options.cacheDirectory` takes precedence. Each client gets a private copy; saves and options are not shared. Stop clients before clearing the cache. HeadlessMC manages its own asset requests.

To exercise two real clients from a source checkout, build the packages and bridge, then run `node .github/scripts/session-smoke.mjs <bridge-only-config> <unused-session-name>`. This starts both clients, captures their title screens, clicks Options on one, verifies the other stayed on the menu, and checks offline viewing and restart before stopping both.

## Recording game audio

Pass `--audio` at client start or restart, or set `runtime.options.audioCapture: true` in the project. This uses a silent OpenAL loopback device instead of the default discard device. It mixes in real time but saves nothing until requested. It captures Minecraft's final mix (including mod sounds using its context), not microphones, system audio or separate audio engines.

```bash
mchd client start alice --session demo --audio
mchd wait menuReady --session demo --target alice
mchd audio record --session demo --target alice --duration-ms 5000
```

For event-driven work, use `audio start`, trigger the event, then `audio stop` with the same target. `audio status` reports elapsed time. At the limit (default 60 seconds) capture holds the first samples in memory until `stop`. Stop before closing the game or reloading its sound engine. Recordings follow real time, not virtual ticks. Each clip is at most 60 seconds. Both recording modes return a WAV `path` and peak/RMS levels; nothing is played on the host.

```bash
mchd audio slice "$wav" --from-ms 500 --to-ms 2500
mchd audio spectrum "$wav" --from-ms 500 --to-ms 2500
```

Use the returned WAV path as `$wav`. Both commands work offline and write beside the input. Intervals are in integer milliseconds, start inclusive and end exclusive. `spectrum` returns a PNG path, dominant frequency and axis metadata. Time increases rightward, frequency upward (0–24 kHz), brighter pixels indicate higher levels. Stereo channels contribute by power, not by summing the waveform.

MCP: set `audioCapture: true` on `minecraft_session` `startClient`. Call `minecraft_audio` with `session`, `target`, `request: {action: "record", durationMs: 3000}` and `inline: true` to receive `audio/wav` in an audio-capable client. For saved files use `request: {action: "slice", file, fromMs, toMs}` or `spectrum`. Inline WAVs are limited to 10 seconds; longer captures return a path for slicing. `spectrum` supports inline PNG for vision-only models.

## Interacting with a client

`observe --screenshot` samples the UI, input, lifecycle and framebuffer on the same frame. Use `act hover` or `act click` with exactly one selector: `--ref <ref>`, `--text <label>`, `--slot <index>` or `--x <x> --y <y>` in GUI units. References belong to one client and screen. Observe again after a screen change or `act scale 2`. Use `act use-block <x> <y> <z>` within reach, and `act chat <message>` for ordinary player chat.

## Dedicated multiplayer

Use a matching local, runnable server JAR in a **disposable test session**. Servers use offline identities, a creative flat world, and loopback (native Linux) or a session Docker network without published game ports. Do not expose them publicly. First launch requires the user to read and accept the [Minecraft EULA](https://www.minecraft.net/eula) before passing `--accept-eula`. Subsequent starts reuse the saved acceptance. For a compatible modded launcher, add `--mods <server-mod.jar> ...` separately from client mods.

```bash
mchd session create coop --backend docker
mchd server start server --session coop --jar ./server.jar --accept-eula
mchd wait ready --session coop --target server
mchd client start alice --session coop --connect server
mchd client start bob --session coop --connect server
mchd scenario run examples/scenarios/multiplayer.yaml --session coop
mchd server command server list --session coop
mchd observe --screenshot --session coop --target bob
mchd client restart bob --session coop
mchd wait worldReady --session coop --target bob
mchd session stop coop
```

Use `--username` when the target is not a valid offline player name. Once both players have opened the same container, `mchd compare alice bob --session coop` compares item IDs and counts by shared slot index, excluding personal inventories. It cannot establish that two screens belong to the same block.

```sh
mchd compare alice bob --session coop --components --timeout-ms 3000
mchd compare alice bob --session coop --components --server-block 0,65,0
mchd watch container alice bob --session coop --components --server-block 0,65,0 --stop-on recovery
mchd network experiment --session coop --target bob --server-block 0,65,0 --slot 4 --profiles normal,slow,lossy --repeat 5
```

`--components` also compares fingerprints of persistent item component patches, such as damage or a custom name. `changedComponents` maps slot indices to differing patch keys. This excludes client-local defaults and transient data. A missing component response is an error; restart old clients with the updated bridge.

By default one sample is taken. `--timeout-ms` (0–60000) retries mismatches until the first matching sample or the retry budget expires. It does not cap the duration of an individual RPC. `equal`, `differences` and each client's `clocks` describe the final sample. After a retry, `firstMismatch` retains the first observed difference and clocks, even on success. `samples` and `elapsedMs` describe the whole comparison. Clients are sampled concurrently, not atomically: a transient difference does not establish network loss or the exact tick of a write.

Use `components: true` and `timeoutMs` in `minecraft_compare` or a suite step such as `compare: {kind: container, targets: [alice, bob], components: true, timeoutMs: 3000}`.

`network experiment` requires an English dedicated test server, Docker netem and an open disposable single chest. Reserve the empty slot exclusively: the experiment writes increasing stone counts and clears the probe on completion. Do not run concurrent shaping or interact with the chest. Existing custom root queues are not replaced. Profiles shape client egress (normal 0 ms, slow 150 ± 25 ms, lossy 80 ms with 2% loss). Times in ms include command dispatch, polling, rendering and bridge transport, not just game packets. `null` means no matching observation within `--timeout-ms` (default 5000); nearest-rank percentiles exclude timeouts. Use 1–20 trials per profile. After a forced kill, reset shaping and inspect the slot manually.

Run `watch container` in a parallel process while both screens stay open. `--duration-ms` defaults to 30000 (max 300000); `--interval-ms` adds 250 ms between samples by default (100–10000). `--stop-on` accepts `duration` (default), `mismatch` or `recovery` (first equal sample after a mismatch). `minecraft_watch_container` accepts the same settings in camelCase. The first client's artifacts contain a unique NDJSON stream with each sampled state and client clocks. The first mismatch includes recent session timeline references and subsequent screenshots or capture errors. Server observations use host time, not server ticks. RPC and screenshot time may exceed the window; short changes between samples can be missed.

`--server-block x,y,z` reads `Items` from the dedicated target named `server` in the overworld after each client sample. Use loaded blocks and English vanilla console output. `server.differences` compares IDs, counts and, with `--components`, persistent damage. `watch container --component-data` compares the full persistent patch against the server. The server sample is later, not atomic; a mismatch alone cannot prove lag.

For a single block use `--container-type chest` (default), `barrel`, `shulker_box`, `hopper`, `dispenser` or `dropper`. Choose the actual type: matching slot counts cannot distinguish a barrel from a chest. Replay restores contents, not redstone, automation, facing or connected inventories. Keep automation inactive.

```sh
mchd watch container alice bob --session coop --components \
  --server-block 0,65,0 --second-block 1,65,0 --duration-ms 30000
```

A vanilla double chest uses GUI order: the `type=right` block supplies indices 0–26 and its `type=left` partner supplies 27–53. The example faces south. The server checks both block states and reads the halves sequentially. MCP and YAML use `serverBlock`, `secondBlock` (coordinate arrays) and `containerType`.

`compare` reports `flow` from the first client to each other client when slots differ. Watch samples add `sincePrevious` for clients whose contents changed. `itemNet` is the signed quantity change per item; `conserved` checks each item and, when enabled, its component identity. `sources` and `destinations` describe observed decreases and increases, not proven transfers. By default only shared slots are included. With `--inventory`, each client's `sincePrevious` also includes that player's own 36 inventory slots and carried stack (index -1). Other players' inventories and world drops are outside that view. Never sum all clients' counts: each observes the same shared container.

In YAML, `target` overrides the CLI default, `parallel` dispatches concurrent calls, `barrier` waits for each target's condition, and `assert: {path: length, equals: 2}` checks a call's result. Concurrent dispatch does not guarantee same-tick execution. The optional `.github/scripts/multiplayer-smoke.mjs <config> <session>` requires a running test server named `server` and modifies its world.

MCP tools `minecraft_observe`, `minecraft_act`, `minecraft_compare`, `minecraft_wait` and `minecraft_scenario` use these same operations. `minecraft_session` can restart an EULA-approved server with `startServer`; `minecraft_call` with `server.command` sends one Minecraft console command.

## Execution control

With `--session` and no target, control every ready instance in that session. Add `--target alice` to select one instance. Omit both for a foreground client. Inspect `clocks` before and after a step.

```bash
mchd pause --session coop
mchd step --session coop --ticks 1
mchd step --session coop --frames 1
mchd observe --session coop --target alice --screenshot
mchd clocks --session coop
mchd resume --session coop
```

`--scope client` selects client ticks, `--scope server` selects dedicated or integrated simulation, and `--scope frames` selects rendering. `--ticks N` advances paused client and server ticks by default, without advancing paused frames. `--frames N` advances only paused renderers. A group step waits for all participants after each increment. It does not align absolute clocks or guarantee packet delivery order. If any participant fails, inspect `clocks` before continuing: completed steps cannot be undone.

Set a one-shot client breakpoint with `mchd break when 'health < 10' --session coop --target alice`. Numeric fields `health`, `tick` and `frame` accept `<`, `<=`, `==`, `>=` and `>`. `screen`, `phase`, `menuReady` and `worldReady` accept equality. Use the actual screen class from `observe`. `break wait` waits for a hit; `break clear` disarms it without resuming. A hit pauses that client's ticks and frames; a group step ends at the current round. Freely running peers do not pause automatically. `--timeout-ms` is a wall-clock budget, not game time.

`mchd timeline --session coop --limit 50` reads recent managed RPCs, observations, failures and state changes after shutdown. Add `--target` to filter. Records are bounded summaries, not a replay or a complete log of every tick. Treat artifacts as private: commands, chat and file paths may appear. MCP exposes the same operations through `minecraft_control` and `minecraft_timeline`.

## Virtual animation time

`clock` controls Minecraft `Util.getNanos()` and the `getMillis()` derived from it during client ticks, render extraction and drawing, and bridge input. It does **not** replace `System.nanoTime()`, OS time, the outer game loop, worker threads or server simulation. Tick counters, partial ticks and other sources of animation can still move. Use execution control separately to freeze simulation. `resume` returns to the real source, not a replay of elapsed wall time. Use disposable worlds when testing code that mixes clocks.

```bash
mchd clock freeze --session demo --target alice
mchd clock break --at-ms 200 --session demo --target alice
mchd clock advance --ms 400 --session demo --target alice
mchd clock wait --session demo --target alice
mchd clock resume --session demo --target alice
```

The first `freeze` or `rate --rate 0.5` starts an elapsed-time epoch. Changing speed (0 < rate ≤ 16) or freezing again preserves elapsed time. `advance` requires a frozen clock and moves by 1–600000 ms. A one-shot breakpoint clamps the clock at a future `--at-ms` even if a step overshoots. `wait` returns after rendering the target frame, using a wall-clock timeout. `status` reports elapsed and last rendered time; `clear` cancels a breakpoint without unfreezing. Keep rendering enabled. MCP: `minecraft_clock` with `request: {action: 'advance', ms: 50}`.

For a JVM stop, enable `debug: true` and arm `mchd debug method --class-name dev.mchd.bridge.VirtualClock --method breakpoint --session demo --target alice` **before** advancing. Inspect `debug status`, `stack` and `locals` at the completed frame. The JVM stop also suspends the bridge: clear the JDI breakpoint by ID and `debug resume` before `clock wait` or other game RPCs. The virtual clock remains frozen until explicitly advanced or resumed.

### Timestamped captures

```bash
mchd animation capture --session demo --target alice \
  --samples '[{"atMs":0,"key":290},{"atMs":100},{"atMs":200},{"atMs":300},{"atMs":400,"key":290},{"atMs":500},{"atMs":600},{"atMs":700},{"atMs":800}]'
mchd animation analyze path/to/frames.json \
  --curve '{"axis":"vertical","search":{"min":0,"max":48},"easing":{"showMs":400,"hideMs":400,"hiddenShift":48}}'
mchd animation diff fabric/frames.json neoforge/frames.json \
  --options '{"region":{"x":244,"y":436,"width":364,"height":44},"threshold":0.03,"maxDiffRatio":0.01}'
```

Start with a visible HUD, no open screen, client ticks and rendering running, execution breakpoints cleared and the manual clock released. Use 2–65 strictly increasing integer `atMs` values starting at zero, up to 600000. Each optional GLFW key is tapped **after** its sample, never on the last sample. The clock stays at that instant until the next client tick consumes queued key bindings. The bridge advances time between consecutive frames, checks renderer timestamps, then releases it. An interrupted sequence can leave the HUD toggled. `frames.json` stores actual timestamps, keys, ticks, frames, adapter and PNG paths. `diff` requires matching time and key schedules, not matching frame counters. It compares framebuffer pixels and saves per-time differences. Match the camera, lighting, game state, resolution and GUI scale across runs.

For regression suites use `animation: {samples: [...], curve: {...}}` as a step. `curve` is optional and also accepted by `capture`. Use a static background. `region` defaults to the detected hotbar; all distances are signed framebuffer pixels, positive right/down. `search` bounds displacement. `easing` predicts cosine visibility and displacement, reversing continuously at subsequent key taps. To check a custom curve or rebound, replace it with `expected: [{atMs: 0, opacity: 1, shift: 0}, {atMs: 100, shift: 12}, {atMs: 200, shift: -2}]`. Supply a clean `background` PNG (project-relative in suites), a zero-based `referenceSample` showing only the background, or include a zero-opacity expectation. Measurements estimate effective opacity from pixels, not shader variables. Inspect `opacityTolerance`, `shiftTolerance`, the report and frame strip; fully hidden objects cannot provide a displacement measurement.

Set `durationMs: 400` on a `temporal` or `hud` transition step or in a behavior experiment to sample each direction evenly over 400 virtual milliseconds; omit it for ordinary adjacent-frame capture. MCP `minecraft_animation` takes `request` with `action: capture` and `samples`, `action: analyze` with `manifest` and `curve`, or `action: diff` with `first`, `second` and optional `options`.

## Checkpoints and replay

Use a disposable session. Checkpoints interrupt running instances to flush world data. They restore files, not JVM memory, open screens, pending packets, mod threads or wall time. Keep the source JARs available. Check that each target has returned to the expected screen or world before replaying.

```bash
mchd snapshot create before-open --session coop
mchd snapshot list --session coop
mchd record start --session coop
# Inspect each player's GUI before a coordinate click to record a stable slot index.
mchd act chat 'Ready' --session coop --target alice
mchd record stop --session coop
mchd scenario export --session coop --output reproduce.yaml
mchd snapshot restore before-open --session coop
mchd wait worldReady --session coop --target alice
mchd replay --session coop
```

Replay runs actions again, including recorded server mutations. Inspect exported YAML before sharing it or running it against another world. Add assertions to make the reproduction a regression test. MCP exposes `minecraft_snapshot` and `minecraft_recording`.

### Reconstruct a failing assertion

```bash
mchd investigate run actions.yaml --setup world.yaml --budget 4
mchd investigate locate path/to/original/trace.json
mchd investigate recover path/to/before-2.json --branch inspect
mchd session stop inspect
```

`run` takes a trusted, sequential scenario for one local client. Use a fixed adapter and prebuilt JARs. `--setup` is optional: supply a scenario that creates one world, or omit it to start from the title screen. A setup should establish persistent state, not open a screen or hold a key. The runner creates a private session, stops it cleanly, saves `before-test`, and reopens its world on isolated branches. It never replaces an existing developer world. Allow disk space for the stopped source, snapshot and branch. Keep the source session and experiment directory while using recovery.

Example `actions.yaml` for a survival world initially on slot zero. The final assertion intentionally fails after pressing 3:

```yaml
schemaVersion: 1
name: Slot change
steps:
  - call: clock.freeze
  - call: input.dispatch
    with:
      events:
        - {type: key, key: 51, action: press}
        - {type: key, key: 51, action: release, delayTicks: 2}
  - call: player.get
    assert: {path: selectedSlot, equals: 0}
```

The final probe must assert one field: `player.get` (`selectedSlot`, `health`) or `runtime.lifecycle` (`phase`, `screen`, `overlay`, `gameReady`, `worldReady`, `worldLoaded`, `menuReady`, `inWorld`). Earlier assertions are prerequisites. A recording exported with `scenario export` can supply the actions; append a final probe and set `--target` to the recorded name. Use stable widget text or slot selectors and explicit waits. Choose `clock.freeze` / `clock.advance` or `clock.capture`, not a wall-driven `clock.rate`. Do not include credentials.

- `artifacts/investigations/run-*/report.json` links the trace, trials, physical snapshot and logical checkpoints. Each `before-N.json` marks the input prefix **before** a mutation. `recover` launches a new branch and reconstructs that prefix, verifies it and leaves the client running for inspection. A mismatched recovery also stays open and returns a nonzero status. This is reconstruction, not JVM memory rollback.
- `locate` reads a trace offline. `firstMismatch` includes transient departures, `finalMismatch` starts the last uninterrupted failing interval, and `lastMatching` is the last matching observation. Step 0 is the initial state. `tick` and `frame` identify completed boundaries; `probe` identifies a step observation, not a claim about an unobserved frame. More than 4096 state changes between drains aborts the trace.
- The two runs must agree on installed JAR hashes, ordered state changes, per-step probes, virtual clock state, and decoded pixels at every `clock.capture` sample. Raw startup Tick/frame numbers may differ. A mismatch reports `diverged`, never a confirmed reproduction. Both `reproduced` and `diverged` exit nonzero. Matching observations do not establish identical JVM state or causation.
- `--budget` defaults to 0. A positive budget permits up to 64 extra deletion trials, including a no-action control. Only the same observed assertion value counts; unrelated errors are inconclusive. A separate fresh launch checks `reproduce.yaml` with setup included and no checkpoint dependency. Check `standalone.confirmed` before sharing. `minimal` means each remaining single deletion passed, not global optimality. The unit of reduction is a scenario call, not an individual event inside it.

For manual experiments, `mchd snapshot fork before-test alternative --session source` starts the checkpoint topology with new endpoints and private game directories. Use `mchd call world.open '{"name":"trace-world"}' --session alternative --target alice` at the title screen, then wait for `worldReady` and `noScreen`. Use the saved **folder name**, not a display label or path. Stop or destroy the new session when done. MCP: `minecraft_snapshot` with `action: fork`, `session`, `name`, `branch`; `minecraft_investigate` with `config` and `request: {action: run, file: actions.yaml, setup: world.yaml, budget: 4}` or `locate` / `recover`.

## Shared investigation service

Run `mchd serve --jvms 2 --containers 2 --memory-mi-b 8192` in a supervised terminal. Clients under the same Unix user share `~/.mchd/service` (override with `MCHD_SERVICE_DIR`, private mode 0700). No TCP listener. Use trusted agents and absolute paths inside shared project configs. MCP `minecraft_service` accepts the same JSON under `request`.

```bash
mchd service '{"action":"submit","agent":"build","file":"inquiry.yaml","memoryMiB":4096}'
mchd service '{"action":"status"}'
mchd service '{"action":"events","after":0,"waitMs":20000}'
mchd service '{"action":"history","query":"selectedSlot"}'
```

Use the last event `seq` as the next `after`. Query status with optional `job` ID for the result path. History searches recent matches by file, outcome, hypotheses and source locations. SIGINT drains active work; queued jobs persist. Interrupted jobs are marked, not silently replayed. Keep submitted inputs stable. Each parallel game slot conservatively reserves one JVM, one container and the declared MiB. These are shared admission limits, not OS enforcement.

For live clients use `{"action":"acquire","agent":"build","config":"project.yaml","session":"demo","target":"alice","ttl":900}`. Keep the returned `token` private. Set `MCHD_LEASE` in the controlling CLI or MCP process for managed mutations, JDI, lifecycle calls, renewal and release. `handoff` takes `to`, `note` and optional `evidence`; give the new token to the recipient. Both renewal and handoff invalidate the old token. Reads and manual human takeover remain available. These checks coordinate trusted local agents, not hostile processes with filesystem access. Expiry does not stop games. Unleased games are outside the budget.

`health` takes `config`, `session`, `target` and samples heap, FPS, CPU, resident/container memory and filesystem usage. Missing process metrics are null. `collect` takes `config`, `session`, optional `olderThanMs` (default one day) and `apply` (default false). Only stopped sessions qualify. Installation copies are reproducible; identical artifact PNGs can share storage where filesystem cloning is supported. Byte estimates are logical, not measured disk savings. Worlds and reports are retained.

Set `recover: true` on `submit` for one automatic retry of a scenario-only inquiry after a checkpoint is recorded. A broker restart or transient bridge failure restarts the trace/verification phase from that report, not an arbitrary mid-input position. Keep all referenced inputs stable. The inquiry file fingerprint must match; jobs without a checkpoint remain interrupted on broker loss. Broker-created workers stop on parent loss, not independently launched sessions. Queue admission is FIFO.

## Automated investigation

Preview `mchd inquire inquiry.yaml` before executing `mchd inquire inquiry.yaml --run`. MCP: `minecraft_inquire` with `file` and optional `run: true`. Use only trusted inputs. Paths are relative to the inquiry file.

```yaml
schemaVersion: 1
config: project.yaml
scenario: actions.yaml
setup: create-world.yaml
reduce: 2
budget: {launches: 9, parallel: 1, events: 200, timeoutMs: 1800000}
fix: {replace: mod.jar, candidate: fixed/mod.jar, guards: checks.yaml}
```

Select evidence by supplying at least one of `session`, `experiment` (HUD experiment file) or `scenario`. A session enables log diagnosis (`target` defaults to alice); an unready client stops live investigation. Add `compare: {kind: players, targets: [alice, bob]}` to recheck multiplayer discrepancies. Visual controls isolate combination failures. A scenario triggers independent replay, optional call reduction, then write tracing or paired fix verification only after reproduction. `from` replaces setup and replay with a retained checkpoint report. `source` lists optional source roots.

The default budget allows six launch attempts, one concurrent game, 200 drained JDI events and 30 minutes. Limits apply per inquiry. Time is checked between launches, actions and strategies; in-flight calls and safe shutdown can overrun. Event batches exceeding the allowance stop analysis, not the JVM at the exact event. Reports under `artifacts/inquiries` distinguish observed evidence, writer locations and hypotheses. A nonzero exit requires review.

## Replay player gestures

Use an open storage menu in a disposable session. `mchd observe --inventory` reports the carried stack in `gui.cursor`. Use menu indices from `gui.slots`, not screen coordinates or inventory NBT IDs.

```sh
mchd watch container alice bob --session coop --inventory --server-block 0,65,0 --duration-ms 30000
```

After the first sample, use another terminal to perform the actions. For example, split 26 diamonds and put half into an empty slot:

```sh
mchd act slot right 0 --session coop --target alice
mchd act slot left 1 --session coop --target alice
```

| Operation | Effect |
| --- | --- |
| `left`, `right` | Vanilla pickup, placement, split or exchange |
| `shift` | Quick move between shared and personal slots |
| `swap 0 --hotbar 2` | Exchange menu slot 0 with the third hotbar slot |
| `drag 1,2,3`, `drag-right 1,2,3` | Distribute the carried stack evenly or one per eligible slot |
| `collect` | Double-click collection; pick up a stack first, then target its emptied slot |
| `drop`, `drop-stack` | Throw one item or the stack from the selected slot |

These are game menu actions, not desktop input or recordings of arbitrary physical clicks. MCP: `minecraft_act` with `action: {type: slot, operation: drag, slots: [1, 2, 3]}`. `record` also exports these actions as `gui.slot` steps.

For automatic reduction use `repro plan`, `reduce` or `verify` with `--observed` on the watch evidence. `--inventory` implies fingerprints. Add `--component-data` for stacks with persistent patches, including personal slots. Keep this evidence private. Start with empty cursors, use only `act slot` gestures (at most 16), and keep the menus open. Do not mix in server writes, other actions or JDI. The final shared-slot divergence must persist as described below. A missing timeline baseline, failed input or an incomplete action record prevents replay. The watch uses the last 1,000 RPC records per player.

An isolated pair of overlapping RPCs from distinct players becomes a `parallel` step. See `evidence.parallel` for the operation IDs. This dispatches both calls together, not necessarily on the same server tick. Same-player overlap and chains of three or more overlapping inputs are rejected.

Replay restores the container and both players' visible inventories, then runs gestures in order with two ticks between them, not at their original wall-clock speed. A deletion must reproduce the full shared and personal outcome to replace the original input. `different-state` means the server and control agree but no longer match the recorded state. Verification checks both players' final personal slots and cursors, not dropped entities, armor or offhand items. The exported YAML clears players' inventories and nearby dropped items; use it only in a disposable world.

## Reproduce intermittent failures

```bash
mchd repro verify "$WATCH" --observed -c bob.yaml --jar server.jar \
  --eula-file ./eula.txt --replace writer.jar --candidate ./fixed.jar \
  --tick-gaps 0,2,5 --repeats 10 --min-hits 2 --delay-ms 80
```

`reduce` and `verify` accept the same experiment settings (MCP `request.tickGaps`, `repeats`, `minHits`, `delayMs`). `--tick-gaps` is for gestures only. Each value runs a separate schedule with that many client ticks between input groups (default 2, zero skips the wait). After a parallel pair both clients wait concurrently. Supply up to eight distinct integers from 0 to 20. `--delay-ms` adds 0–500 ms of Docker egress delay to the subject, including bridge replies, in each branch. This requires the same netem helper as `network apply`. To run an exported YAML separately, apply that delay externally and reset it afterwards.

`--repeats` sets attempts per input per gap, including deletions (default 1; at most 30 attempts per input across gaps). State resets between attempts within a branch, not the JVM. `--min-hits` requires this many complete matches in each reproducing original batch (default 1). A nonzero count below the threshold is inconclusive. Reduction must preserve every reproducing gap. `scenarios` maps those gaps to exported YAML files. Verification requires clean candidate runs at all reproduced gaps for minimal input and all requested gaps for full input; a single candidate fault blocks verification regardless of the threshold.

In `report.json`, each batch's `examples` points to the first zero-based `trials` index for each outcome. `reproductionRate` counts complete matches among complete, partial and clean runs, or `null` without comparable runs. For a wholly clean batch, `iidFailureUpper95` is the one-sided 95% upper bound on failure probability **if** runs were independent and identically distributed. Ten clean runs still give an upper bound of about 26%. Shared session state or systematic timing can invalidate that assumption. Do not pool different schedules or treat `verified` as proof of absence.

## Replay a component difference

```sh
mchd watch container alice bob --session coop --component-data --server-block 0,65,0 --duration-ms 30000
mchd repro plan "$WATCH" --observed
mchd repro verify "$WATCH" --observed -c bob.yaml --jar server.jar --eula-file ./eula.txt \
  --replace writer.jar --candidate ./fixed.jar
```

Set `WATCH` to the returned evidence path. `--component-data` (MCP `componentData: true`) implies `--components` and saves registry-encoded persistent patches for shared slots, including custom text and nested items. Treat captures, plans, YAML and reports as private. Fingerprints alone cannot reconstruct a component-bearing stack. Use `--observed` for component-only failures. Each entry in `mismatches` lists differing patch keys in `changedComponents`. Raw plans store normalized SNBT values in `expected.components` and `actual.components`.

Patches must round-trip through the same registry, vanilla server and item command format. Unsupported syntax, truncated commands, patches over 32,768 characters or nesting beyond 64 levels can prevent replay. A vanilla server cannot restore unregistered mod components. Transient data and defaults are not patches. Exported YAML checks the target's component fingerprints; verification also checks the other slots.

## Reproduce a multiplayer count mismatch

Begin with two clients viewing the same synchronized single chest. If you don't know which client or slot will diverge, record without a debugger. Start the watch before the server writes and keep both screens open until it finishes:

```sh
mchd watch container alice bob --session coop --components --server-block 0,65,0 --duration-ms 30000
mchd repro plan "$WATCH" --observed
```

Use the returned `evidence` path as `WATCH`. Pass `--observed` to `plan`, `reduce` or `verify` (MCP `request.observed: true`). The same client must disagree with the server at every affected slot; the other must match throughout the container. The final three or more consecutive samples must show the same state over at least one second with both client tick counters advancing. Do not issue further server writes during confirmation. Recovery before the end, an incomplete capture, or a traced watch cannot establish this result. `evidence.kind: observed` and an empty `hits` list identify behavioral evidence, not a Java writer.

`mismatches` contains the joint signature. Top-level `slot`, `expected` and `actual` describe its first entry. `flow.control` and `flow.subject` compare the initial and final states; `flow.difference` compares final control to subject. A deletion that reproduces only part of the signature (`partial`) is not a valid reduction. A candidate that retains even one recorded mismatch is `still-failing`; unrelated differences are `regressed`. Only a match across the whole container passes.

By default, add `--trace-target bob --trace-slot 0` to the watch and arm a non-stopping `ItemStack.count` field watch first. This mode requires two consecutive samples of the same mismatch, a direct write on the observed stack from the server count to the divergent count, a matching reference client, and no trace overflow or eviction (`evidence.kind: direct-write`). It never falls back to observation alone.

Both modes reconstruct up to 16 structured `item replace block ... container.N with item[component=value,!removed] count` writes at the watched block. For the default traced mode:

```sh
mchd repro plan "$WATCH"
mchd repro reduce "$WATCH" -c bob.yaml --jar server.jar --eula-file ./eula.txt --replace writer.jar
mchd repro verify "$WATCH" -c bob.yaml --jar server.jar --eula-file ./eula.txt \
  --replace writer.jar --candidate ./fixed.jar
```

`WATCH` is the NDJSON file. If moved, add `--timeline path/to/server/timeline.ndjson`. Use a trusted Docker client config with explicit prebuilt `runtime.options.mods` including the suspect JAR. The control uses the other mods. The vanilla server JAR is relative to the project; the candidate and already accepted EULA file are relative to the working directory. Do not supply an active instance config. MCP: `minecraft_repro` with `config` and `request: {action: plan|reduce|verify, file, ...}` (`eulaFile` in JSON).

Before launching, `reduce` and `verify` check the original, control and candidate mod sets. The suspect must declare a client mod ID for the selected loader; a replacement must retain its IDs. A missing top-level dependency may be inside a nested JAR: inspect `environment.warnings` in the report. The report distinguishes the suspect `modIds` from `sharedModIds` installed on both clients.

Stop the recording session before replay on small Docker hosts. One replay can run at a time per shared game cache (`MCHD_CACHE_DIR`). With other managed games running, admission estimates 2 GiB per client and 1 GiB per dedicated server, including the new pair and server. `capacity` records the estimate, not a reservation. An idle daemon can still attempt a replay below 5 GiB. A busy cache or insufficient headroom returns `inconclusive` without launching a session. Other Docker workloads are not counted.

Each branch creates a fresh server and two clients. The reducer restores and checks the mapped slots between deletion trials within a branch. `minimal.yaml` contains a disposable flat-world setup at 0,65,0 and a one-deletion-minimal sequence of writes or gestures, not a copy of the original world. Run it only on a fresh disposable session with the same target names. It asserts the correct final counts, so the original mod should fail. `report.json` includes the trial states and JAR hashes. Only `verified` means the original reproduced both full and reduced inputs and the candidate passed both with matching reference, server and other slots. The verdict concerns these observed container states, not unrelated mod behavior or the absence of transient glitches.

## Field writes and fix verification

When tracing a slot, up to 200 unmatched instance writes are retained across drains. If a stack becomes visible later, `drainedSample` links its writer to the original event window. `trace.evicted` counts unmatched events dropped from this lookup. Use `--stop-on duration` to see later changes when the first mismatch is an ordinary propagation delay.

Use `mchd debug watch --class-name net.minecraft.world.entity.player.Inventory --field selected --session demo --target alice` on a JDI-enabled client to suspend at a write. `debug status` separates the writer (`hit`) from the declaring class, field, old and proposed values and instance ID (`write`). The event occurs before assignment. Use `debug stack`, `debug clear` and `debug resume` as for breakpoints. Static fields have no instance ID. A class not yet loaded stays pending until class preparation. Tiny v2 field mappings use the declaring owner.

Add `--trace` to a watch, line or method request to collect hits without an interactive stop. `debug drain` reads and clears the ordered buffer. Automatic traces redact string values and capture up to 24 stack frames per hit. Check `overflow`: an incomplete capture or a full 200-event buffer can leave gaps. Draining re-enables collection. Manual stops are independent. Tracing briefly suspends the JVM and can affect timings.

To correlate container samples with a writer, set a non-stopping `debug watch --trace` on a JDI-enabled client first, then run `mchd watch container alice bob --session coop --components --trace-target bob --stop-on recovery` (`traceTarget` in MCP). This consumes Bob's entire trace buffer; do not drain it concurrently. It does not install or remove probes. Sample 0 preserves old hits separately. Each `jvm` NDJSON record holds events since the prior drain, including stacks and proposed writes. Join by sample and event ID. `firstMismatch.jvm` and `recovery.jvm` summarize writers; `tickOffset` is event tick minus client sample tick when available. A positive offset is later, not a possible cause of that frame. Windows can include unrelated writes or miss earlier causes; inspect adjacent samples and `trace.overflow` before attributing a change.

```bash
mchd watch container alice bob --session coop --trace-target bob --trace-slot 0 --source ../Mod
mchd cause plan actions.yaml --source ../Mod
mchd cause trace actions.yaml --setup world.yaml --source ../Mod
mchd cause verify actions.yaml --from path/to/report.json --source ../Mod \
  --replace mod.jar --candidate ../Mod/build/libs/fixed.jar --guards checks.yaml
```

For `watch container`, `--trace-slot` (MCP `traceSlot`) filters **writer summaries**, not mismatch detection, by the shared slot's JVM `ItemStack` identity. Arm a non-stopping field probe first, e.g. `debug watch --trace --class-name net.minecraft.class_1799 --field field_8031` for unmapped Fabric 1.21.1. Empty slots have no identity. `direct-write` matches the sampled object, `previous-object` its previous occupant, and `later` a higher tick. Other objects and static writes count as `excluded` and remain in raw events. Without a slot, `stack-match`, `same-tick` and `unattributed` distinguish source matches from timing alone. `--source` indexes a local Gradle mod project once; match runtime namespaces or configure Tiny mappings. `sourceFrames` link class names to files; only a unique `direct-handler` matches an injected handler. A field write can be a constructor, copy or no-op; check `before` and `after` in the event before concluding that a mod changed a value.

Use the same sequential scenario format and final state probe as `investigate`. `plan` reads production Java/Kotlin sources without starting a game. It selects field watches and mutation methods from the final assertion and inputs; not all state has a single backing field. `trace` and `verify` need a trusted, local client and explicit prebuilt `runtime.options.mods`. `trace` also supports `bridgeOnly`. `--setup` creates the checkpoint world; alternatively, `--from` reuses a retained `investigate` or `cause` report with the same target, config, snapshot and original JARs. Without either, branches start at the menu. Only the disposable branches enable JDI automatically. Keep rendering enabled for screenshots.

`verify` launches two independent copies of one checkpoint, first with the original artifacts, then with exactly one JAR replaced. `--replace` is its original basename. Candidate and source paths are relative to the command's working directory; configured mods are relative to the project. Installed JAR hashes must match the planned files and bridge. `--guards` is a scenario of additional read-only calls with asserted paths, run at the end of both branches. Choose properties that must not change, such as `player.get` → `health` or `runtime.lifecycle` → `worldReady`.

Results are under `artifacts/causes/run-*`. `plan.json` lists selected probes and artifact hashes. Each branch's `events.json` associates input windows with JVM events, state boundaries and subsequent screenshots. Compare the writer location with the stack: `direct-handler` identifies a unique matching handler in the supplied sources, not proof it caused the bug. `possible-method-overlap` is only a lead. Events between input windows remain unattributed. A screenshot is a later observation, not necessarily the frame of the write. Keep artifacts private; they include inputs and world data.

Only `verified` exits successfully for `verify`: the original failed, the replacement passed, and the evidence and supplied guards were sufficient. `regressed` flags collateral state changes or newly failed guards. `still-failing` and `not-reproduced` distinguish a failed fix from a passing original. Missing guards, lost writes, unbound probes or changed timed pixels require review; incompatible starting conditions, failed baseline guards and infrastructure failures are inconclusive. Verdicts cover the tested inputs and observed state only. MCP: `minecraft_cause` with `config` and `request: {action: plan|trace|verify, file, ...}`; `minecraft_debug` supports `watch`, `trace: true` and `drain`.

## Source and compatibility diagnosis

Use `mchd explain trace.json --compact --source .` (MCP `compact: true`) to skip unchecked injection listings and unchanged contrasts. Site `line` comes from recorded evidence. Location `stack-line` projects that line onto today's file; `declaration` and `injection` are current source matches. `sourceEvidence.buildMatch: unverified` means no build-to-source attestation exists, even if line numbers agree.

MCP `minecraft_conflict` takes `config`, `mods`, `scenario`, optional `budget`, `source`, `jar`, `offline`. Use its `directory` as `minecraft_verify_conflict`'s `conflict` parameter with `replace: "beta.jar=build/beta-fixed.jar"`, optional `guards` and `offline`. Both launch real clients. Set a long client timeout; non-verified outcomes return the report with `isError: true`.

`mchd investigate verify --conflict artifacts/conflict-abc --replace beta.jar=build/beta-fixed.jar --offline` replays the original full and reduced sets, then substitutes a different build with the same loader mod IDs in both. Add `--guards extra.yaml` to run extra scenarios on fresh full clients. Use only trusted local conflict folders: they contain executable configurations and mods. Inspect `verification.json` in the new verification directory. Verification covers the recorded failure and supplied assertions only.

`mchd investigate conflict --mods a.jar b.jar helper.jar --scenario test.yaml --offline --budget 12` replaces the configured mod list. Supply all required dependencies and a standalone scenario including world setup. Each trial launches a fresh client. The reducer drops one JAR at a time, restoring required providers, and reserves one launch to confirm the same fatal injection message or assertion. `verified` describes a locally irreducible nonempty set under these rules, not a global minimum or proof of causation. `partial` means budget exhaustion or an unrelated control failure. Replay with `mchd regress <suite> -c <config> --offline` on the same machine. Add `--source` and `--jar` for static injection checks in `diagnosis.json`.

With `--jar`, add `--dependencies loader.jar mod.jar` and optional Tiny v2 `--mappings names.tiny --namespace intermediary`. `inherited` locates a declaration upstream, not an injectable body on the target. `points[].hits` counts exact INVOKE/FIELD references; `available` checks zero-based ordinal. Slice and opcode filters are not evaluated. Use runtime-transformed classes for loader patches. Name mapping is best-effort for overloaded obfuscated names.

Add `--jar /path/to/client.jar` (MCP `jar`) with a matching mapping namespace and JDK `javap`. `injectionChecks` compares declared JVM descriptors, suggests breakpoint locations on matches and lists pairwise risks on the later entry. Points include slice boundaries; sliced methods need manual review. These are source heuristics, not proof of bytecode instruction matches or runtime conflicts.

`injectionOverlaps` groups different source files targeting the same class and method name. Literal Mixin priorities are shown when available. Overloads, mutually exclusive source sets and different injection points can overlap without conflict. `migrationHints` pairs changed callers of matching GUI draws across versions on the same loader, in report order. These are observed call paths, not verified signature replacements.

Start with `failures`: a passing control with the same runtime and JAR hashes takes priority over a loader split. `inconsistent-repeat` means the recorded inputs also passed, not that every input was identical. `same-runtime-split` asks you to check artifacts first. A different caller for a unique, otherwise identical draw appears in `callerChanges` separately from `changes`. Historical reports without fingerprints are readable one case at a time, not comparable.

Run `mchd regress suite.yaml --offline` for a cached, network-isolated matrix of disposable clients. Analyze up to 32 cases at once. Keep the source checkouts at the same revisions as the binaries under test.

```sh
mchd explain case-default/alice.diagnosis.json --source .
mchd explain latest.log --source .
mchd explain ore.json --mod aperture_hud --source ../Knowledges ../Equator
mchd explain artifacts/regression/run-abc/report.json --source .
mchd explain fabric/report.json neoforge/report.json --source .
```

Pass files before `--source`. MCP: `minecraft_explain` with `files` (array), optional `source` (Gradle roots) and `mod` (GUI renderer or injector ID). No game, config or build is required. `diagnostics` holds standalone inputs. For a JVM stack (`.log`, `.txt`) or a diagnosis, `firstLocalSite` is the first frame with a matching local source. Follow its zero-based ID into `sites`; `locations` contains candidates, not proof the source matches the installed bytecode. A recorded line, an inferred method declaration and a Mixin annotation have different `kind` values. Unmapped names, overloads, generated lambdas and multiple worktrees can yield zero or multiple candidates. Use `assist inspect --stack` with a configured project for namespace translation.

`regress` saves numbered trace JSON beside each case for steps using `gui.trace` and `saveAs`. Keep the report and case folders together. The reader does not follow absolute evidence URLs or config paths in a report. Old reports without these files retain text summaries but cannot support a reliable draw comparison. `--mod` only filters draws, not suite pass/fail or stack evidence.

For one matrix or several reports, `cases` records outcomes, errors, mod hashes and traces. Reports must share the same scenario fingerprint and target and must not be baseline updates. Each `comparisons` entry references case IDs, with a passing control first on a split. `axis` identifies the changed runtime dimension: `version`, `loader`, `same-runtime`, `mixed`, `environment` or `unknown`. `outcomeSplits` counts opposite outcomes by dimension, not independent experiments. Check `changedJars` and environment before attributing a failure to a loader; null means missing artifact hashes. `assist diff` remains the stricter same-runtime comparison.

Trace comparisons match captures by order and name. They count duplicate submissions, ignore order within a frame, and compare item counts, text color/shadow and GUI bounds at equal logical resolutions. Coordinates are not compared across different sizes. Follow `site` from a changed entry to the renderer and injector. Unpaired, truncated or summary-only captures are flagged rather than reported as missing draws. Use paired screenshots to check actual visibility.

## Assisted mod debugging

```bash
mchd assist inspect --stack crash.txt
mchd assist plan --changed src/main/java/demo/mixin/HudMixin.java
mchd assist verify --feature hud
mchd assist verify --feature hud --before path/to/previous/report.json
```

`inspect` reads Fabric and NeoForge metadata, configured JARs and Java/Kotlin source trees. With `--session demo --target alice` it includes the current diagnosis and, for a stopped JDI thread, its stack. `--stack` accepts a Java trace or crash file up to 4 MiB. `--changed` overrides Git change detection. Locations are heuristic: a mixin source line identifies the injection declaration, not necessarily an executable game line. Use the suggested runtime method breakpoint when available.

`plan` writes `probe.yaml`, `suite.yaml` and `inspection.json` to a new directory under project artifacts without running the game. `verify` generates and executes the suite. Both accept `--feature auto` (default) or an explicit probe. Automatic selection prioritizes matched changed code; inspect the selected feature before using a live session. The probes do not infer arbitrary business rules.

| Feature | Probe and prerequisites |
| --- | --- |
| `hud` | Check F1 hide and restore transitions in a seeded survival world. For a live client start in-world, no screen, HUD visible and rendering enabled. |
| `vertical-hotbar` | Start with a horizontal bar, click its center in the pause menu and check for a vertical bar with a visible heart after unpausing. |
| `inventory` | Open inventory, verify a slot and close it. |
| `world` | Query integrated world state; assert seed on a disposable launch. |
| `network` | Wait for two connected clients, then compare player rosters. Requires `--session`, `--target` and `--peer` (defaults `alice` and `bob`). |
| `config` | Click the exact `--label` on the current screen, assert the click was handled and save the resulting screen tree. |

The HUD probe captures two ordered bursts and writes `temporal.png` (first toggle above the second) and `temporal.json`. It checks for visual change, a non-endpoint frame in each direction, frame continuity, reversal and restoration. Progress is estimated by projecting changed RGB pixels between the initial and toggled references, not by reading mod state. Camera movement, overlays and slow rendering can invalidate a sample. Review the strip before attributing a failure. A vanilla instant toggle is **not** expected to pass a fade check.

Use `--temporal '{"frames":16,"key":290}'` or add a `temporal` step to a regression suite. Optional `region: {x, y, width, height}` uses framebuffer pixels; default is the lower center. `noiseThreshold`, `minChangeDistance`, `minChangedRatio`, `intermediateThreshold`, `monotonicTolerance` and `returnThreshold` are normalized values. A failed or interrupted input sequence can leave the game toggled; observe before retrying.

`mchd assist diff --before old/report.json --after new/report.json` writes `comparison.json` beside the new report. Use reports produced with the same probe, runtime and starting state. Mismatched scenario fingerprints, target names, adapters, rendering settings and baseline updates are rejected. The comparison includes outcome transitions, staged JAR hash changes and numeric deltas. It cannot prove causality, equivalent live worlds or the contents of in-memory patches. Prefer disposable cases for comparisons.

### Incremental refresh

```bash
mchd assist refresh --session demo --target alice --build
mchd assist refresh --session demo --target alice --build --restart
```

Use only trusted projects. `--build` runs the configured `runtime.options.buildCommand` argument array or the Gradle wrapper's `build` without `clean`. A build failure leaves the client running. With `debug: true` and explicit `mods`, `refresh` compares the rebuilt JARs against the current process and uses JDI HotSwap for already-loaded, unambiguous method-body changes. Clear breakpoints and resume first. Existing active stack frames keep their old method bodies. HotSwap does not re-run initializers, reload resources or reapply Mixins. Use an explicit `--restart` for structural, loader or resource changes. Restart interrupts the game and does not reopen a singleplayer world. MCP exposes the same actions via `minecraft_assist`.

## Inspect a live crosshair HUD

In a disposable survival world with commands enabled, stand on solid ground facing a reachable test block. Use `mchd observe --screenshot --session demo --target alice` to read the current crosshair target, coordinates and held item without changing the scene. Then capture several styles in the same JVM:

```bash
mchd focus --session demo --target alice --at 0,102,0 --block cobblestone \
  --item stone_pickaxe --size 1280x720 --scale 2 --ticks 28 --cycle K --shots 3 --sneak
mchd focus --session demo --target alice --item diamond_pickaxe
```

`--at` aims from the player's eyes without moving closer. `--block` replaces the world block, `--item` overwrites the selected stack, and key taps can change mod settings. These changes persist; do not use them on a valuable world. The first image shows the current style, then one tap occurs between captures. The report links full frames and a centered PNG strip. `breakSeconds` estimates mining time from the game's destroy progress, not the label rendered by a mod. Check the pixels separately. Use `wait ticks 28` or `wait frames 2` on running clients; `step` is for paused clocks. MCP: `minecraft_focus` uses arrays for `at` and `size`.

## HUD behavior experiments

```bash
mchd behavior locate screenshot.png
mchd behavior plan experiment.yaml
mchd behavior run experiment.yaml
```

`locate` estimates the hotbar's position and orientation and the visible red heart icons in a framebuffer PNG. Coordinates are pixels from the top left, not GUI coordinates. Missing detections are not proof an element is hidden. This targets the stock nine-slot bar and normal survival hearts, not arbitrary resource packs, absorption or poison indicators.

```yaml
schemaVersion: 1
config: client.yaml
capacity: 1
budget: 8
mods:
  - name: layout
    jar: jars/layout.jar
    source: ../Layout
  - name: fade
    jar: jars/fade.jar
    source: ../Fade
```

Paths above are relative to the experiment file. Use a trusted local client config with the required version, loader and display settings. Put only shared libraries (such as Fabric API and Cloth Config) in its `runtime.options.mods`, relative to the project root. Each subject is one prebuilt JAR. Experiments disable builds and use fresh seeded survival clients. Keep the input files unchanged during a run.

`plan` reads Java/Kotlin source and Mixin injection sites, then writes reviewable Lab jobs, client configs, scenario, suites and `plan.json` under the project's `artifacts/behavior`. It does not launch Minecraft. A linked quarter-turn hotbar transform suggests `vertical-hotbar`; a HUD toggle linked to timed opacity changes suggests `hud-fade`. These are heuristics, not general program analysis. Override a subject with `checks: [vertical-hotbar]`, `checks: [hud-fade]`, both, or `checks: []` for a companion. Without source, specify checks explicitly. At least one check must be active.

`run` executes a bridge-only control, a shared-library control when applicable, each subject separately with the libraries, then all subjects together. Each disposable world uses a fixed floor and camera and expects a full row of ten hearts. The layout probe starts horizontal, opens the pause screen, clicks the detected hotbar center and checks the resulting orientation after returning to gameplay. This targets mods with a pause-menu toggle at that location. The fade probe checks F1 hide and restore at the detected bar, expecting intermediate frames only for variants containing a fade subject. A sample must be more than 5% of the reference change away from both observed endpoints. Slow rendering can miss an intermediate frame. Start with capacity 1 for timing-sensitive checks.

`behavior.json` links each observation to its report, screenshots and measurements. If all controls pass but the combination fails a HUD assertion or a named Mixin check, the runner removes subjects and looks for the same failure. `budget` caps extra launches including a fresh confirmation. `minimal: true` means removing any single remaining subject passed, not that no smaller set exists. A different error, missing dependency or timeout is not a match. Inspect `outcome`, `confirmation`, source locations and shared injection methods before assigning blame. Overlapping injections alone are not a conflict. MCP: `minecraft_behavior` with `action` and `file`.

For one project, `mchd assist verify --feature vertical-hotbar` checks the pause switch. A regression suite can use `- hud: {orientation: vertical, toggle: true, minHearts: 1, transition: fade}` after entering a world. Omit `transition` for layout only, or use `instant` to test the control. `minHearts` counts visible icons, not health points. A live session is not reset after these actions.

## Multi-project lab

Use a trusted `lab.yaml` to schedule separate mod projects together. Each job owns a disposable `alice` client. It never runs against a developer's existing world. A suite must be single-client and have no matrix; split versions into jobs. For prepared multiplayer sessions use `regress --session` instead.

```yaml
schemaVersion: 1
capacity: 3
jobs:
  - name: widgets
    config: ../Faded-Widgets/mchd.config.yaml
    feature: hud
    slots: 2
  - name: vertical
    config: ../Verticality/mchd.config.yaml
    suite: tests/vertical.yaml
    inputs: [common/src, fabric/src]
```

```bash
mchd lab warm lab.yaml
mchd lab status lab.yaml
mchd lab run lab.yaml
mchd lab run lab.yaml --failed
mchd lab watch lab.yaml --interval-ms 5000
mchd lab stop lab.yaml
```

- `capacity` and job `slots` default to 1. These are admission weights, not OS limits. Jobs with the same `group` run serially; automatic builds default to grouping by project root. Capacity includes idle warm clients. A second mutating command on the same manifest fails while a batch is running. `status` remains available. Different manifests and manually started clients have independent budgets.
- Use `--jobs widgets vertical` to select jobs. `warm` requires the selection to fit together. Use explicit prebuilt `mods` or `bridgeOnly: true` with `build: false`. Run only trusted projects: cold runs may invoke builds. Share `MCHD_CACHE_DIR` across projects to reuse installations.
- `warm` keeps clients running at the menu. A subsequent `run` checks the configuration, JAR contents, client identity and readiness before using each client once. Changed or dead instances are replaced. A nonempty batch releases unused lab clients, including jobs removed from the manifest. `stop` releases idle clients without deleting evidence. Keep the manifest at the same path until cleanup. Do not use the pool for manual play or editing JVM state.
- Choose `suite` or `feature` (`hud`, `vertical-hotbar`, `inventory`, `world`, or `config` with `label`). `hud` accepts `temporal` options. Config, suite and optional `baseline` report paths are relative to the manifest; scenario paths are relative to the suite. `inputs` lists files or directories relative to the project. Use narrow source paths, not generated logs or artifacts.
- `run --changed` checks file metadata for the project config, explicit JARs, tests, visual references, pinned report and extra inputs. With automatic mod discovery, supply `inputs`. Watching a source file does not rebuild an explicit JAR. `watch` runs this check repeatedly, emits one JSON line per nonempty batch and drains the current batch on Ctrl-C. An unchanged failure stays failed until rerun; `--failed` retries just previous failures. Plain `run` always executes the selection.
- Results stay in manifest order. Each batch links to project regression reports, JUnit files via their report directories, and comparisons against the latest compatible result for that job or its pinned `baseline: path/to/report.json`. A changed scenario, assertion, visual reference or runtime starts separate history. Changing mod bytes does not reset history. Lab state and summaries live under `.mchd/labs` beside the manifest. `status` shows live sessions, recent errors and evidence paths. MCP `minecraft_lab` accepts `action` (`warm`, `run`, `status`, `stop`), `file`, optional `jobs`, and `changed` or `failed` for `run`; use the CLI for continuous watching.

## Regression suites

`mchd regress suite.yaml` starts a disposable client at the main menu. Use `--session coop --target alice` instead to run against prepared instances. Existing sessions are **not** rolled back. Only run trusted suites: scenarios can change a world or stop a client. `examples/regression/bridge.yaml` runs the bridge smoke scenario and exits Minecraft.

```yaml
schemaVersion: 1
name: Inventory rendering
matrix:
  - {name: fabric-121, config: fabric-121.yaml}
  - {name: neo-262, config: neo-262.yaml}
steps:
  - scenario: open-inventory.yaml
  - visual:
      baseline: 'baselines/{case}/inventory.png'
      threshold: 0.05
      maxDiffRatio: 0.001
      masks: [{x: 0, y: 0, width: 100, height: 20}]
```

Matrix configs and scenario files are relative to the suite. Each config selects its own version, loader, Java runtime and mods. Cases run sequentially in separate sessions and continue after a failure. Omit `matrix` for the project selected by `-c`. A matrix cannot reuse `--session`.

Use `--update-baselines` only to approve new reference images. Baselines are PNGs relative to each project; matrix updates require `{case}`. Both tolerances default to zero. `threshold` controls per-pixel color sensitivity, `maxDiffRatio` is the allowed fraction of all pixels, and masks ignore rectangles in framebuffer pixels. Dimensions must match. Freeze frames or mask dynamic regions before comparing.

For multiplayer, start the server and clients first. `mchd regress examples/regression/multiplayer.yaml --session coop` expects Alice and Bob (`alice`, `bob`) looking at the same chest. A `compare` step takes distinct `targets` and a `kind`: `container` (visible shared slots), `inventory` (personal item IDs, counts and selected slot), `players` (roster, UUID and game mode, not latency), `player` (supply `fields: [health, selectedSlot]` or position/rotation fields), or `entities` (client-visible UUIDs, types, positions and dropped item stacks). For entities set `type`, `tolerance` in blocks and `minCount` (default 1). Use nearby observers. `timeoutMs` retries unequal samples, not RPC failures; sampling is concurrent, not atomic.

`mchd network apply --session coop --target bob --delay-ms 80 --jitter-ms 10 --loss-percent 0.5` affects **all outgoing eth0 traffic** of that Docker client, including bridge replies. Requires Linux netem and the `nicolaka/netshoot:v0.13` helper with `NET_ADMIN` in that container's network namespace. Use `network reset` to remove shaping. Suites reset applied conditions on exit. `network disconnect` stops the client; `network reconnect` starts it again with its saved identity and waits for world readiness. This is not an in-process socket reconnect.

Each run writes `report.json`, `junit.xml`, `reproduce.yaml` and referenced scenarios under `artifacts/regression/run-*` (project artifacts for `-c`, working directory artifacts for a matrix without `-c`). A failed case returns exit code 1 and attempts to preserve runtime logs, timeline, observations and screenshots before cleanup. Visual steps save `actual.png` and `diff.png`. Rerun the archived suite with the original config and equivalent starting state. Inspect logs, screenshots and YAML for private data before publishing. MCP: `minecraft_regress`, `minecraft_network`, `minecraft_consistency`.

For offline network tests set `runtime.options.netemImage` before starting clients to a trusted local image containing `tc` and netem support. The helper executes `tc` directly.

Disposable regression cases and `warmup` check the runtime exit code after shutdown. The bridge closing is not proof that the world was flushed. Snapshot operations reject unclean exits. For an existing session the caller owns shutdown: inspect the records returned by `session stop`.

## Local viewer

Run `mchd viewer --session coop` and open the complete printed URL. The viewer binds only to loopback; the URL grants control of that session. Do not share it. Stop the viewer with Ctrl-C; the game workers are independent.

Live frames are sampled, not video. Recent images are held in a bounded in-memory history; the event timeline remains on disk. Inspect a paused frame before interacting with it. After manual control ends, run `mchd observe --session coop --target alice` for the affected client before resuming automated input. A passive viewer frame does not count as that observation. Creating or restoring checkpoints interrupts live games, and replay repeats mutations.

## JVM source debugger

Set `runtime.options.debug: true` before starting a managed client or dedicated server. Use a trusted local machine: JDWP grants full process access and has no authentication. It listens on loopback only. Docker uses `docker exec` with Bash and `cat`, not a published debug port. The host needs a full JDK 21+ with `jdk.jdi`. Native, actions and Docker-backed sessions are supported, not WSL. Attach happens at game readiness, not during bootstrap.

```bash
jdi() { mchd debug "$@" --session demo --target alice; }
jdi method --class-name dev.mchd.bridge.BridgeRuntime --method pump
jdi status
jdi threads
jdi stack
jdi locals --frame 0
jdi fields                  # this, or --object ID from locals or fields
jdi clear                   # or --id ID to remove one breakpoint
jdi over                    # also into, out; inspect status after each step
jdi resume
```

Use `line --class-name com.example.Menu --line 42` or `exception --class-name java.lang.IllegalStateException` for source or exception stops. Method breakpoints cover all executable overloads. Exception stops include caught and uncaught throws; omitting the class matches every exception. Compile with `-g` for local names and line tables. `--thread ID` selects another suspended thread. Object handles are local to a stop. Inspection does not invoke getters or evaluate Java expressions.

The Viewer JVM tab and MCP `minecraft_debug` use the same controller (`request: {action: 'method', className: 'dev.mchd.bridge.BridgeRuntime', method: 'pump'}`). A hit suspends **all JVM threads**, including the game bridge. Use `debug resume`, not tick `resume`; clear recurring breakpoints first. Avoid long pauses on connected games: peers and watchdogs can time out. `timeline` includes `debug.stop` with client clocks when available, not local variable dumps.

By default use runtime class and method names. Optionally set `runtime.options.debugMappings` to a project-relative Tiny v2 file containing `named` and `debugNamespace` (default `intermediary`) columns. `debugSources` lists Java source roots relative to the project, defaulting to `src/main/java` and `src/client/java`. Mapped stops include the runtime identifiers and a local source path when available.

## Agent installation

The online installer retries interrupted archive transfers twice and resumes a partial file by SHA-256 on the next invocation. Servers without range support restart from byte zero. The complete archive must match the trusted digest before npm runs. `--offline` never requests a download.

Extract the online Skill or the portable `minecraft-headless-debug-<version>.tar.gz` from [GitHub Releases](https://github.com/KessokuTeaTime/mc-headless-debug/releases/latest) into the agent's skills directory, outside the mod. Set `SKILL` to the absolute path of the extracted `minecraft-headless-debug` directory. From a trusted mod project:

```bash
node "$SKILL/scripts/bootstrap.mjs" --help
node "$SKILL/scripts/bootstrap.mjs"
node "$SKILL/scripts/bootstrap.mjs" -- onboard . --run
```

`--help` and `--version` show the wrapper options and pinned version without installing anything. Use `-- --help` to see the CLI help instead. The second command prepares the tool and runs preflight only. Check `ready` before launching and `passed` after. The portable Skill includes the installer and checksum; add `--offline` before `--` to forbid installer downloads, not game downloads.

An existing `mchd.config.yaml` selects its smoke suite. Otherwise `onboard` selects an external Docker probe. Override with `--probe` to keep an initialized project untouched, or `-c <file>` for another config. Invalid configs and missing suites are reported instead of silently switching routes. Project adapters are executable code; only use trusted projects. The MCP equivalent is `minecraft_onboard` with `directory` and optional `run: true`.

The bootstrap reuses a healthy private installation or a compatible `mchd` on PATH. It installs the exact Skill version into `~/.mchd/tools` (override `MCHD_AGENT_HOME`) using offline npm with lifecycle scripts disabled. `--ensure` prints a JSON `command` and `args` for direct reuse. Pass `--` before CLI arguments. A damaged installation is rebuilt from the portable bundle or cached archive. `--update` stages a fresh copy; `--version X.Y.Z` selects a specific version for that invocation. Existing installations remain available to their running sessions. A failed update does not change the active installation.

The online Skill downloads the pinned installer directly from GitHub Releases and checks the digest shipped in the Skill. A source checkout without that checksum queries the GitHub API instead. For an unreleased version use the portable Skill or `--archive <file>` with a trusted adjacent `.sha256` file. For an HTTPS mirror, supply `--archive <url> --sha256 <trusted-hex-digest>`. A checksum detects corruption, not a compromised distributor.

`mchd skill` prints the workflow. Configure your MCP client to start in the mod project directory. With a private installation use `node` as the command and `["/absolute/path/to/scripts/bootstrap.mjs", "--", "mcp"]` as arguments. With a global installation:

```json
{
  "mcpServers": {
    "minecraft": { "command": "mchd", "args": ["mcp"] }
  }
}
```

`mchd-mcp` is also available as a standalone stdio command. `minecraft_probe` defaults to read-only preview; pass `directory` and `preview: false` for an external run. Use `prepareOnly: true` with `preview: false` to stage a snapshot for other tools. `minecraft_init` and `minecraft_smoke` are for project-owned configurations. Allow for a cold game install when setting tool deadlines.

To register the workflow separately in a compatible agent:

```bash
npx skills add KessokuTeaTime/mc-headless-debug@minecraft-headless-debug -g -y
```

## Development

Requirements:

- Node.js 24+
- pnpm 11.15.1
- Java 21 for Minecraft 1.21.1 and Java 25 for supported 26.x versions

```bash
pnpm install
pnpm check
pnpm test
pnpm package:bundle
```

`package:bundle` builds the workspace and bridges, then runs `package:smoke`. If the builds are already current, run `pnpm package:smoke` directly. It packs the individual packages, installs them in a temporary consumer, and produces one tested npm archive and SHA-256 file under `artifacts/distribution/`. Packaging may fetch third-party dependencies. The installer is checked in a separate global prefix with an empty npm cache and offline mode. This does not publish to a registry or substitute for the game matrix.

## Releasing

Run `pnpm release:version X.Y.Z` to synchronize package versions, the Skill pin and installer examples. Run `pnpm package:bundle`, `pnpm release:stage vX.Y.Z` and `pnpm release:npm` (dry run only). Verify `SHA256SUMS` in `artifacts/release/vX.Y.Z/` before sharing. Commit the version changes and push the matching stable `vX.Y.Z` tag to trigger Build. Protect release tags so only maintainers can create them. Branch builds only upload test artifacts; tag pushes create a GitHub Release without overwriting an existing one.

The online Skill archive includes the instructions, bootstrap script and installer checksum. Use the portable archive for offline setup. Extract the new Skill version to upgrade its pin.

Only the unified `mc-headless-debug` tarball goes to npm. After the stable GitHub Release exists, an authorized maintainer on the matching checkout with an authenticated GitHub CLI can run `npm login` and `pnpm release:npm --publish` for the first publication. This fetches the public release tarball, checks its GitHub digest and package identity, publishes it, compares the registry integrity and installs by exact version in a temporary directory. `pnpm release:npm --verify` runs the registry checks without publishing. A version already present with different bytes is an error, not an overwrite.

For subsequent releases configure npm trusted publishing for this repository, `build.yml` and environment `npm`, then set repository variable `MCHD_PUBLISH_NPM=true`. Leave it unset for GitHub-only distribution. If npm fails, rerun only the failed job.

## Security

The bridge binds to loopback only, uses a fresh random token for each session, and dispatches operations onto the proper Minecraft client or integrated-server thread. It must never accept arbitrary shell commands.
