# MC Headless Debug

Run a real Minecraft Java client in Docker and debug Fabric or NeoForge mods from the terminal. The game has its own display and audio output, so it won't take over your mouse, keyboard or speakers.

Use `mchd` to reproduce a bug, inspect a running client or run a regression test. The same tools are available to coding agents over MCP.

## Install

You'll need Node.js 24+ with npm and Docker running Linux containers. Download the CLI archive and its `.sha256` file from [GitHub Releases](https://github.com/KessokuTeaTime/mc-headless-debug/releases/latest), then run:

```sh
shasum -a 256 -c mc-headless-debug-0.7.0.tgz.sha256
npm install -g --offline --ignore-scripts ./mc-headless-debug-0.7.0.tgz
mchd --version
```

The archive includes all listed adapters and their Java bridges. The first game launch needs network access to download Minecraft and prepare the Docker image.

To download the game and loader while your mod builds, run `mchd prefetch --adapter minecraft-java/26.3/fabric` in another terminal. This prepares the Docker cache without opening a game or reading the mod project. Subsequent projects using the same runtime share the installation.

For portable HMCL or PCL installations on Windows, point `MCHD_RESOURCE_ROOTS` at the launcher folders. To prefer a BMCLAPI-compatible mirror for verified game files, use PowerShell:

```powershell
$env:MCHD_RESOURCE_ROOTS = 'D:\Games\HMCL;E:\PCL'
$env:MCHD_MIRRORS = 'https://bmclapi2.bangbang93.com'
$env:MCHD_DOWNLOAD_STRATEGY = 'mirror-first'
mchd prefetch --adapter minecraft-java/26.3/fabric
```

After setup, run `mchd prefetch --check --adapter minecraft-java/26.3/fabric` to inspect the cache. In a configured project, `mchd smoke --offline` runs the client without external networking. The Docker image and prebuilt mods must already be available. See [download strategies and cache migration](docs/reference.md#preparing-dependencies).
## Try it on a mod

Build the mod, then run these commands from its Gradle project:

```sh
mchd onboard
mchd onboard --run
```

The first command checks the setup without starting Minecraft. If `ready` is true, the second runs the project's smoke suite or, if there's no `mchd.config.yaml`, launches a disposable client and takes a screenshot. Check `passed` and open the report for details.

For a project with both loaders, add `--loader fabric` or `--loader neoforge`. To ignore an existing configuration and keep generated files outside the project, use `mchd probe .` instead. Only run mods and project configurations you trust.

## Reproduce a HUD bug

Suppose the inventory contains two diamonds but the hotbar looks empty. Save this as `hotbar.yaml` to check whether the game submitted the item for drawing and capture the same frame:

```yaml
schemaVersion: 1
name: Hotbar
steps:
  - call: command.execute
    with: {command: 'item replace entity @s hotbar.0 with diamond 2'}
  - call: wait.ticks
    with: {ticks: 5}
  - call: gui.trace
    with: {item: 'minecraft:diamond', count: 2, screenshot: true}
    saveAs: diamond
    assert: {path: found, equals: true}
```

Start `mchd serve` in a separate terminal. From the mod project, run:

```sh
mchd iterate run hotbar.yaml --project . --checkpoint inventory
```

Compare `diamond.json` with `diamond.trace.png` in the reported output directory. A draw call can be clipped or covered. Its coordinates and caller help distinguish a layout problem from a missing draw.

Rebuild the mod and repeat the command. `--checkpoint inventory` restores the inventory before each repeat, but leaves the world running. Omit it to reload a clean save instead. When you're done:

```sh
mchd iterate stop --project .
```

## Find the code behind a draw or failure

```sh
mchd explain path/to/diamond.json --source . ../render-library
mchd explain path/to/crash-report.txt --source .
mchd explain fabric/report.json neoforge/report.json --source .
```

`explain` reads saved evidence without launching the game. It links recorded callers and Mixin handlers to Java or Kotlin sources. For the same regression suite, it separates version differences from loader and configuration differences. [Reading the results](docs/reference.md#source-and-compatibility-diagnosis)

## Agent installation

For a private install, download the online or portable Skill from [Releases](https://github.com/KessokuTeaTime/mc-headless-debug/releases/latest). The portable archive includes the CLI. [Skill setup and upgrades](docs/reference.md#agent-installation)

If `mchd` is already on your PATH, add this to your MCP client configuration:

```json
{
  "mcpServers": {
    "minecraft": { "command": "mchd", "args": ["mcp"] }
  }
}
```

## Supported versions

For versions outside the bundled matrix, maintainers can [generate and test a local adapter](docs/adapters.md#try-a-new-minecraft-release) from a source checkout.

| Minecraft Java | JDK | Fabric Loader | NeoForge |
| --- | ---: | --- | --- |
| 1.21.1 | 21 | 0.19.3 | 21.1.243 |
| 26.1.2 | 25 | 0.19.3 | 26.1.2.86 |
| 26.2 | 25 | 0.19.3 | 26.2.0.32-beta |
| 26.3 | 25 | 0.20.1 | 26.3.0.119 |
| 26.4.1 | 25 | 0.20.1 | 26.4.1.7-beta |

Docker supplies the game JVM. For [source debugging](docs/reference.md#jvm-source-debugger), set `JAVA_HOME` to a local JDK 21+ with `jdk.jdi`.

## Documentation

- [Command reference](docs/reference.md) · [Example scenarios](examples/scenarios) · [Bridge protocol](docs/protocol.md)
- [Persistent sessions](docs/reference.md#persistent-sessions) · [Multiplayer](docs/reference.md#dedicated-multiplayer) · [Audio recording](docs/reference.md#recording-game-audio)
- [HUD capture](docs/reference.md#isolating-hud-changes) · [Parameter matrices](docs/reference.md#parameter-matrices) · [Regression suites](docs/reference.md#regression-suites)
- [Build from source](docs/reference.md#development) · [Write an adapter](docs/adapters.md) · [Roadmap](docs/roadmap.md)

[GPL-3.0-only](LICENSE)
