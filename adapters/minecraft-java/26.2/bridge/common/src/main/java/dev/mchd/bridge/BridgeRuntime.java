package dev.mchd.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import dev.mchd.bridge.mixin.AbstractContainerScreenAccessor;
import dev.mchd.bridge.mixin.ChatComponentAccessor;
import dev.mchd.bridge.mixin.CreateWorldScreenInvoker;
import dev.mchd.bridge.mixin.KeyboardHandlerInvoker;
import dev.mchd.bridge.mixin.MouseHandlerInvoker;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.resources.sounds.SoundInstance;
import net.minecraft.client.Screenshot;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.client.gui.screens.inventory.InventoryScreen;
import net.minecraft.client.multiplayer.chat.GuiMessage;
import net.minecraft.client.gui.screens.worldselection.CreateWorldScreen;
import net.minecraft.client.gui.screens.worldselection.WorldCreationUiState;
import net.minecraft.client.input.CharacterEvent;
import net.minecraft.client.input.KeyEvent;
import net.minecraft.client.input.MouseButtonEvent;
import com.mojang.blaze3d.platform.InputConstants;
import com.mojang.blaze3d.systems.RenderSystem;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.TagParser;
import net.minecraft.resources.Identifier;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.Difficulty;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ContainerInput;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.entity.EntitySpawnReason;
import net.minecraft.world.entity.EntityType;
import net.minecraft.world.level.entity.EntityTypeTest;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import org.jspecify.annotations.Nullable;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.Set;
import java.util.function.Predicate;
import java.util.regex.Pattern;

final class BridgeRuntime {
    static boolean checkpointScreenOpen(Minecraft game) { return MinecraftAccess.screen(game) != null; }
    private final WorldCheckpoint checkpoint = new WorldCheckpoint();

    static int checkpointSlot(ServerPlayer player) {
        return player.getInventory().getSelectedSlot();
    }

    static void restoreSlot(ServerPlayer player, int slot) {
        player.getInventory().setSelectedSlot(slot);
        player.connection.send(new net.minecraft.network.protocol.game.ClientboundSetHeldSlotPacket(slot));
    }

    static net.minecraft.world.level.levelgen.structure.templatesystem.StructureTemplate captureRegion(
            net.minecraft.server.level.ServerLevel level, net.minecraft.core.BlockPos origin, net.minecraft.core.Vec3i size) {
        return BridgeApi.captureRegion(level, origin, size);
    }

	private static final Pattern SAFE_SCREENSHOT_NAME =
			Pattern.compile("[a-zA-Z0-9][a-zA-Z0-9._-]*");
	private static final Pattern SAFE_ENTITY_TYPE =
			Pattern.compile("[a-z0-9_.-]+:[a-z0-9_./-]+");
	private static final Set<String> LOADING_SCREENS = Set.of(
			"ConnectScreen",
			"GenericMessageScreen",
			"LevelLoadingScreen",
			"ProgressScreen",
			"ReceivingLevelScreen"
	);

	private final ConcurrentLinkedQueue<PendingCall> calls = new ConcurrentLinkedQueue<>();
	private final List<TickWaiter> waiters = new ArrayList<>();
	private final List<FrameWaiter> frameWaiters = new ArrayList<>();
	private final List<Observation> observations = new ArrayList<>();
	private final List<ScheduledAction> scheduledActions = new ArrayList<>();
	private final List<InputSequence> inputSequences = new ArrayList<>();
	private final Map<String, ElementReference> elementReferences = new HashMap<>();
	private final IdentityHashMap<Object, Long> elementReferenceIds = new IdentityHashMap<>();
	final ExecutionControl execution = new ExecutionControl();
	private long tick;
	private long frame;
	private long screenReferenceSerial = java.util.concurrent.ThreadLocalRandom.current().nextLong();
	private long nextElementReferenceId;
	private @Nullable Screen referencedScreen;
	private long stopAtTick = -1;
	private @Nullable WorldCreation worldCreation;
	private boolean worldOpening;
	private boolean worldLeaving;
	private volatile boolean resourcesReloading;

	CompletableFuture<JsonElement> dispatch(
			String adapterId,
			String method,
			JsonObject params
	) {
		CompletableFuture<JsonElement> result = new CompletableFuture<>();
		this.calls.add(new PendingCall(adapterId, method, params, result));
		return result;
	}

	private FrameBurst burst;

	static long realNanos() { return net.minecraft.util.Util.getNanos(); }

	void frame(Minecraft minecraft) {
		this.frame++;
		if (burst != null) {
			burst.capture(this, minecraft, tick, frame);
			if (burst.done()) burst = null;
		}
		this.execution.boundary(this, minecraft, this.tick, this.frame, true);
		VirtualClock.INSTANCE.boundary(frame);
		this.frameWaiters.removeIf(waiter -> {
			if (waiter.result.isCancelled()) {
				return true;
			}
			if (this.frame < waiter.targetFrame) {
				return false;
			}
			JsonObject result = ok();
			result.addProperty("frame", this.frame);
			waiter.result.complete(result);
			return true;
		});
		this.completeObservations(minecraft);
	}

	private void completeObservations(Minecraft minecraft) {
		if (this.observations.isEmpty()) return;
		for (Observation observation : this.observations) {
			if (observation.result.isCancelled()) continue;
			try {
				JsonObject result = new JsonObject();
				result.add("gui", this.inspectGui(minecraft, observation.components, observation.componentData,
						observation.inventory, observation.traceSlot));
				result.add("input", this.inputState(minecraft));
				result.add("lifecycle", this.lifecycle(minecraft));
				result.add("crosshair", FrameTarget.inspect(minecraft));
				if (observation.screenshotName == null) {
					observation.result.complete(result);
				} else {
					this.saveScreenshot(minecraft, observation.screenshotName, screenshot -> {
						result.add("screenshot", screenshot);
						observation.result.complete(result);
					}, observation.result::completeExceptionally);
				}
			} catch (RuntimeException error) {
				observation.result.completeExceptionally(error);
			}
		}
		this.observations.clear();
	}


	void tick(Minecraft minecraft) {
		this.tick++;
		this.execution.boundary(this, minecraft, this.tick, this.frame, false);
		if (this.worldOpening && (minecraft.level != null || minecraft.player != null)) {
			this.worldOpening = false;
		}
		if (this.referencedScreen != MinecraftAccess.screen(minecraft)) {
			this.beginReferenceSnapshot(MinecraftAccess.screen(minecraft));
		}
		this.processCalls(minecraft);
		this.updateWorldCreation(minecraft);
		this.updateInputSequences(minecraft);
		this.updateWaiters(minecraft);
		this.updateScheduledActions();
		if (this.stopAtTick >= 0 && this.tick >= this.stopAtTick) {
			MchdBridge.LOGGER.info("Stopping MC Headless Debug runtime at tick {}", this.tick);
			this.stopAtTick = -1;
			MchdBridge.stop();
			minecraft.stop();
		}
	}

	void pump(Minecraft minecraft) {
		if (!this.execution.allowTick()) {
			if (!this.calls.isEmpty()) this.processCalls(minecraft);
			if (!this.inputSequences.isEmpty()) this.updateInputSequences(minecraft);
			if (!this.waiters.isEmpty()) this.updateWaiters(minecraft);
		}
		if (!this.execution.allowFrame()) {
			this.completeObservations(minecraft);
			// Cancelling renderFrame also skips the normal GPU readback callbacks.
			RenderSystem.executePendingTasks();
		}
		this.execution.changed(this, minecraft, MinecraftAccess.screen(minecraft));
	}

	private void processCalls(Minecraft minecraft) {
		PendingCall call;
		while ((call = this.calls.poll()) != null) {
			if (call.result.isCancelled()) continue;
			try {
				if (call.method.startsWith("gui.")) {
					VirtualClock.enter();
					try { this.handle(minecraft, call); }
					finally { VirtualClock.leave(); }
				} else this.handle(minecraft, call);
			} catch (RuntimeException exception) {
				call.result.completeExceptionally(exception);
			}
		}
	}

