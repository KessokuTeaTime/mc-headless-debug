---
name: minecraft-headless-debug
description: Launch and manipulate real Minecraft Java clients headlessly with MC Headless Debug. Use for mod runtime debugging, reproducible worlds, commands, players and entities, GUI inspection/input, screenshots, and visual regression scenarios on Fabric or NeoForge.
---

# Minecraft Headless Debug

Use `mchd` instead of launching a local game window when a Minecraft mod needs runtime or visual debugging.

## First use

`node <skill-dir>/scripts/bootstrap.mjs --help` and `--version` show the wrapper options and pinned version without installing. Put CLI arguments after `--`: `node <skill-dir>/scripts/bootstrap.mjs -- onboard --help`. Choose a loader with `-- onboard . --loader fabric` or `-- onboard . --loader neoforge`.

From a trusted mod directory, run `node <skill-dir>/scripts/bootstrap.mjs` (replace `<skill-dir>` with this Skill's absolute directory). Node.js 24+ with npm is required. The script reuses a compatible installation, otherwise verifies the versioned bundle and installs privately in `~/.mchd/tools` or `MCHD_AGENT_HOME`. Never install globally or edit PATH. Use `--offline` with the portable Skill to prohibit installer downloads. If a release is unavailable, use the portable Skill or pass `--archive /absolute/path/to/mc-headless-debug-0.7.0.tgz` with its trusted `.sha256` sidecar.

The default command is `onboard`, not a game launch. Inspect `route`, `ready`, `checks`, selected backend and mod versions. `smoke` uses the existing trusted configuration and suite; `probe` uses an external Docker workspace. Use `--probe` to ignore an existing config when the source must remain untouched. Never auto-enable `--build` or run an untrusted adapter. When ready and asked to test, use `node <skill-dir>/scripts/bootstrap.mjs -- onboard <directory> --run` with the same selection options. Check `passed` separately from `ready`.

For all `mchd ...` examples below, use `node <skill-dir>/scripts/bootstrap.mjs -- ...` or call `--ensure` once and prepend the returned `command` and `args` to each argument list. MCP: `node <skill-dir>/scripts/bootstrap.mjs -- mcp`, then `minecraft_onboard` with `directory` and optionally `run: true`. Already running a compatible CLI? Use `mchd onboard` directly.

Prefer Docker. Never mute Minecraft's sliders for isolation. Use `mchd call audio.inspect --session demo --target alice` (`minecraft_call` method `audio.inspect`) and verify `loaded` and `noOutput` before testing sound. Check `sources` for the expected event, `playing` state and nonzero gain. For an explicitly approved desktop launch only, use `mchd silent -- ./gradlew --no-daemon :fabric:runClient`, not bare Gradle. This covers OpenAL Soft and SDL, not independent native audio libraries.

For real sound evidence, launch with `mchd client start alice --session demo --audio` (MCP `minecraft_session` with `audioCapture: true`). This enables silent loopback, not continuous recording. Use `mchd audio record --duration-ms 3000 --session demo --target alice`, or bracket the event with `audio start` and `audio stop` on that target. Stop within 60 s and before closing or reloading. Use `mchd audio slice <wav> --from-ms 100 --to-ms 900` or `mchd audio spectrum <wav>` offline. MCP `minecraft_audio` accepts `request: {action: "record", durationMs: 3000}` or `{action: "slice" | "spectrum", file, fromMs, toMs}`; set `inline: true` for audio up to 10 s or a spectrogram PNG. Never play back on the user's speakers. Distinguish listening from inspecting levels or a spectrogram.

## Repeated tests

For a trusted prebuilt project, run `mchd serve` separately. Use `mchd iterate warm --project .`, then `mchd iterate run <in-world.yaml> --project .` after each rebuild. Do not create or open a world in the scenario. Repeat `--debug` for method HotSwap, `--loader` for dual-loader projects and `--setup <file>` for a custom baseline. Inspect `passed`, `refresh`, `reason`, `timings` and `report`. Each run restores a save, not JVM static state. Use `--restart` or disposable smoke for clean-process verification. Stop with `mchd iterate stop --project .`. MCP: `minecraft_iterate` with `action`, `project` and a `scenario` path for run.

For bounded same-world tests, add `--checkpoint player,inventory,region:0:64:0:8:4:8` (choose only needed scopes, one loaded region, dimensions 1–16) or `--reset reset.yaml` for custom cleanup. Other state persists; do not use this as a full rollback. A region replaces non-player entities. Confirm `worldReused` before comparing timings.

Run `mchd iterate run test.yaml --project . --matrix axes.yaml --checkpoint inventory` with `matrix: {item: [diamond, stick], count: [1, 2]}` in `axes.yaml`. Use `'give @s ${item} ${count}'` in a `command.execute` step. Inspect `rows`, `skipped`, `analysis`, `sheets` and `associations`; a correlation is not a cause. Keep the report directory together. Reproduce a trusted case with `mchd iterate run path/to/report.json --project . --row 2`. MCP accepts `checkpoint`, `reset`, `matrix` or a 1-based `row` with `scenario` pointing to the report.

For GUI bugs, use a scenario step `{call: gui.trace, with: {screenshot: true}, saveAs: frame}`. Compare `frame.json` and `frame.trace.png` from the same pass. Filter by `contains`, `item`, `texture` or `mixinMod` and assert `found`. Distinguish the direct renderer (`mod`) from an enclosing injection (`mixinMod`). A draw may be occluded; overlaps can be intentional. For isolated GUI comparisons use `screenshot.capture` with `saveAs` and `with: {layer: hud, samples: 3, stableFrames: 2}`. Black/white reconstruction estimates alpha; animated or shader-blended content can differ. Use a full-frame trace for confirmation.
For external helper mods pass `--dependencies /path/to/helper.jar` to `probe` (MCP `dependencies`). Read regression row `traces` for text and screenshot URLs. On `gui.trace`, `assert: {path: draws, where: {text: Diamond Ore, mixinMod: aperture_hud}, equals: 1}` checks a matching count without hard-coded indices. `serverConfigured` is not live bridge status; use `connectedDuringRun` and the scenario result.
## Workflow

Prefer `explain --compact` (MCP `compact: true`) for first-pass triage. A recorded line is not proof of a current source match. Check `sourceEvidence` and the build revision before editing.

For reproducible injection or assertion failures, call `minecraft_conflict` with `config`, all trusted `mods` including dependencies, a standalone `scenario`, and a launch `budget` (default 12). Allow several minutes per client. Only after `outcome: verified`, pass the returned `directory` as `conflict` to `minecraft_verify_conflict` with `replace: beta.jar=build/beta-fixed.jar` and optional `guards` scenario paths. Pass `offline: true` to both for prepared isolated Docker clients. Never run untrusted experiment folders.

For a saved failure run `mchd explain <report.json|trace.json|crash.txt> --source <mod-root> [library-root]`. Pass multiple reports from the same scenario to contrast loaders or game versions. MCP `minecraft_explain` accepts `files`, `source` arrays and an optional `mod` draw filter. Follow `firstLocalSite` or a changed draw's `site` into `sites[].locations`. Check changed JARs and environment before inferring a cause. Retain `case-*` sidecars with the report.

For isolated cached Docker runs pass `--offline` to `warmup`, `smoke`, or each `iterate warm/run` command. Build mods first. If refused, inspect `prefetch --check` and prepare missing files online. On slow connections use `MCHD_PROGRESS=json` and `MCHD_DOWNLOAD_STRATEGY=auto` with trusted HTTPS `MCHD_MIRRORS`.

While building, run `mchd prefetch --adapter minecraft-java/26.3/fabric` with the target adapter. Add `--check` for a local template audit without downloads. For portable HMCL/PCL/MultiMC installations set `MCHD_RESOURCE_ROOTS` to trusted game or shared launcher roots. A ready cache does not verify the Docker image or mod networking.

1. Prefer `mchd probe <directory> --preview` for an unconfigured mod. Check version, loader, JARs and missing dependencies. For dual-loader builds add `--loader fabric` or `--loader neoforge`. Use `--adapter minecraft-java/26.3/fabric --mods <jar...>` for explicit inputs. Do not install npm packages or create config in the source project. Use `--build` only for trusted Gradle wrappers; this executes host code in a temporary copy.
2. Repeat without `--preview` for a disposable Docker world and HUD screenshot. `--scenario <file>` adds a world-ready test. Inspect `passed`, `checks`, `rows[].errors` and the report. `--prepare-only` stages without launching. Use the returned `config` with `-c` for subsequent commands; re-probe after changing the mod. MCP: `mchd mcp`, then `minecraft_probe` with `directory` (preview by default, `preview: false` to run). Use `minecraft_init` only when a project-owned configuration is wanted. Existing configs use `mchd doctor --json` then `mchd smoke`. `mchd warmup` only checks startup. All launches can load project code. Allow enough time for the first installation.
3. Use a managed session below. On failure run `mchd diagnose --session demo --target alice` before retrying; inspect the evidence, not just the category.
4. For transitions use `mchd burst --session demo --target alice --key 290 --frames 8` (F1 plus consecutive PNGs, rendering must be enabled). Check frame numbers and the actual pixels.
5. Stop the session. Preview `mchd session prune demo` before requesting removal of rebuildable private installations. Only pass `--apply` with permission.

MCP: `minecraft_environment` with `action: doctor`, `warmup`, `diagnose` or `prune`; `minecraft_burst` with `session`, `target`, optional `key` and `frames`.

Put an optional destination before the JAR list: `mchd init <directory> --adapter <id> --mods <jar...>`. Paths in `--mods` are relative to that destination. For disposable `smoke`, `assist verify` or `regress` runs, check that each owned row reports exit code 0 and its session is absent from `mchd session list`. Do not remove unrelated sessions. `connected: false` describes the starting network configuration, not cleanup.

Never expose the bridge beyond loopback or print its token. Prefer deterministic tick waits and explicit state assertions over wall-clock sleeps.

## Automated investigations and shared clients

Start with `mchd inquire inquiry.yaml` to review the strategy before `--run`. Supply a session for diagnostics, an experiment for visual controls or a scenario ending with a supported assertion for failure reconstruction. Use `mchd service` or `minecraft_service` to coordinate clients when a broker is running. Never print a lease token. Use `MCHD_LEASE` privately for leased mutations and release. Check `health` before intervening. Do not take over a human-controlled client.

## Persistent clients

For work across invocations, use `mchd session create demo --backend docker` and `mchd client start alice --session demo` instead of `mchd run`. Check `mchd session list` before creating another client. Pass `--session demo --target alice` to `wait menuReady`, `observe --screenshot`, `act click --text <label>`, `call` and `scenario run`. Use the exact label from the current observation. Stop with `mchd session stop demo`; `view --session demo --target alice` reads the last observation offline. Do not destroy saved worlds without permission.

`client start` is asynchronous. Inspect `mchd client status alice --session demo` or `minecraft_session` with `action: clientStatus` before acting. `ready` confirms the running game's authenticated bridge, not necessarily its title screen. On `crashed`, read the reported log before retrying. Do not treat a readable token as proof of readiness.

## Multiplayer

Use a disposable world and a matching runnable server JAR. Never accept the Minecraft EULA for the user. After user acceptance, `server start server --session demo --jar <path>` uses the server's saved `eula.txt`. Wait for `wait ready --session demo --target server`, then `client start alice --session demo --connect server` and repeat for Bob. `wait worldReady` each player. Use `server command server list --session demo` for authoritative presence. `act chat`, `act use-block`, `act hover --slot`, `act scale` and `compare alice bob --session demo` support shared-world inspection. Re-observe after scale or screen changes; never reuse a reference from another instance. Use `examples/scenarios/multiplayer.yaml` for a two-player barrier and assertions; barriers do not lock game ticks.

If counts match but item state differs, use `compare alice bob --session demo --components --timeout-ms 3000`. Check `changedComponents` by slot and `firstMismatch` for differences that resolved on retry. Confirm both clients opened the same block independently.
For an armed `debug watch --trace`, use `watch container alice bob --session demo --trace-target bob --trace-slot 0 --source ../Mod`. This consumes Bob's trace buffer. Check `trace.overflow`, the writer's object ID, values and source matches. A shared tick alone does not identify a writer.

Use `repro plan <watch.ndjson>` for a sustained count mismatch with a direct slot writer. Without JDI, watch two synchronized clients with `--components --server-block x,y,z` until duration ends. For double chests specify the right half first and `--second-block x,y,z` for the left. For component-bearing items use `--component-data` instead of `--components` to retain private replay data, including player text. Pass `--observed` to each repro command only for an untraced recording with persistent differences on one client. Inspect every `mismatches` entry and `flow.difference.itemNet`; net changes within a container alone do not prove duplication. `repro verify` needs a trusted subject mod config, `--jar`, `--eula-file`, `--replace` and `--candidate`. Only claim `verified` for the recorded inputs and guard slots. Never replay the exported setup in a saved world.

For player-triggered shared-slot faults, add `--inventory` to the watch. Start with empty cursors, wait for a baseline, then issue only `act slot <operation> <indices>` actions (up to 16). Overlap is limited to isolated pairs from distinct players. Use `observe --inventory` for the carried stack. No server writes or live JDI in this mode. Replay checks each player's inventory and cursor as guards. Dropped entities are not part of this check.

For intermittent failures, try `--repeats 5 --min-hits 2` with `repro reduce` or `verify`. Gesture captures also accept `--tick-gaps 0,2,5`. Use `--delay-ms 80` for subject egress delay with Docker netem. Compare `batches` separately by gap; `examples` indexes into report `trials`. Clean attempts in the same JVM are not proof of independent sampling or absence of defects.

Stop unused capture sessions before replay. `reduce` and `verify` share one replay slot per game cache. Inspect `environment` for shared IDs and dependency warnings, and `capacity` for the Docker estimate. Candidates must preserve the suspect mod IDs; do not substitute an unrelated JAR to simulate a fix.

## Execution

Use `pause --session demo`, `step --ticks 1 --session demo`, then `step --frames 1 --session demo` before observing new pixels. `clocks` reports independent counters. Use `--scope server` or `--scope client` to isolate one simulation and `--target` to narrow the selection. `break when 'health < 10'` and `break wait` require a client; a hit freezes that client only. `timeline --session demo` reads recorded actions and changes. Always resume or stop the session before handing it back unless the user wants it paused.

## Trace writes and verify a fix

Use `debug watch --class-name <owner> --field <name>` on a managed JDI client. With `--trace`, collect and clear events via `debug drain`; check `overflow`. Review `cause plan actions.yaml` before launching `cause trace actions.yaml --setup world.yaml`. `cause verify actions.yaml --from <report.json> --replace <original.jar> --candidate <new.jar> --guards checks.yaml` compares two fresh branches. Read `events.json` before assigning cause: a target-method overlap does not prove a Mixin ran. Only report `verified` for the tested inputs and guards. MCP: `minecraft_cause`.

## Virtual animation time

`mchd clock freeze|advance|rate|break|wait|status|clear|resume` controls client Minecraft Util time, not simulation or wall deadlines. `clock break --at-ms 200` stops on the rendered frame; arm JDI method `dev.mchd.bridge.VirtualClock.breakpoint` for JVM inspection, then resume JDI before game RPCs. Release manual clock control before `mchd animation capture --samples '[{"atMs":0,"key":290},{"atMs":200},{"atMs":400,"key":290},{"atMs":800}]'`. Keys fire after each sample. Use `animation analyze` for curves and `animation diff` for matched schedules. MCP: `minecraft_clock`, `minecraft_animation`. For timed F1 checks pass `--temporal '{"durationMs":400,"frames":8}'` to `assist verify --feature hud`.

## Reproduction

For a local state assertion use `mchd investigate run actions.yaml --setup create-world.yaml --budget 4`. The final step must assert a lifecycle field or player health/selectedSlot. Read `outcome` and `location` before blaming an input: `diverged` is not a reproduction. `investigate locate <trace.json>` is offline. `investigate recover <before-N.json> --branch inspect` reconstructs a pre-action state and leaves a live client. Keep the source session, snapshot and report together. Share `reproduce.yaml` only after `standalone.confirmed`. For multiplayer, fork the full session with `snapshot fork <snapshot> <branch> --session <source>`; manually reopen singleplayer saves via `world.open`. MCP: `minecraft_investigate` and `minecraft_snapshot`.

On a disposable session, checkpoint with `snapshot create before --session demo` before recording. Use `record start`, perform the reproduction, then `record stop` and `scenario export --output reproduce.yaml` with the same session. Inspect the YAML for sensitive data and destructive operations. Restoring a checkpoint replaces game files and restarts live instances; obtain permission before replacing user state. Re-establish the original screen or world before `replay`. This is action replay, not JVM rewind.

## Viewer handoff

`mchd viewer --session demo` prints a private loopback URL. Keep the process running during handoff. While a human controls the client, do not retry rejected input. After release, run `observe` for that target and re-evaluate the current screen before acting.

## JVM debugging

For opted-in managed sessions (`runtime.options.debug: true`, host JDK 21+), use `mchd debug status --session demo --target alice` or MCP `minecraft_debug`. Arm `method`, `line` or `exception`; inspect `stack`, `locals`, `fields` and step `into`, `over` or `out`. A JVM stop freezes the bridge. Clear recurring breakpoints and use **debug resume** before waiting on game RPCs. Avoid copying sensitive variable values into reports.

## Change-driven debugging

Use `mchd assist inspect` for metadata and source candidates. Add `--stack <file>` or a managed session and target to correlate crash or suspended JVM frames. `mchd assist plan --changed <paths...>` emits reviewable YAML. `mchd assist verify --feature hud --duration-ms 400 --frames 8` launches an isolated survival client and checks F1 fade and restoration; inspect `temporal.png`, not just the exit code. Other probes: `inventory`, `world`, `config --label <text>`, `network --session <name> --peer bob`. Pass `--before <report.json>` to compare a subsequent equivalent verification. MCP: `minecraft_assist` with `action` set to `inspect`, `plan`, `verify`, `diff` or `refresh`.

`refresh` changes a running JVM. Only on permission, use `mchd assist refresh --session demo --target alice --build` for a trusted project with JDI and explicit mod paths. Clear breakpoints and resume first. Do not automatically restart on HotSwap rejection; `--restart` interrupts the client and loses transient state.

## HUD behavior and compatibility

`observe --screenshot` includes `crosshair`. For a reachable target in a disposable singleplayer world use `mchd focus --session demo --target alice --at 0,102,0 --block cobblestone --item stone_pickaxe --size 1280x720 --scale 2 --cycle K --shots 3 --ticks 28`. This changes the world block, aim, held stack and mod style. Add `--sneak` for labels revealed by holding Shift. Inspect the center strip, not just the estimated break time. Omit mutations for read-only captures. MCP: `minecraft_focus`. Use `wait ticks 28` on a running client, not `step`; `block.inspect` requires `{"position":[0,102,0]}`.

Use `mchd behavior locate <png>` for actual hotbar and heart bounds. Review `mchd behavior plan <experiment.yaml>` before running trusted JARs with `mchd behavior run <experiment.yaml>` or `minecraft_behavior`. Give each subject a `name`, `jar` and `source` or explicit `checks` (`vertical-hotbar`, `hud-fade`). The base config lists shared dependencies, not the subjects. The rotation probe clicks the hotbar center in the pause menu. Compare the actual frames before and after. `control-failed` and `inconclusive` do not establish a mod conflict. For `reproduced-conflict`, cite the confirmed subset and check shared Mixin targets against the source; do not infer fault from overlap alone.

## Multi-project lab

Use `mchd lab status lab.yaml` before starting a trusted batch. `lab warm` reserves disposable menu clients for prebuilt JARs. `lab run lab.yaml --jobs widgets vertical` consumes each once and frees unselected clients. Read each row's `errors`, `report`, `status` and `comparison`; retry failures with `--failed`. For continuous checks use `lab watch lab.yaml` or schedule `minecraft_lab` with `action: run`, `file` and `changed: true`. Stop idle clients with `lab stop lab.yaml` before moving the manifest. Never use a warm client as a persistent debugging session.

## Regression checks

Use `mchd regress suite.yaml` for disposable cases, or pass `--session coop --target alice` for a prepared multiplayer fixture. Inspect `report.json`, `junit.xml`, `reproduce.yaml` and case evidence in the returned directory. Never replace PNG baselines just to make a failure pass. Network shaping affects the test client's outgoing bridge traffic too; reset it before interactive diagnosis. MCP exposes `minecraft_regress`, `minecraft_network` and `minecraft_consistency`.

## Common calls

```bash
mchd call runtime.status
mchd call command.execute '{"command":"time set noon"}'
mchd call entity.spawn '{"type":"minecraft:zombie","position":[0,64,3]}'
mchd call gui.inspect
mchd call screenshot.capture '{"name":"hud"}'
```

For repeatable debugging, write these operations as a scenario YAML file and commit it with the mod's tests.
