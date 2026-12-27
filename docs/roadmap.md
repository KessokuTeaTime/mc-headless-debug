# Agent-driven Minecraft debugging

The goal is a persistent workspace in which an agent can reproduce a bug, inspect it, change the mod and verify the fix without taking over the developer's desktop. The reference case is two players opening the same chest: find the first divergent inventory update, inspect the responsible Java code, then turn the reproduction into a regression scenario.

## Milestones and acceptance criteria

1. **Sessions and sandboxes.** Start real clients in isolated displays without host input or audio. Reconnect from another CLI or MCP process. Separate ports, tokens, saves, settings, logs and artifacts. Observe a menu, click a widget, inspect the result, restart one client without disturbing another, and retain evidence after a crash or shutdown. Keep existing single-client scenarios working.
2. **Observation and interaction.** Return a consistent UI tree, screenshot and recent changes in one observation. Include slots, tooltips, overlays, focus and scale. Reject stale element references. Distinguish semantic actions, real game input and direct fixture setup; use coordinates for custom drawing. Verify a GUI flow without assuming a fixed resolution.
3. **Multiplayer.** Manage a dedicated server and two clients, assign player identities and compare their views of one container. Distinguish concurrent dispatch from execution coordinated at a tick barrier. Test disconnect and reconnect.
4. **Execution control.** Pause and advance server ticks, client ticks and render frames separately. Stop on conditions while keeping the controller responsive. Use wall time for deadlines; document animation clocks that cannot be controlled.
5. **Timeline and replay.** Record actions, events, logs, screenshots and assertions against instance clocks. Restore a consistent world and session configuration, replay inputs and export a regression scenario. A save checkpoint does not restore JVM memory.
6. **Debug viewer.** Watch multiple clients, inspect state differences and scrub history. Give a human exclusive input control on takeover; require a fresh observation before automation resumes.
7. **JVM debugging.** Use an external JDI controller for breakpoints, exceptions, stacks, locals and source stepping. Resume even when the in-game bridge thread is suspended.
8. **Regression testing.** Compare framebuffer baselines with explicit tolerances, exercise network conditions and run the same scenario across supported game and loader versions.
9. **Stabilization and real mods.** Run the full bridge scenario on all eight version/loader combinations. Load a real mod, exercise an input-driven transition and inspect adjacent frames. Check prerequisites, reuse validated artifacts, diagnose failed launches and reclaim private installations without touching saves. Verify the published file set in an external consumer before releasing.

10. **Assisted debugging.** Infer test targets from mod metadata, local source changes and Java frames. Generate reviewable scenarios, check both directions of a HUD transition and compare equivalent runs. Support opt-in incremental builds and method-body HotSwap without silently restarting a live game. Use a real mod and a negative control to verify that a test distinguishes a fade from an instantaneous toggle.

11. **Multi-project lab.** Queue mod projects within a shared slot budget, serialize conflicting builds and keep independent clients isolated. Reuse verified, unconsumed menu clients once. Run changed inputs continuously, retry failures and link compatible reports across batches. Prove parallel execution with real mods and recover from a failed job without losing other jobs' evidence.

12. **Behavioral validation.** Infer HUD layout and visibility checks from rendering code and Mixin targets. Locate the hotbar and health icons in actual frames. Exercise controls before judging the new layout. Run vanilla, shared dependencies, individual mods and their combination under the same inputs. Reduce a combination-only failure within a launch budget and report matching source locations without mistaking a failed control or unrelated crash for a conflict.

13. **Virtual animation time.** Keep deadlines and server clocks live while controlling client animation time. Verify renderer timestamps, clamp advances to a frame breakpoint and inspect that frame with JDI. Measure opacity and motion against timed curves, including reversals, and compare aligned frames across adapters.

14. **Failure reconstruction.** Automatically checkpoint a clean session before a test and journal input prefixes before mutations. Fork isolated sessions, reopen saved worlds, locate transient and sustained state changes at client boundaries, and verify replay before minimizing. Confirm the exported scenario independently of its checkpoint. No JVM heap rollback or blanket determinism claim.

15. **Write tracing and repair verification.** Plan bounded JDI probes from the failing assertion and Mixin targets. Separate the declaring field from its writer and correlate writes with input windows, state boundaries and frame evidence. Verify one prebuilt replacement on independent branches from the same checkpoint. Distinguish a reproduced fix from a failed baseline, incomplete trace or collateral regression.

16. **Automated investigation.** Route trusted evidence to diagnostics, multiplayer rechecks, visual controls or replay and write tracing. Bound launches and evidence collection per inquiry and retain a unified report.

17. **Shared service.** Queue investigations across projects, reserve resources, transfer live session leases and retain event cursors and searchable evidence across broker restarts.

18. **Service reliability.** Enforce leased mutations, sample live resource use, drain orphaned workers, recover checkpointed investigations once, and reclaim stale installation copies without deleting evidence.

19. **Shared debugger console.** Inspect multiple clients, review timeline and JVM evidence, compare reports, recover branches and observe resource reservations in the loopback Viewer.

20. **Unified installation and release acceptance.** Install the CLI, MCP server, Skill and all eight version/loader bridges from one archive without a checkout, registry access or project npm dependencies. Verify the installed tools from a separate project, retain project-local adapter overrides, preview Gradle settings, preflight loader requirements and run an isolated smoke suite. Exercise real mods, reproduce a failure, verify a replacement and clean up.

21. **External project probes.** Run a detected mod and an optional world-ready scenario directly from a read-only source tree. Stage JARs and dependencies outside the project, build only in a temporary copy on explicit request, and retain a replayable configuration and evidence after cleanup. Verify CLI and MCP against unchanged project contents on success and failure.

22. **Agent bootstrap.** Start from an installed Skill alone. Reuse a compatible CLI or verify and activate a pinned installer privately. Support offline first use, upgrades and recovery without replacing a working tool on failure. Preflight host requirements and select an existing smoke suite or an external probe before launching. Exercise both routes with no global installation.

23. **Versioned releases.** Synchronize package and Skill versions, stage offline and online distributions, publish matching stable tags on GitHub and optionally publish the verified unified npm package through trusted publishing.

## Boundaries

A session owns named instances and survives the caller. A sandbox isolates resources; it need not be a full VM. A target selects an instance; a player identity is not a process ID. Multiple clients alone do not imply multiplayer synchronization.

Keep process supervision outside Minecraft. Host backends own display, audio and process isolation; version adapters own game APIs. CLI, MCP and scenarios should share operations and capability negotiation. Keep bridge access authenticated and local. Desktop isolation is not a security boundary for untrusted mods.