	private void handle(Minecraft minecraft, PendingCall call) {
		if (burst != null && burst.done()) burst = null;
		if (VirtualClock.INSTANCE.route(call.method, call.params, call.result, burst)) return;
		switch (call.method) {
			case "runtime.status" -> call.result.complete(
					this.runtimeStatus(minecraft, call.adapterId)
			);
			case "runtime.metrics" -> call.result.complete(this.runtimeMetrics(minecraft));
			case "audio.inspect" -> AudioProbe.inspect(minecraft, SoundInstance::getIdentifier, call.result);
			case "audio.record", "audio.start", "audio.stop", "audio.status" ->
					AudioRecorder.handle(minecraft.gameDirectory.toPath(), call.method, call.params, call.result);
			case "runtime.lifecycle" -> call.result.complete(this.lifecycle(minecraft));
			case "execution.pause", "execution.resume", "execution.step", "execution.status",
					"execution.break", "execution.clear", "execution.wait", "execution.changes", "execution.trace" ->
				this.execution.handle(this, minecraft, call.method, call.params, call.result);
			case "runtime.stop" -> {
				call.result.complete(ok());
				this.execution.shutdown();
				this.stopAtTick = this.tick + 5;
				MchdBridge.LOGGER.info("Scheduled MC Headless Debug runtime stop for tick {}", this.stopAtTick);

			}
			case "world.inspect" -> this.inspectWorld(minecraft, call);
			case "block.inspect" -> this.inspectBlock(minecraft, call);
			case "world.create" -> this.createWorld(minecraft, call);
			case "world.open" -> this.openWorld(minecraft, call);
			case "world.leave" -> this.leaveWorld(minecraft, call);
			case "world.checkpoint" -> checkpoint.handle(minecraft, call.params, call.result);
			case "resources.reload" -> this.reloadResources(minecraft, call);
			case "world.configure" -> this.configureWorld(minecraft, call);
			case "world.publish" -> this.publishWorld(minecraft, call);
			case "command.execute" -> this.executeCommand(
					minecraft,
					requiredString(call.params, "command"),
					call.result
			);
			case "player.get" -> call.result.complete(this.playerState(minecraft));
			case "player.list" -> call.result.complete(this.listPlayers(minecraft));
			case "player.useBlock" -> call.result.complete(this.useBlock(minecraft, call.params));
			case "player.inventory" -> call.result.complete(
					this.inspectInventory(minecraft, call.params)
			);
			case "player.configure" -> this.configurePlayer(minecraft, call);
			case "player.input" -> this.controlPlayer(minecraft, call);
			case "entity.query" -> this.queryEntities(minecraft, call);
			case "entity.spawn" -> this.spawnEntity(minecraft, call);
			case "entity.configure" -> this.configureEntity(minecraft, call);
			case "entity.remove" -> this.removeEntity(minecraft, call);
			case "gui.inspect" -> call.result.complete(this.inspectGui(minecraft, false, false, false, -1));
			case "gui.trace" -> GuiTrace.request(call.params, call.result);
			case "gui.observe" -> this.observeGui(call);
			case "gui.open" -> call.result.complete(this.openGui(minecraft, call.params));
			case "gui.click" -> call.result.complete(this.clickGui(minecraft, call.params));
			case "gui.slot" -> call.result.complete(this.slotGui(minecraft, call.params));
			case "gui.hover" -> call.result.complete(this.hoverGui(minecraft, call.params));
			case "gui.scale" -> call.result.complete(this.scaleGui(minecraft, call.params));
			case "window.resize" -> call.result.complete(FrameTarget.resize(minecraft, call.params));
			case "gui.key" -> call.result.complete(this.keyGui(minecraft, call.params));
			case "input.dispatch" -> this.dispatchInput(call);
			case "input.state" -> call.result.complete(this.inputState(minecraft));
			case "gui.type" -> call.result.complete(this.typeGui(minecraft, call.params));
			case "chat.send" -> call.result.complete(this.sendChat(minecraft, call.params));
			case "input.burst", "clock.capture" -> {
				if (!execution.allowFrame() || (burst != null && !burst.done())) {
					throw new BridgeRpcException(-32040, "Resume rendering and finish any previous capture first");
				}
				if (call.method.equals("clock.capture") && (!execution.canSample() || !inputSequences.isEmpty())) {
					throw new BridgeRpcException(-32040, "Resume ticks, clear execution breakpoints and finish input first");
				}
				burst = call.method.equals("clock.capture") ? new FrameBurst(call.params, call.result)
						: new FrameBurst(requiredInt(call.params, "frames"), optionalInt(call.params, "key", -1), call.result);
			}
			case "screenshot.capture" -> this.captureScreenshot(minecraft, call);
			case "wait.ticks" -> this.waitTicks(call);
			case "wait.frames" -> this.waitFrames(call);
			case "wait.until" -> this.waitUntil(call);
			default -> throw new BridgeRpcException(
					-32601,
					"Unsupported bridge method: " + call.method
			);
		}
	}


	private JsonObject runtimeStatus(Minecraft minecraft, String adapterId) {
		JsonObject status = this.lifecycle(minecraft);
		status.addProperty("ready", true);
		status.addProperty("adapter", adapterId);
		return status;
	}

	private JsonObject runtimeMetrics(Minecraft minecraft) {
		Runtime runtime = Runtime.getRuntime();
		JsonObject metrics = new JsonObject();
		metrics.addProperty("heapUsedBytes", runtime.totalMemory() - runtime.freeMemory());
		metrics.addProperty("heapCommittedBytes", runtime.totalMemory());
		metrics.addProperty("heapMaxBytes", runtime.maxMemory());
		metrics.addProperty("frameRate", minecraft.getFps());
		return metrics;
	}

	JsonObject lifecycle(Minecraft minecraft) {
		Screen screen = MinecraftAccess.screen(minecraft);
		var overlay = MinecraftAccess.overlay(minecraft);
		boolean gameReady = gameReady(minecraft);
		boolean menuReady = menuReady(minecraft);
		boolean worldLoaded = worldLoaded(minecraft);
		boolean worldReady = worldReady(minecraft);
		String phase;
		if (!minecraft.isGameLoadFinished()) {
			phase = "starting";
		} else if (overlay != null) {
			phase = "loading";
		} else if (minecraft.level != null || minecraft.player != null) {
			phase = worldReady ? "world_ready" : "world_loading";
		} else {
			phase = menuReady ? "menu_ready" : "menu_loading";
		}
		JsonObject status = new JsonObject();
		status.addProperty("phase", phase);
		status.add("execution", this.execution.status(minecraft));
		status.addProperty("tick", this.tick);
		status.addProperty("frame", this.frame);
		status.addProperty("gameReady", gameReady);
		status.addProperty("menuReady", menuReady);
		status.addProperty("worldLoaded", worldLoaded);
		status.addProperty("worldReady", worldReady);
		status.addProperty("inWorld", minecraft.level != null && minecraft.player != null);
		status.add("screen", screen == null ? JsonNull.INSTANCE : new JsonPrimitive(screen.getClass().getName()));
		status.add("overlay", overlay == null ? JsonNull.INSTANCE : new JsonPrimitive(overlay.getClass().getName()));
		return status;
	}


	private void openWorld(Minecraft minecraft, PendingCall call) {
		if (minecraft.level != null || minecraft.player != null) {
			throw new BridgeRpcException(-32010, "A world is already open");
		}
		if (this.worldCreation != null) {
			throw new BridgeRpcException(-32011, "World creation is already in progress");
		}
		if (this.worldOpening) {
			throw new BridgeRpcException(-32011, "World opening is already in progress");
		}
		if (!(MinecraftAccess.screen(minecraft) instanceof TitleScreen)) {
			throw new BridgeRpcException(-32013, "Worlds can only be opened from the title screen");
		}

		String name = SavedWorld.folder(minecraft, call.params.get("name"));
		this.worldOpening = true;
		try {
			minecraft.createWorldOpenFlows().openWorld(name, () -> {
				this.worldOpening = false;
				MinecraftAccess.setScreen(minecraft, new TitleScreen());
			});
		} catch (RuntimeException exception) {
			this.worldOpening = false;
			throw exception;
		}
		JsonObject result = ok();
		result.addProperty("name", name);
		call.result.complete(result);
	}

	private void createWorld(Minecraft minecraft, PendingCall call) {
		if (minecraft.level != null || minecraft.player != null) {
			throw new BridgeRpcException(-32010, "A world is already open");
		}
		if (this.worldOpening) {
			throw new BridgeRpcException(-32011, "World opening is already in progress");
		}
		if (this.worldCreation != null) {
			throw new BridgeRpcException(-32011, "World creation is already in progress");
		}

		String name = optionalString(call.params, "name", "MC Headless Debug");
		String seed = optionalString(call.params, "seed", "1");
		String gameMode = optionalString(call.params, "gameMode", "creative");
		String difficulty = optionalString(call.params, "difficulty", "normal");
		boolean allowCommands = optionalBoolean(call.params, "allowCommands", true);
		WorldCreationUiState.SelectedGameMode selectedGameMode;
		Difficulty selectedDifficulty;
		try {
			selectedGameMode = WorldCreationUiState.SelectedGameMode.valueOf(
					gameMode.toUpperCase(Locale.ROOT)
			);
			selectedDifficulty = Difficulty.valueOf(difficulty.toUpperCase(Locale.ROOT));
		} catch (IllegalArgumentException exception) {
			throw new BridgeRpcException(
					-32602,
					"Invalid gameMode or difficulty"
			);
		}
		this.worldCreation = new WorldCreation(
				call.result,
				name,
				seed,
				selectedGameMode,
				selectedDifficulty,
				allowCommands
		);
	}

