# Runtime adapters

The engine does not contain Minecraft, ModLoader, mapping, Java, launcher, or operating-system version branches. It resolves one adapter ID and interacts only through `RuntimeAdapter`.

An adapter owns:

- Project detection
- Toolchain and Java requirements
- Mod artifact discovery and staging
- Bridge artifact acquisition
- ModLoader installation
- Headless display or container setup
- Process launch arguments
- Version-specific bridge implementation
- Declared runtime capabilities

## Track upstream versions

`pnpm adapter:watch` records Mojang's release and snapshot channels in `artifacts/upstream/upstream.json`. Snapshots are informational; NeoForge matching covers numbered 26.x releases only. For a new compatible release, the watcher downloads both clients to temporary storage, checks their sizes and SHA-1 digests, and writes `api.json`. Use `--compare` to include an already bundled release. The comparison covers declared members of Mixin target classes, not the whole game. Matching names and descriptors in another class suggest a move, not proof of one.

`pnpm adapter:watch --smoke --output artifacts/watch-run` uses a fresh candidate directory and runs the available loaders. The daily **Track Minecraft releases** workflow also runs manually. Only dual-loader success followed by promotion, bridge builds and packaging can open a draft PR from the default branch. Enable GitHub Actions pull request creation in repository settings. Failed runs retain diagnostics, not client JARs.

### Diagnose a port

Run `pnpm adapter:diagnose artifacts/upstream --log upstream.log` against the same checkout that produced `api.json`. Omit `--log` for selector-only analysis. The command prints JSON and writes `diagnosis.json` alongside the diff. CI includes it in `upstream-evidence` even after a failed build when the API report exists.

`missing-hook` and recognized javac errors are blockers. `review-selector` flags a changed member referenced by an active selector; `overridden-selector` only matched older sources. Candidate getters, overloads and moves are leads, not verified fixes. Use the listed scenario with the candidate adapter rather than its example version. A zero blocker count does not certify runtime behavior or rule out Gradle failures.
## Try a new Minecraft release

From a source checkout with Node 24+, JDK 25 and pnpm, run `pnpm install --frozen-lockfile` and `pnpm build`. The port tool uses published metadata from Mojang, Fabric and NeoForge. It does not edit the bundled adapter registry.

```sh
# Resolve the latest stable game and loader pins without writing files.
pnpm adapter:port --game latest

# Use a new output directory. Pass the original client JAR, not a mapped or merged JAR.
mkdir -p artifacts/ports
pnpm adapter:port --game 26.4.1 --client /path/to/26.4.1.jar \
  --output artifacts/ports/26.4.1 --smoke
```

`--output` alone generates a Gradle project, local adapter modules, configs and a regression suite. `--build` compiles both bridges. `--smoke` builds, prepares dependencies online, then runs network-isolated Docker clients and records the actual results. `--loader fabric` omits NeoForge. Use `--fabric <version>` and `--neoforge <version>` for explicit pins; otherwise the first stable Fabric release and highest stable NeoForge build for that exact game are preferred, falling back to a matching NeoForge beta. `port.json` records the selection. Keep the checkout in place: the generated modules reference its built runtime.

Supplying `--client` checks the JAR size and digest against Mojang and inspects required bridge Mixin selectors with `javap`. Name-only hooks do not prove signature compatibility. Missing selectors stop the build; inspect `hooks.json` and the generated sources. Compile and runtime failures can still expose API changes. Put version-specific source replacements under `adapters/minecraft-java/ports` and select them in the port plan rather than changing previously supported behavior. The 26.3 template targets named 26.3+ releases using Java 25, not snapshots or older obfuscated clients.

`smoke-passed` only covers the generated suite. Use the `report` path in `acceptance.json` with `mchd explain` to compare the two loaders. Check the screenshots and loader logs before deciding whether to add the adapter to the supported matrix. Generated workspaces do not ship in the installer. To rerun an existing build, `cd` into the output directory and use `mchd regress suite.yaml -c fabric.yaml --offline`.

After reviewing a trusted local dual-loader smoke run using the 26.4 overlay, run `pnpm adapter:promote artifacts/ports/26.4.1` from a clean checkout. This writes the adapter, bridge, registry, CI and package metadata. Run `pnpm install --offline`, rebuild and test the packaged CLI before release. Candidate-only edits to common Java must first be incorporated into shared sources.

## Adapter identity

Use hierarchical IDs:

```text
minecraft-java/1.21.1/fabric
minecraft-java/1.21.1/neoforge
minecraft-java/26.1.2/fabric
minecraft-java/26.1.2/neoforge
minecraft-java/26.2/fabric
minecraft-java/26.2/neoforge
minecraft-java/26.3/fabric
minecraft-java/26.3/neoforge
minecraft-java/26.4.1/fabric
minecraft-java/26.4.1/neoforge
```

The hierarchy is descriptive, not hard-coded. Third parties can register different games, launchers, or custom loader distributions.

## Module contract

Every adapter package exports:

```ts
export function createAdapter(): RuntimeAdapter;
```

Published packages must expose each adapter entry through both `import` and `default` export conditions so project-local resolution works from the installed CLI.

`mchd adapter list --bundled` lists the installed distribution without reading a project. `mchd adapter list` reads the project's mapping. A project-installed package takes precedence over the bundled copy. Only matching built-in IDs and package names use distribution lookup; custom package names and explicit paths resolve from the project. An error while importing an adapter is reported, not retried with another copy.

Its manifest is data:

```json
{
  "schemaVersion": 1,
  "id": "minecraft-java/26.2/fabric",
  "displayName": "Minecraft Java 26.2 + Fabric",
  "engineApi": 1,
  "target": {
    "game": "minecraft-java",
    "gameVersion": "26.2",
    "loader": "fabric",
    "loaderVersion": "0.19.3"
  },
  "capabilities": [
    "world.create",
    "command.execute",
    "gui.inspect",
    "screenshot.capture"
  ],
  "requirements": {
    "java": 25
  }
}
```

## Version sharing

Adapters should be thin compositions:

- A game-family launcher component
- A Minecraft-version bridge component
- A ModLoader bootstrap component
- A host backend component

Fabric and NeoForge adapters for one Minecraft version share the version bridge and differ only in loader bootstrap code. New Minecraft versions implement a new bridge module without changing the engine, CLI, scenarios, MCP server, or skill.

Use capability negotiation instead of version checks. A scenario that requires unavailable behavior must fail before launch with the missing capability names.