	private void updateWorldCreation(Minecraft minecraft) {
		WorldCreation creation = this.worldCreation;
		if (creation == null) {
			return;
		}
		if (creation.result.isCancelled()) {
			this.worldCreation = null;
			return;
		}

		if (!creation.submitted && MinecraftAccess.screen(minecraft) != null
				&& !(MinecraftAccess.screen(minecraft) instanceof CreateWorldScreen)) {
			CreateWorldScreen.openFresh(minecraft, null);
			return;
		}

		if (!creation.submitted && MinecraftAccess.screen(minecraft) instanceof CreateWorldScreen screen) {
			WorldCreationUiState state = screen.getUiState();
			state.setName(creation.name);
			state.setSeed(creation.seed);
			state.setGameMode(creation.gameMode);
			state.setDifficulty(creation.difficulty);
			state.setAllowCommands(creation.allowCommands);
			((CreateWorldScreenInvoker) screen).mchd$createWorld();
			creation.submitted = true;
			return;
		}

		if (creation.submitted && worldReady(minecraft)) {
			if (creation.readyFrame < 0) {
				creation.readyFrame = this.frame;
				return;
			}
			if (this.frame > creation.readyFrame) {
				JsonObject result = ok();
				result.addProperty("name", creation.name);
				result.addProperty("seed", creation.seed);
				result.addProperty("frame", this.frame);
				creation.result.complete(result);
				this.worldCreation = null;
			}
		} else {
			creation.readyFrame = -1;
		}
	}

	private void configureWorld(Minecraft minecraft, PendingCall call) {
		List<String> commands = new ArrayList<>();
		if (call.params.has("time")) {
			commands.add("time set " + call.params.get("time").getAsString());
		}
		if (call.params.has("weather")) {
			commands.add("weather " + call.params.get("weather").getAsString());
		}
		if (call.params.has("difficulty")) {
			String difficulty = call.params.get("difficulty").getAsString();
			MinecraftServer server = minecraft.getSingleplayerServer();
			if (server == null || !server.getWorldData().getDifficulty().name()
					.equalsIgnoreCase(difficulty)) {
				commands.add("difficulty " + difficulty);
			}
		}
		if (call.params.has("gamerules")) {
			for (Map.Entry<String, JsonElement> entry
					: call.params.getAsJsonObject("gamerules").entrySet()) {
				commands.add("gamerule " + entry.getKey() + " " + entry.getValue().getAsString());
			}
		}
		this.executeCommands(minecraft, commands, call.result);
	}


	private void inspectWorld(Minecraft minecraft, PendingCall call) {
		MinecraftServer server = minecraft.getSingleplayerServer();
		if (server == null) {
			throw new BridgeRpcException(-32012, "No integrated server is running");
		}
		var playerId = requirePlayer(minecraft).getUUID();
		server.execute(() -> {
			try {
				ServerPlayer player = server.getPlayerList().getPlayer(playerId);
				if (player == null) {
					throw new BridgeRpcException(-32012, "No server player is available");
				}
				ServerLevel level = (ServerLevel) player.level();
				JsonObject result = new JsonObject();
				result.addProperty("dimension", level.dimension().identifier().toString());
				result.addProperty("gameTime", level.getLevelData().getGameTime());
				result.addProperty("dayTime", level.getOverworldClockTime());
				result.addProperty("difficulty", level.getDifficulty().name().toLowerCase(Locale.ROOT));
				result.addProperty("raining", level.isRaining());
				result.addProperty("thundering", level.isThundering());
				result.addProperty("seed", level.getSeed());
				call.result.complete(result);
			} catch (RuntimeException exception) {
				call.result.completeExceptionally(exception);
			}
		});
	}

	private void inspectBlock(Minecraft minecraft, PendingCall call) {
		if (!call.params.has("position") || !call.params.get("position").isJsonArray()) {
			throw new BridgeRpcException(-32602, "block.inspect expects {\"position\":[x,y,z]}");
		}
		JsonArray position = call.params.getAsJsonArray("position");
		BlockPos blockPos = new BlockPos(
				(int) number(position, 0),
				(int) number(position, 1),
				(int) number(position, 2)
		);
		MinecraftServer server = minecraft.getSingleplayerServer();
		if (server == null) {
			throw new BridgeRpcException(-32012, "No integrated server is running");
		}
		var playerId = requirePlayer(minecraft).getUUID();
		server.execute(() -> {
			try {
				ServerPlayer player = server.getPlayerList().getPlayer(playerId);
				if (player == null) {
					throw new BridgeRpcException(-32012, "No server player is available");
				}
				ServerLevel level = (ServerLevel) player.level();
				var state = level.getBlockState(blockPos);
				JsonObject result = new JsonObject();
				result.addProperty("x", blockPos.getX());
				result.addProperty("y", blockPos.getY());
				result.addProperty("z", blockPos.getZ());
				result.addProperty("block", BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString());
				result.addProperty("air", state.isAir());
				result.addProperty(
						"fluid",
						BuiltInRegistries.FLUID.getKey(state.getFluidState().getType()).toString()
				);
				JsonObject properties = new JsonObject();
				state.getValues().forEach(value -> properties.addProperty(
						value.property().getName(),
						value.valueName()
				));
				result.add("properties", properties);
				call.result.complete(result);
			} catch (RuntimeException exception) {
				call.result.completeExceptionally(exception);
			}
		});
	}

	private void configurePlayer(Minecraft minecraft, PendingCall call) {
		List<String> commands = new ArrayList<>();
		if (call.params.has("position")) {
			JsonArray position = call.params.getAsJsonArray("position");
			commands.add("tp @s "
					+ number(position, 0) + " "
					+ number(position, 1) + " "
					+ number(position, 2));
		}
		if (call.params.has("gameMode")) {
			String gameMode = call.params.get("gameMode").getAsString();
			MinecraftServer server = minecraft.getSingleplayerServer();
			ServerPlayer serverPlayer = server == null || minecraft.player == null
					? null
					: server.getPlayerList().getPlayer(minecraft.player.getUUID());
			if (serverPlayer == null || !serverPlayer.gameMode.getGameModeForPlayer()
					.getName().equalsIgnoreCase(gameMode)) {
				commands.add("gamemode " + gameMode);
			}
		}
		if (call.params.has("selectedSlot")) {
			requirePlayer(minecraft).getInventory().setSelectedSlot(
					call.params.get("selectedSlot").getAsInt()
			);
		}
		this.executeCommands(minecraft, commands, call.result);
	}

	private void publishWorld(Minecraft minecraft, PendingCall call) {
		// Publishing refreshes the local player's chat; run on the client thread like the LAN screen.
		var server = minecraft.getSingleplayerServer();
		if (server == null || server.isPublished()) throw new BridgeRpcException(-32012, "Expected an unpublished integrated server");
		int port = optionalInt(call.params, "port", 25565);
		if (port < 1 || port > 65535) throw new BridgeRpcException(-32602, "Invalid LAN port");
		var mode = net.minecraft.world.level.GameType.valueOf(optionalString(call.params, "gameMode", server.getDefaultGameType().getName()).toUpperCase(java.util.Locale.ROOT));
		boolean allowCommands = optionalBoolean(call.params, "allowCommands", true);
		server.setUsesAuthentication(optionalBoolean(call.params, "onlineMode", false));
		if (!LanPublisher.publish(server, mode, allowCommands, port)) throw new BridgeRpcException(-32012, "Could not publish LAN server");
		JsonObject response = ok();
		response.addProperty("executed", 1);
		response.addProperty("result", port);
		call.result.complete(response);
	}

	private void leaveWorld(Minecraft minecraft, PendingCall call) {
		if (this.worldLeaving) {
			throw new BridgeRpcException(-32011, "World disconnect is already in progress");
		}
		if (this.resourcesReloading || MinecraftAccess.overlay(minecraft) != null) {
			throw new BridgeRpcException(-32040, "Wait for resource loading to finish before leaving the world");
		}
		if (this.worldCreation != null || this.worldOpening) {
			throw new BridgeRpcException(-32011, "Wait for world loading to finish before leaving it");
		}
		if (minecraft.getSingleplayerServer() == null || minecraft.level == null) {
			throw new BridgeRpcException(-32012, "No integrated world is open");
		}
		if (this.burst != null && !this.burst.done()) {
			throw new BridgeRpcException(-32040, "Finish the active frame capture before leaving the world");
		}

		this.worldLeaving = true;
		try {
			this.clearInputForWorldLeave(minecraft);
			// Vanilla waits for the integrated server to save and fully shut down before returning.
			minecraft.disconnect(new TitleScreen(), false);
		} finally {
			this.worldLeaving = false;
		}
		if (!this.menuReady(minecraft)) {
			throw new BridgeRpcException(-32012, "World disconnected without reaching a safe title menu");
		}
		call.result.complete(ok());
	}

	private void clearInputForWorldLeave(Minecraft minecraft) {
		for (InputSequence sequence : this.inputSequences) {
			sequence.result.completeExceptionally(new BridgeRpcException(
					-32040,
					"Input sequence cancelled because the world is leaving"
			));
		}
		this.inputSequences.clear();
		this.scheduledActions.clear();
		KeyMapping.releaseAll();
		for (int button = 0; button < 3; button++) {
			if (BridgeApi.pressed(minecraft.mouseHandler, button)) releaseMouseButton(minecraft, button);
		}
		minecraft.mouseHandler.releaseMouse();
	}

	private static void releaseMouseButton(Minecraft minecraft, int button) {
		JsonObject event = new JsonObject();
		event.addProperty("type", "mouseButton");
		event.addProperty("button", button);
		event.addProperty("action", "release");
		dispatchInputEvent(minecraft, event);
	}

	private void reloadResources(Minecraft minecraft, PendingCall call) {
		if (this.resourcesReloading) {
			throw new BridgeRpcException(-32040, "A resource reload is already in progress");
		}
		if (this.worldLeaving) {
			throw new BridgeRpcException(-32040, "Wait for world disconnect to finish before reloading resources");
		}
		if (!this.execution.allowFrame() || (this.burst != null && !this.burst.done())) {
			throw new BridgeRpcException(-32040, "Resume rendering and finish frame capture before reloading resources");
		}
		if (MinecraftAccess.overlay(minecraft) != null) {
			throw new BridgeRpcException(-32040, "Wait for the current loading overlay before reloading resources");
		}
		this.resourcesReloading = true;
		try {
			IterationResources.reload(minecraft).whenComplete((unused, error) -> {
				this.resourcesReloading = false;
				if (call.result.isCancelled()) return;
				if (error == null) call.result.complete(ok());
				else call.result.completeExceptionally(
						error instanceof java.util.concurrent.CompletionException && error.getCause() != null
								? error.getCause()
								: error
				);
			});
		} catch (IOException error) {
			this.resourcesReloading = false;
			throw new BridgeRpcException(-32050, "Could not prepare iteration resource pack: " + error.getMessage());
		} catch (RuntimeException error) {
			this.resourcesReloading = false;
			throw error;
		}
	}

	private void controlPlayer(Minecraft minecraft, PendingCall call) {
		String input = requiredString(call.params, "input");
		boolean down = optionalBoolean(call.params, "down", true);
		KeyMapping mapping = switch (input) {
			case "forward" -> minecraft.options.keyUp;
			case "back" -> minecraft.options.keyDown;
			case "left" -> minecraft.options.keyLeft;
			case "right" -> minecraft.options.keyRight;
			case "jump" -> minecraft.options.keyJump;
			case "sneak" -> minecraft.options.keyShift;
			case "sprint" -> minecraft.options.keySprint;
			case "attack" -> minecraft.options.keyAttack;
			case "use" -> minecraft.options.keyUse;
			default -> throw new BridgeRpcException(-32602, "Unknown player input: " + input);
		};
		mapping.setDown(down);
		int durationTicks = optionalInt(call.params, "durationTicks", 0);
		if (down && durationTicks > 0) {
			this.scheduledActions.add(new ScheduledAction(
					this.tick + durationTicks,
					() -> mapping.setDown(false)
			));
		}
		call.result.complete(ok());
	}

	private void dispatchInput(PendingCall call) {
		if (!call.params.has("events") || !call.params.get("events").isJsonArray()) {
			throw new BridgeRpcException(-32602, "events must be an array");
		}
		JsonArray values = call.params.getAsJsonArray("events");
		if (values.isEmpty() || values.size() > 1024) {
			throw new BridgeRpcException(-32602, "events must contain from 1 to 1024 items");
		}
		List<JsonObject> events = new ArrayList<>(values.size());
		for (JsonElement value : values) {
			if (!value.isJsonObject()) {
				throw new BridgeRpcException(-32602, "Every input event must be an object");
			}
			JsonObject event = value.getAsJsonObject();
			validateInputEvent(event);
			events.add(event.deepCopy());
		}
		InputSequence sequence = new InputSequence(events, call.result);
		sequence.nextTick = this.tick + inputDelay(events.getFirst());
		this.inputSequences.add(sequence);
	}

	private JsonObject inputState(Minecraft minecraft) {
		var window = minecraft.getWindow();
		JsonObject result = new JsonObject();
		result.addProperty("x", BridgeApi.x(minecraft.mouseHandler));
		result.addProperty("y", BridgeApi.y(minecraft.mouseHandler));
		result.addProperty("guiX", minecraft.mouseHandler.getScaledXPos(window));
		result.addProperty("guiY", minecraft.mouseHandler.getScaledYPos(window));
		result.addProperty("leftPressed", BridgeApi.pressed(minecraft.mouseHandler, 0));
		result.addProperty("middlePressed", BridgeApi.pressed(minecraft.mouseHandler, 2));
		result.addProperty("rightPressed", BridgeApi.pressed(minecraft.mouseHandler, 1));
		result.addProperty("grabbed", minecraft.mouseHandler.isMouseGrabbed());
		result.addProperty("sneak", minecraft.options.keyShift.isDown());
		result.addProperty("windowWidth", window.getScreenWidth());
		result.addProperty("windowHeight", window.getScreenHeight());
		result.addProperty("guiWidth", window.getGuiScaledWidth());
		result.addProperty("guiHeight", window.getGuiScaledHeight());
		return result;
	}

	private void updateInputSequences(Minecraft minecraft) {
		this.inputSequences.removeIf(sequence -> {
			if (sequence.result.isCancelled()) {
				return true;
			}
			try {
				while (sequence.index < sequence.events.size()
						&& this.tick >= sequence.nextTick) {
					dispatchInputEvent(minecraft, sequence.events.get(sequence.index));
					sequence.index++;
					if (sequence.index < sequence.events.size()) {
						sequence.nextTick = this.tick
								+ inputDelay(sequence.events.get(sequence.index));
					}
				}
				if (sequence.index < sequence.events.size()) {
					return false;
				}
				JsonObject result = ok();
				result.addProperty("events", sequence.events.size());
				result.addProperty("tick", this.tick);
				sequence.result.complete(result);
				return true;
			} catch (RuntimeException exception) {
				sequence.result.completeExceptionally(exception);
				return true;
			}
		});
	}

	private static void validateInputEvent(JsonObject event) {
		String type = requiredString(event, "type");
		int delayTicks = inputDelay(event);
		if (delayTicks < 0 || delayTicks > 1200) {
			throw new BridgeRpcException(-32602, "delayTicks must be from 0 to 1200");
		}
		switch (type) {
			case "key" -> {
				requiredInt(event, "key");
				inputAction(event, true);
			}
			case "text" -> requiredString(event, "text");
			case "mouseMove" -> {
				requiredDouble(event, "x");
				requiredDouble(event, "y");
				String space = optionalString(event, "space", "gui");
				if (!space.equals("gui") && !space.equals("window")) {
					throw new BridgeRpcException(-32602, "space must be gui or window");
				}
			}
			case "mouseButton" -> {
				requiredInt(event, "button");
				inputAction(event, false);
			}
			case "mouseScroll" -> requiredDouble(event, "yOffset");
			default -> throw new BridgeRpcException(-32602, "Unknown input event: " + type);
		}
	}

	static void dispatchInputEvent(Minecraft minecraft, JsonObject event) {
		VirtualClock.enter();
		try { sendInputEvent(minecraft, event); }
		finally { VirtualClock.leave(); }
	}

	private static void sendInputEvent(Minecraft minecraft, JsonObject event) {
		String type = requiredString(event, "type");
		long windowHandle = minecraft.getWindow().handle();
		switch (type) {
			case "key" -> ((KeyboardHandlerInvoker) minecraft.keyboardHandler).mchd$keyPress(
					windowHandle,
					inputAction(event, true),
					NativeInput.key(
							requiredInt(event, "key"),
							optionalInt(event, "scancode", 0),
							optionalInt(event, "modifiers", 0), inputAction(event, true) == 2
					)
			);
			case "text" -> {
				String text = requiredString(event, "text");
				for (int index = 0; index < text.length();) {
					int codepoint = text.codePointAt(index);
					((KeyboardHandlerInvoker) minecraft.keyboardHandler).mchd$charTyped(
							windowHandle,
							new CharacterEvent(codepoint)
					);
					index += Character.charCount(codepoint);
				}
			}
			case "mouseMove" -> {
				double x = requiredDouble(event, "x");
				double y = requiredDouble(event, "y");
				if (optionalString(event, "space", "gui").equals("gui")) {
					var window = minecraft.getWindow();
					x *= (double) window.getScreenWidth() / window.getGuiScaledWidth();
					y *= (double) window.getScreenHeight() / window.getGuiScaledHeight();
				}
				MouseMovement.move(minecraft.mouseHandler, windowHandle, x, y);
			}
			case "mouseButton" -> ((MouseHandlerInvoker) minecraft.mouseHandler).mchd$onButton(
					windowHandle,
					NativeInput.button(
							requiredInt(event, "button"),
							optionalInt(event, "modifiers", 0)
					),
					inputAction(event, false)
			);
			case "mouseScroll" -> ((MouseHandlerInvoker) minecraft.mouseHandler).mchd$onScroll(
					windowHandle,
					optionalDouble(event, "xOffset", 0),
					requiredDouble(event, "yOffset")
			);
			default -> throw new BridgeRpcException(-32602, "Unknown input event: " + type);
		}
	}

	private static int inputAction(JsonObject event, boolean repeatAllowed) {
		return switch (requiredString(event, "action")) {
			case "release" -> 0;
			case "press" -> 1;
			case "repeat" -> {
				if (!repeatAllowed) {
					throw new BridgeRpcException(-32602, "repeat is only valid for key events");
				}
				yield InputConstants.REPEAT;
			}
			default -> throw new BridgeRpcException(-32602, "Unknown input action");
		};
	}

	private static int inputDelay(JsonObject event) {
		return optionalInt(event, "delayTicks", 0);
	}


	static int selectedSlot(Minecraft minecraft) {
		return minecraft.player.getInventory().getSelectedSlot();
	}

	private JsonObject playerState(Minecraft minecraft) {
		var player = requirePlayer(minecraft);
		JsonObject result = new JsonObject();
		result.addProperty("uuid", player.getUUID().toString());
		result.addProperty("x", player.getX());
		result.addProperty("y", player.getY());
		result.addProperty("z", player.getZ());
		result.addProperty("yaw", player.getYRot());
		result.addProperty("pitch", player.getXRot());
		result.addProperty("health", player.getHealth());
		result.addProperty("selectedSlot", selectedSlot(minecraft));
		return result;
	}

	private JsonObject inspectInventory(Minecraft minecraft, JsonObject params) {
		var inventory = requirePlayer(minecraft).getInventory();
		boolean includeEmpty = optionalBoolean(params, "includeEmpty", false);
		JsonArray slots = new JsonArray();
		for (int slot = 0; slot < inventory.getContainerSize(); slot++) {
			var stack = inventory.getItem(slot);
			if (stack.isEmpty() && !includeEmpty) {
				continue;
			}
			JsonObject value = new JsonObject();
			value.addProperty("slot", slot);
			value.addProperty("item", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
			value.addProperty("count", stack.getCount());
			value.addProperty("empty", stack.isEmpty());
			slots.add(value);
		}
		JsonObject result = new JsonObject();
		result.addProperty("selectedSlot", inventory.getSelectedSlot());
		result.add("slots", slots);
		return result;
	}

	private JsonArray listPlayers(Minecraft minecraft) {
		var connection = minecraft.getConnection();
		if (connection == null) {
			throw new BridgeRpcException(-32012, "No server connection is available");
		}
		JsonArray result = new JsonArray();
		for (var player : connection.getOnlinePlayers()) {
			var profile = player.getProfile();
			JsonObject value = new JsonObject();
			value.addProperty("uuid", profile.id().toString());
			value.addProperty("name", profile.name());
			value.addProperty("latency", player.getLatency());
			value.addProperty(
					"gameMode",
					player.getGameMode().getName().toLowerCase(Locale.ROOT)
			);
			result.add(value);
		}
		return result;
	}

	private JsonObject useBlock(Minecraft minecraft, JsonObject params) {
		var player = requirePlayer(minecraft);
		if (minecraft.gameMode == null) {
			throw new BridgeRpcException(-32012, "No game mode is available");
		}
		BlockPos position = new BlockPos(
				requiredInt(params, "x"),
				requiredInt(params, "y"),
				requiredInt(params, "z")
		);
		String faceName = optionalString(params, "face", "up");
		Direction face = Direction.byName(faceName);
		if (face == null) {
			throw new BridgeRpcException(-32602, "Unknown block face: " + faceName);
		}
		Vec3 location = Vec3.atCenterOf(position).relative(face, 0.5);
		InteractionResult interaction = minecraft.gameMode.useItemOn(
				player,
				InteractionHand.MAIN_HAND,
				new BlockHitResult(location, face, position, false)
		);
		JsonObject result = ok();
		result.addProperty("result", interactionResultName(interaction));
		return result;
	}


	private void queryEntities(Minecraft minecraft, PendingCall call) {
		if (optionalBoolean(call.params, "client", false)) {
			call.result.complete(ClientEntities.inspect(minecraft, call.params));
			return;
		}
		MinecraftServer server = minecraft.getSingleplayerServer();
		if (server == null) {
			throw new BridgeRpcException(-32012, "No integrated server is running");
		}
		String typeFilter = call.params.has("type")
				? call.params.get("type").getAsString()
				: null;
		server.execute(() -> {
			try {
				JsonArray result = new JsonArray();
				for (var level : server.getAllLevels()) {
					for (Entity entity : level.getEntities(
							EntityTypeTest.forClass(Entity.class),
							entity -> true
					)) {
						String type = BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString();
						if (typeFilter != null && !typeFilter.equals(type)) {
							continue;
						}
						JsonObject value = new JsonObject();
						value.addProperty("uuid", entity.getUUID().toString());
						value.addProperty("type", type);
						value.addProperty("x", entity.getX());
						value.addProperty("y", entity.getY());
						value.addProperty("z", entity.getZ());
						result.add(value);
					}
				}
				call.result.complete(result);
			} catch (RuntimeException exception) {
				call.result.completeExceptionally(exception);
			}
		});
	}

	private void spawnEntity(Minecraft minecraft, PendingCall call) {
		String type = requiredString(call.params, "type");
		if (!SAFE_ENTITY_TYPE.matcher(type).matches()) {
			throw new BridgeRpcException(-32602, "Invalid entity type: " + type);
		}
		Identifier identifier = Identifier.tryParse(type);
		if (identifier == null) {
			throw new BridgeRpcException(-32602, "Invalid entity type: " + type);
		}
		EntityType<?> entityType = BuiltInRegistries.ENTITY_TYPE.getOptional(identifier)
				.orElseThrow(() -> new BridgeRpcException(
						-32602,
						"Unknown entity type: " + type
				));
		JsonArray position = call.params.getAsJsonArray("position");
		double x = number(position, 0);
		double y = number(position, 1);
		double z = number(position, 2);
		String nbt = call.params.has("nbt") ? call.params.get("nbt").getAsString() : null;
		MinecraftServer server = minecraft.getSingleplayerServer();
		if (server == null) {
			throw new BridgeRpcException(-32012, "No integrated server is running");
		}
		var playerId = requirePlayer(minecraft).getUUID();
		server.execute(() -> {
			try {
				ServerPlayer player = server.getPlayerList().getPlayer(playerId);
				if (player == null) {
					throw new BridgeRpcException(-32012, "No server player is available");
				}
				CompoundTag tag = nbt == null ? new CompoundTag() : TagParser.parseCompoundFully(nbt);
				ServerLevel level = (ServerLevel) player.level();
				Entity entity = EntityType.loadEntityRecursive(
						entityType,
						tag,
						level,
						EntitySpawnReason.COMMAND,
						loaded -> {
							loaded.snapTo(x, y, z, loaded.getYRot(), loaded.getXRot());
							return loaded;
						}
				);
				if (entity == null || !level.tryAddFreshEntityWithPassengers(entity)) {
					throw new BridgeRpcException(-32020, "Unable to spawn entity: " + type);
				}
				JsonObject response = ok();
				response.addProperty("executed", 1);
				response.addProperty("result", 1);
				call.result.complete(response);
			} catch (CommandSyntaxException | RuntimeException exception) {
				call.result.completeExceptionally(exception);
			}
		});
	}

	private void configureEntity(Minecraft minecraft, PendingCall call) {
		String selector = requiredString(call.params, "selector");
		String nbt = requiredString(call.params, "nbt");
		this.executeCommand(
				minecraft,
				"data merge entity " + selector + " " + nbt,
				call.result
		);
	}

	private void removeEntity(Minecraft minecraft, PendingCall call) {
		this.executeCommand(
				minecraft,
				"kill " + requiredString(call.params, "selector"),
				call.result
		);
	}

	private JsonObject inspectGui(
			Minecraft minecraft,
			boolean components,
			boolean componentData,
			boolean inventory,
			int traceSlot
	) {
		JsonObject result = new JsonObject();
		Screen screen = MinecraftAccess.screen(minecraft);
		var overlay = MinecraftAccess.overlay(minecraft);
		var window = minecraft.getWindow();
		result.add("screen", screen == null
				? JsonNull.INSTANCE
				: new JsonPrimitive(screen.getClass().getName()));
		result.add("overlay", overlay == null
				? JsonNull.INSTANCE
				: new JsonPrimitive(overlay.getClass().getName()));
		result.addProperty("width", screen == null ? window.getGuiScaledWidth() : screen.width);
		result.addProperty("height", screen == null ? window.getGuiScaledHeight() : screen.height);
		result.addProperty("guiScale", window.getGuiScale());
		double mouseX = minecraft.mouseHandler.getScaledXPos(window);
		double mouseY = minecraft.mouseHandler.getScaledYPos(window);
		result.addProperty("mouseX", mouseX);
		result.addProperty("mouseY", mouseY);

		this.beginReferenceSnapshot(screen);
		JsonArray widgets = new JsonArray();
		if (screen != null) {
			int index = 0;
			for (GuiEventListener child : screen.children()) {
				JsonObject widget = new JsonObject();
				widget.addProperty("index", index);
				widget.addProperty("type", child.getClass().getName());
				widget.addProperty("focused", child == screen.getFocused());
				if (child instanceof AbstractWidget abstractWidget) {
					int x = abstractWidget.getX();
					int y = abstractWidget.getY();
					int width = abstractWidget.getWidth();
					int height = abstractWidget.getHeight();
					widget.addProperty("message", abstractWidget.getMessage().getString());
					widget.addProperty("x", x);
					widget.addProperty("y", y);
					widget.addProperty("width", width);
					widget.addProperty("height", height);
					widget.addProperty("active", abstractWidget.active);
					widget.addProperty("visible", BridgeApi.visible(abstractWidget));
					widget.addProperty("hovered", abstractWidget.isHovered());
					widget.addProperty("ref", this.reference(
							screen,
							ElementKind.WIDGET,
							index,
							x,
							y,
							width,
							height,
							abstractWidget
					));
				}
				widgets.add(widget);
				index++;
			}
		}
		result.add("widgets", widgets);

		JsonArray slots = new JsonArray();
		JsonArray tooltip = new JsonArray();
		if (screen instanceof AbstractContainerScreen<?> containerScreen) {
			AbstractContainerScreenAccessor accessor =
					(AbstractContainerScreenAccessor) containerScreen;
			int left = accessor.mchd$getLeftPos();
			int top = accessor.mchd$getTopPos();
			var hoveredSlot = BridgeApi.hoveredSlot(accessor);
			var menuSlots = containerScreen.getMenu().slots;
			for (int index = 0; index < menuSlots.size(); index++) {
				var slot = menuSlots.get(index);
				int x = left + slot.x;
				int y = top + slot.y;
				var stack = slot.getItem();
				JsonObject value = new JsonObject();
				value.addProperty("index", index);
				value.addProperty("x", x);
				value.addProperty("y", y);
				value.addProperty("width", 16);
				value.addProperty("height", 16);
				value.addProperty(
						"item",
						BuiltInRegistries.ITEM.getKey(stack.getItem()).toString()
				);
				value.addProperty("count", stack.getCount());
				value.addProperty("empty", stack.isEmpty());
				value.addProperty("active", slot.isActive());
				boolean personal = minecraft.player != null && slot.container == minecraft.player.getInventory();
				value.addProperty("playerInventory", personal);
				if ((components || componentData) && (!personal || inventory)) {
					value.add("components", SlotComponents.fingerprints(minecraft, stack));
				}
				if (componentData && (!personal || inventory)) {
					value.addProperty("componentData", SlotComponents.componentData(minecraft, stack));
				}
				if (index == traceSlot && !personal) SlotComponents.capture(result, stack);
				value.addProperty("hovered", slot == hoveredSlot);
				value.addProperty("ref", this.reference(
						screen,
						ElementKind.SLOT,
						index,
						x,
						y,
						16,
						16,
						slot
				));
				slots.add(value);
			}
			if (hoveredSlot != null && hoveredSlot.hasItem()) {
				for (var line : Screen.getTooltipFromItem(minecraft, hoveredSlot.getItem())) {
					tooltip.add(line.getString());
				}
			}
		}
		result.add("slots", slots);
		result.add("tooltip", tooltip);
		if (inventory) {
			ItemStack stack = minecraft.player == null
					? ItemStack.EMPTY
					: minecraft.player.containerMenu.getCarried();
			JsonObject cursor = new JsonObject();
			cursor.addProperty("index", -1);
			cursor.addProperty("item", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
			cursor.addProperty("count", stack.getCount());
			if (components || componentData) cursor.add("components", SlotComponents.fingerprints(minecraft, stack));
			if (componentData) cursor.addProperty("componentData", SlotComponents.componentData(minecraft, stack));
			result.add("cursor", cursor);
		}

		JsonArray chat = new JsonArray();
		for (GuiMessage message : ((ChatComponentAccessor) MinecraftAccess.chat(minecraft))
				.mchd$getAllMessages()) {
			if (chat.size() == 20) break;
			JsonObject value = new JsonObject();
			value.addProperty("text", message.content().getString());
			value.addProperty("addedTime", message.addedTime());
			chat.add(value);
		}
		result.add("chat", chat);
		return result;
	}

	private JsonObject openGui(Minecraft minecraft, JsonObject params) {
		String screen = requiredString(params, "screen");
		switch (screen) {
			case "none" -> MinecraftAccess.setScreen(minecraft, null);
			case "pause" -> MinecraftAccess.setScreen(minecraft, new PauseScreen(true));
			case "inventory" -> MinecraftAccess.setScreen(minecraft, new InventoryScreen(requirePlayer(minecraft)));
			default -> throw new BridgeRpcException(-32602, "Unknown screen: " + screen);
		}
		return ok();
	}

	private JsonObject clickGui(Minecraft minecraft, JsonObject params) {
		Screen screen = requireScreen(minecraft);
		double x;
		double y;
		if (params.has("ref")) {
			ElementReference reference = this.resolveReference(minecraft, requiredString(params, "ref"));
			x = reference.x + reference.width / 2.0;
			y = reference.y + reference.height / 2.0;
		} else {
			x = requiredDouble(params, "x");
			y = requiredDouble(params, "y");
		}
		int button = optionalInt(params, "button", 0);
		int modifiers = optionalInt(params, "modifiers", 0);
		MouseButtonEvent event = new MouseButtonEvent(
				x,
				y,
				NativeInput.button(button, modifiers)
		);
		JsonObject result = ok();
		result.addProperty("handled", screen.mouseClicked(event, false));
		screen.mouseReleased(event);
		return result;
	}

	private JsonObject slotGui(Minecraft minecraft, JsonObject params) {
		Screen screen = requireScreen(minecraft);
		if (!(screen instanceof AbstractContainerScreen<?> containerScreen)) {
			throw new BridgeRpcException(-32013, "No container screen is open");
		}
		var player = requirePlayer(minecraft);
		if (minecraft.gameMode == null) {
			throw new BridgeRpcException(-32012, "No game mode is available");
		}

		String operation = requiredString(params, "operation");
		boolean drag = operation.equals("drag") || operation.equals("drag-right");
		if (!drag && !operation.equals("left") && !operation.equals("right")
				&& !operation.equals("shift") && !operation.equals("swap")
				&& !operation.equals("collect") && !operation.equals("drop")
				&& !operation.equals("drop-stack")) {
			throw new BridgeRpcException(-32602, "Unknown slot operation: " + operation);
		}
		if (!params.has("slots") || !params.get("slots").isJsonArray()) {
			throw new BridgeRpcException(-32602, "slots must be an array");
		}
		JsonArray slots = params.getAsJsonArray("slots");
		if (drag ? slots.size() == 0 : slots.size() != 1) {
			throw new BridgeRpcException(-32602, drag
					? "Drag operations require at least one slot"
					: "Slot operation requires exactly one slot");
		}

		int hotbar = -1;
		if (operation.equals("swap")) {
			hotbar = requiredInt(params, "hotbar");
			if (hotbar < 0 || hotbar > 8) {
				throw new BridgeRpcException(-32602, "hotbar must be between 0 and 8");
			}
		} else if (params.has("hotbar")) {
			throw new BridgeRpcException(-32602, "hotbar is only valid for swap");
		}

		var menu = containerScreen.getMenu();
		boolean[] seen = new boolean[menu.slots.size()];
		for (JsonElement element : slots) {
			if (!element.isJsonPrimitive() || !element.getAsJsonPrimitive().isNumber()) {
				throw new BridgeRpcException(-32602, "slots must contain integer indexes");
			}
			double number = element.getAsDouble();
			int slot = element.getAsInt();
			if (number != slot || slot < 0 || slot >= menu.slots.size()) {
				throw new BridgeRpcException(-32602, "Invalid slot index: " + element);
			}
			if (seen[slot]) {
				throw new BridgeRpcException(-32602, "Duplicate slot index: " + slot);
			}
			seen[slot] = true;
		}

		int menuId = menu.containerId;
		switch (operation) {
			case "left" -> BridgeApi.menuClick(minecraft.gameMode, menuId, slots.get(0).getAsInt(), 0,
					ContainerInput.PICKUP, player);
			case "right" -> BridgeApi.menuClick(minecraft.gameMode, menuId, slots.get(0).getAsInt(), 1,
					ContainerInput.PICKUP, player);
			case "shift" -> BridgeApi.menuClick(minecraft.gameMode, menuId, slots.get(0).getAsInt(), 0,
					ContainerInput.QUICK_MOVE, player);
			case "swap" -> BridgeApi.menuClick(minecraft.gameMode, menuId, slots.get(0).getAsInt(), hotbar,
					ContainerInput.SWAP, player);
			case "collect" -> BridgeApi.menuClick(minecraft.gameMode, menuId, slots.get(0).getAsInt(), 0,
					ContainerInput.PICKUP_ALL, player);
			case "drop" -> BridgeApi.menuClick(minecraft.gameMode, menuId, slots.get(0).getAsInt(), 0,
					ContainerInput.THROW, player);
			case "drop-stack" -> BridgeApi.menuClick(minecraft.gameMode, menuId, slots.get(0).getAsInt(), 1,
					ContainerInput.THROW, player);
			case "drag", "drag-right" -> {
				int type = operation.equals("drag-right") ? 1 : 0;
				BridgeApi.menuClick(minecraft.gameMode, menuId, -999,
						AbstractContainerMenu.getQuickcraftMask(0, type), ContainerInput.QUICK_CRAFT, player);
				for (JsonElement element : slots) {
					BridgeApi.menuClick(minecraft.gameMode, menuId, element.getAsInt(),
							AbstractContainerMenu.getQuickcraftMask(1, type), ContainerInput.QUICK_CRAFT, player);
				}
				BridgeApi.menuClick(minecraft.gameMode, menuId, -999,
						AbstractContainerMenu.getQuickcraftMask(2, type), ContainerInput.QUICK_CRAFT, player);
			}
			default -> throw new AssertionError(operation);
		}
		JsonObject result = new JsonObject();
		result.addProperty("handled", true);
		return result;
	}

	private JsonObject hoverGui(Minecraft minecraft, JsonObject params) {
		double x;
		double y;
		if (params.has("ref")) {
			ElementReference reference = this.resolveReference(minecraft, requiredString(params, "ref"));
			x = reference.x + reference.width / 2.0;
			y = reference.y + reference.height / 2.0;
		} else {
			x = requiredDouble(params, "x");
			y = requiredDouble(params, "y");
		}
		moveCursor(minecraft, x, y);
		JsonObject result = ok();
		result.addProperty("x", x);
		result.addProperty("y", y);
		return result;
	}

	private JsonObject scaleGui(Minecraft minecraft, JsonObject params) {
		int scale = requiredInt(params, "scale");
		if (scale < 0) {
			throw new BridgeRpcException(-32602, "scale must not be negative");
		}
		MinecraftAccess.setGuiScale(minecraft, scale);
		this.beginReferenceSnapshot(null);
		JsonObject result = ok();
		result.addProperty("scale", (double) minecraft.getWindow().getGuiScale());
		return result;
	}

	private JsonObject sendChat(Minecraft minecraft, JsonObject params) {
		String message = requiredString(params, "message");
		var connection = minecraft.getConnection();
		if (connection == null) {
			throw new BridgeRpcException(-32012, "No server connection is available");
		}
		if (message.isBlank() || message.length() > 256 || message.startsWith("/")) {
			throw new BridgeRpcException(-32602, "Expected a chat message, not a command");
		}
		connection.sendChat(message);
		return ok();
	}

	private void observeGui(PendingCall call) {
		String screenshotName = null;
		if (call.params.has("name") && !call.params.get("name").isJsonNull()) {
			screenshotName = call.params.get("name").getAsString();
			validateScreenshotName(screenshotName);
		}
		this.observations.add(new Observation(screenshotName, optionalBoolean(call.params, "components", false),
				optionalBoolean(call.params, "componentData", false), optionalBoolean(call.params, "inventory", false),
				optionalInt(call.params, "traceSlot", -1), call.result));
	}

	private JsonObject keyGui(Minecraft minecraft, JsonObject params) {
		Screen screen = requireScreen(minecraft);
		KeyEvent event = NativeInput.key(
				requiredInt(params, "key"),
				optionalInt(params, "scancode", 0),
				optionalInt(params, "modifiers", 0), false
		);
		JsonObject result = ok();
		result.addProperty("handled", screen.keyPressed(event));
		return result;
	}

	private JsonObject typeGui(Minecraft minecraft, JsonObject params) {
		Screen screen = requireScreen(minecraft);
		String text = requiredString(params, "text");
		int handled = 0;
		for (int index = 0; index < text.length();) {
			int codepoint = text.codePointAt(index);
			if (screen.charTyped(new CharacterEvent(codepoint))) {
				handled++;
			}
			index += Character.charCount(codepoint);
		}
		JsonObject result = ok();
		result.addProperty("handledCodepoints", handled);
		return result;
	}

	void captureFrame(Minecraft minecraft, String name, CompletableFuture<JsonElement> result) {
		JsonObject params = new JsonObject();
		params.addProperty("name", name);
		captureScreenshot(minecraft, new PendingCall("", "screenshot.capture", params, result));
	}

	private void captureScreenshot(Minecraft minecraft, PendingCall call) {
		String name = requiredString(call.params, "name");
		validateScreenshotName(name);
		if (call.params.has("matte")) {
			HudMatte.request(requiredString(call.params, "matte"), () -> this.saveScreenshot(minecraft, name,
				call.result::complete, call.result::completeExceptionally), call.result);
			return;
		}
		this.saveScreenshot(
				minecraft,
				name,
				call.result::complete,
				call.result::completeExceptionally
		);
	}

	private void saveScreenshot(
			Minecraft minecraft,
			String name,
			java.util.function.Consumer<JsonObject> success,
			java.util.function.Consumer<Throwable> failure
	) {
		String filename = name.endsWith(".png") ? name : name + ".png";
		File screenshot = new File(new File(minecraft.gameDirectory, "screenshots"), filename);
		Screenshot.grab(
				minecraft.gameDirectory,
				filename,
				MinecraftAccess.mainRenderTarget(minecraft),
				1,
				message -> {
					if (screenshot.isFile()) {
						JsonObject result = ok();
						result.addProperty("path", screenshot.getAbsolutePath());
						success.accept(result);
					} else {
						failure.accept(new BridgeRpcException(
								-32020,
								"Screenshot was not saved: " + screenshot
						));
					}
				}
		);
		if (!execution.allowFrame()) MinecraftAccess.submitReadback();
	}

	private void waitTicks(PendingCall call) {
		int ticks = requiredInt(call.params, "ticks");
		if (ticks < 0) {
			throw new BridgeRpcException(-32602, "ticks must not be negative");
		}
		this.waiters.add(new TickWaiter(
				this.tick + ticks,
				this.tick + ticks,
				minecraft -> true,
				call.result
		));
	}

	private void waitUntil(PendingCall call) {
		String condition = requiredString(call.params, "condition");
		Predicate<Minecraft> predicate = switch (condition) {
			case "gameReady" -> BridgeRuntime::gameReady;
			case "menuReady" -> this::menuReady;
			case "worldLoaded" -> BridgeRuntime::worldLoaded;
			case "worldReady" -> BridgeRuntime::worldReady;
			case "screen" -> {
				String expected = requiredString(call.params, "value");
				yield minecraft -> matchesClass(MinecraftAccess.screen(minecraft), expected);
			}
			case "noScreen" -> minecraft -> MinecraftAccess.screen(minecraft) == null;
			case "overlay" -> {
				String expected = requiredString(call.params, "value");
				yield minecraft -> matchesClass(MinecraftAccess.overlay(minecraft), expected);
			}
			case "noOverlay" -> minecraft -> MinecraftAccess.overlay(minecraft) == null;
			case "phase" -> {
				String expected = requiredString(call.params, "value");
				yield minecraft -> this.lifecycle(minecraft).get("phase").getAsString()
						.equals(expected);
			}
			default -> throw new BridgeRpcException(
					-32602,
					"Unknown wait condition: " + condition
			);
		};
		this.waiters.add(new TickWaiter(
				this.tick,
				this.tick + optionalInt(call.params, "timeoutTicks", 2400),
				predicate,
				call.result
		));
	}

	private void waitFrames(PendingCall call) {
		int frames = requiredInt(call.params, "frames");
		if (frames < 0 || frames > 10_000) {
			throw new BridgeRpcException(-32602, "frames must be from 0 to 10000");
		}
		this.frameWaiters.add(new FrameWaiter(this.frame + frames, call.result));
	}


	private void updateWaiters(Minecraft minecraft) {
		this.waiters.removeIf(waiter -> {
			if (waiter.result.isCancelled()) {
				return true;
			}
			if (this.tick > waiter.deadlineTick) {
				waiter.result.completeExceptionally(new BridgeRpcException(
						-32003,
						"Wait condition timed out"
				));
				return true;
			}
			if (this.tick < waiter.minimumTick || !waiter.predicate.test(minecraft)) {
				return false;
			}
			waiter.result.complete(ok());
			return true;
		});
	}

	private void updateScheduledActions() {
		this.scheduledActions.removeIf(action -> {
			if (this.tick < action.tick) {
				return false;
			}
			action.action.run();
			return true;
		});
	}

	private void executeCommand(
			Minecraft minecraft,
			String command,
			CompletableFuture<JsonElement> result
	) {
		this.executeCommands(minecraft, List.of(command), result);
	}

	private void executeCommands(
			Minecraft minecraft,
			List<String> commands,
			CompletableFuture<JsonElement> result
	) {
		MinecraftServer server = minecraft.getSingleplayerServer();
		if (server == null) {
			throw new BridgeRpcException(-32012, "No integrated server is running");
		}
		server.execute(() -> {
			try {
				var source = server.createCommandSourceStack();
				if (minecraft.player != null) {
					ServerPlayer serverPlayer = server.getPlayerList().getPlayer(
							minecraft.player.getUUID()
					);
					if (serverPlayer != null) {
						source = serverPlayer.createCommandSourceStack();
					}
				}
				int commandResult = 0;
				for (String command : commands) {
					commandResult += BridgeApi.execute(server.getCommands(), source,
							command.startsWith("/") ? command.substring(1) : command);
				}
				JsonObject response = ok();
				response.addProperty("executed", commands.size());
				response.addProperty("result", commandResult);
				result.complete(response);
			} catch (CommandSyntaxException | RuntimeException exception) {
				result.completeExceptionally(exception);
			}
		});
	}

	private static boolean worldLoaded(Minecraft minecraft) {
		return minecraft.player != null
				&& minecraft.level != null
				&& minecraft.level.hasChunk(
						minecraft.player.chunkPosition().x(),
						minecraft.player.chunkPosition().z()
				);
	}

	private static boolean gameReady(Minecraft minecraft) {
		return minecraft.isGameLoadFinished() && MinecraftAccess.overlay(minecraft) == null;
	}

	private boolean menuReady(Minecraft minecraft) {
		return !this.worldLeaving
				&& gameReady(minecraft)
				&& minecraft.level == null
				&& minecraft.player == null
				&& MinecraftAccess.screen(minecraft) != null
				&& !isLoadingScreen(MinecraftAccess.screen(minecraft));
	}

	private static boolean worldReady(Minecraft minecraft) {
		return gameReady(minecraft)
				&& worldLoaded(minecraft)
				&& !isLoadingScreen(MinecraftAccess.screen(minecraft));
	}

	private static boolean isLoadingScreen(@Nullable Object screen) {
		return screen != null && LOADING_SCREENS.contains(screen.getClass().getSimpleName());
	}

	private static boolean matchesClass(@Nullable Object value, String expected) {
		return value != null && (value.getClass().getName().equals(expected)
				|| value.getClass().getSimpleName().equals(expected));
	}

	private void beginReferenceSnapshot(@Nullable Screen screen) {
		if (screen != this.referencedScreen) {
			this.referencedScreen = screen;
			this.screenReferenceSerial++;
			this.elementReferenceIds.clear();
		}
		this.elementReferences.clear();
	}

	private String reference(
			Screen screen,
			ElementKind kind,
			int index,
			int x,
			int y,
			int width,
			int height,
			Object target
	) {
		long elementId = this.elementReferenceIds.computeIfAbsent(
				target,
				ignored -> ++this.nextElementReferenceId
		);
		String reference = Long.toUnsignedString(this.screenReferenceSerial, 36)
				+ "." + Long.toUnsignedString(elementId, 36)
				+ "." + kind.code + "." + index + "." + x + "." + y
				+ "." + width + "." + height;
		this.elementReferences.put(reference, new ElementReference(
				screen,
				kind,
				index,
				x,
				y,
				width,
				height,
				target
		));
		return reference;
	}

	private ElementReference resolveReference(Minecraft minecraft, String reference) {
		ElementReference value = this.elementReferences.get(reference);
		Screen screen = MinecraftAccess.screen(minecraft);
		if (value == null || value.screen != screen || screen == null) {
			throw staleReference(reference);
		}
		if (value.kind == ElementKind.WIDGET) {
			var children = screen.children();
			if (value.index < 0 || value.index >= children.size()
					|| children.get(value.index) != value.target
					|| !(value.target instanceof AbstractWidget widget)
					|| widget.getX() != value.x
					|| widget.getY() != value.y
					|| widget.getWidth() != value.width
					|| widget.getHeight() != value.height) {
				throw staleReference(reference);
			}
		} else if (screen instanceof AbstractContainerScreen<?> containerScreen) {
			var slots = containerScreen.getMenu().slots;
			AbstractContainerScreenAccessor accessor =
					(AbstractContainerScreenAccessor) containerScreen;
			if (value.index < 0 || value.index >= slots.size()
					|| slots.get(value.index) != value.target
					|| value.width != 16
					|| value.height != 16
					|| accessor.mchd$getLeftPos() + slots.get(value.index).x != value.x
					|| accessor.mchd$getTopPos() + slots.get(value.index).y != value.y) {
				throw staleReference(reference);
			}
		} else {
			throw staleReference(reference);
		}
		return value;
	}

	private static BridgeRpcException staleReference(String reference) {
		return new BridgeRpcException(-32014, "Stale GUI reference: " + reference);
	}

	private static void moveCursor(Minecraft minecraft, double guiX, double guiY) {
		var window = minecraft.getWindow();
		double windowX = guiX * window.getScreenWidth() / window.getGuiScaledWidth();
		double windowY = guiY * window.getScreenHeight() / window.getGuiScaledHeight();
		MouseMovement.move(minecraft.mouseHandler, window.handle(), windowX, windowY);
	}

	private static String interactionResultName(InteractionResult result) {
		if (result instanceof InteractionResult.Success) {
			return "SUCCESS";
		}
		if (result instanceof InteractionResult.Fail) {
			return "FAIL";
		}
		if (result instanceof InteractionResult.Pass) {
			return "PASS";
		}
		return "TRY_WITH_EMPTY_HAND";
	}

	private static void validateScreenshotName(String name) {
		if (!SAFE_SCREENSHOT_NAME.matcher(name).matches()) {
			throw new BridgeRpcException(-32602, "Invalid screenshot name: " + name);
		}
	}

	private static net.minecraft.client.player.LocalPlayer requirePlayer(Minecraft minecraft) {
		if (minecraft.player == null) {
			throw new BridgeRpcException(-32012, "No player is available");
		}
		return minecraft.player;
	}

	private static Screen requireScreen(Minecraft minecraft) {
		Screen screen = MinecraftAccess.screen(minecraft);
		if (screen == null) {
			throw new BridgeRpcException(-32013, "No screen is open");
		}
		return screen;
	}

	private static JsonObject ok() {
		JsonObject result = new JsonObject();
		result.addProperty("ok", true);
		return result;
	}

	private static String requiredString(JsonObject params, String key) {
		if (!params.has(key)) {
			throw new BridgeRpcException(-32602, "Missing parameter: " + key);
		}
		return params.get(key).getAsString();
	}

	private static int requiredInt(JsonObject params, String key) {
		if (!params.has(key)) {
			throw new BridgeRpcException(-32602, "Missing parameter: " + key);
		}
		return params.get(key).getAsInt();
	}

	private static double requiredDouble(JsonObject params, String key) {
		if (!params.has(key)) {
			throw new BridgeRpcException(-32602, "Missing parameter: " + key);
		}
		return params.get(key).getAsDouble();
	}

	private static double optionalDouble(JsonObject params, String key, double fallback) {
		return params.has(key) ? params.get(key).getAsDouble() : fallback;
	}


	private static String optionalString(JsonObject params, String key, String fallback) {
		return params.has(key) ? params.get(key).getAsString() : fallback;
	}

	private static boolean optionalBoolean(
			JsonObject params,
			String key,
			boolean fallback
	) {
		return params.has(key) ? params.get(key).getAsBoolean() : fallback;
	}

	private static int optionalInt(JsonObject params, String key, int fallback) {
		return params.has(key) ? params.get(key).getAsInt() : fallback;
	}

	private static double number(JsonArray values, int index) {
		if (values == null || values.size() <= index) {
			throw new BridgeRpcException(-32602, "Position requires three coordinates");
		}
		return values.get(index).getAsDouble();
	}

	private record PendingCall(
			String adapterId,
			String method,
			JsonObject params,
			CompletableFuture<JsonElement> result
	) {
	}

	private record TickWaiter(
			long minimumTick,
			long deadlineTick,
			Predicate<Minecraft> predicate,
			CompletableFuture<JsonElement> result
	) {
	}


	private record FrameWaiter(
			long targetFrame,
			CompletableFuture<JsonElement> result
	) {
	}

	private record Observation(
			@Nullable String screenshotName,
			boolean components,
			boolean componentData,
			boolean inventory,
			int traceSlot,
			CompletableFuture<JsonElement> result
	) {
	}

	private enum ElementKind {
		WIDGET("w"),
		SLOT("s");

		private final String code;

		ElementKind(String code) {
			this.code = code;
		}
	}

	private record ElementReference(
			Screen screen,
			ElementKind kind,
			int index,
			int x,
			int y,
			int width,
			int height,
			Object target
	) {
	}

	private static final class InputSequence {
		private final List<JsonObject> events;
		private final CompletableFuture<JsonElement> result;
		private int index;
		private long nextTick;

		private InputSequence(
				List<JsonObject> events,
				CompletableFuture<JsonElement> result
		) {
			this.events = events;
			this.result = result;
		}
	}

	private record ScheduledAction(long tick, Runnable action) {
	}

	private static final class WorldCreation {
		private final CompletableFuture<JsonElement> result;
		private final String name;
		private final String seed;
		private final WorldCreationUiState.SelectedGameMode gameMode;
		private final Difficulty difficulty;
		private final boolean allowCommands;
		private boolean submitted;
		private long readyFrame = -1;

		private WorldCreation(
				CompletableFuture<JsonElement> result,
				String name,
				String seed,
				WorldCreationUiState.SelectedGameMode gameMode,
				Difficulty difficulty,
				boolean allowCommands
		) {
			this.result = result;
			this.name = name;
			this.seed = seed;
			this.gameMode = gameMode;
			this.difficulty = difficulty;
			this.allowCommands = allowCommands;
		}
	}
}
