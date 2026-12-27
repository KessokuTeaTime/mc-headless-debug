package dev.mchd.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import net.minecraft.client.Minecraft;
import net.minecraft.server.MinecraftServer;

import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/** Confined to the client thread. A permit is consumed only at a completed game boundary. */
final class ExecutionControl {
	private boolean ticksPaused;
	private boolean framesPaused;
	private boolean steppingFrames;
	private long target;
	private CompletableFuture<JsonElement> step;
	private JsonObject condition;
	private JsonObject hit;
	private CompletableFuture<JsonElement> waiter;
	private CompletableFuture<JsonElement> observer;
	private int lastScreen;
	private int lastLevel;
	private float lastHealth;
	private boolean lastPause;
	private boolean lastFramePause;
	private JsonObject lastHit;
	private boolean initial = true;
	private long tick;
	private long frame;
	private JsonArray history;
	private JsonObject previous;
	private boolean overflow;

	void shutdown() {
		cancelWait();
		if (observer != null) observer.complete(new JsonObject());
		observer = null;
		condition = null;
		ticksPaused = framesPaused = false;
		history = null;
		previous = null;
		if (step != null) step.completeExceptionally(new BridgeRpcException(-32040, "Runtime stopping"));
		step = null;
	}

	boolean canSample() {
		return !ticksPaused && !framesPaused && condition == null && step == null;
	}

	boolean allowTick() {
		return !ticksPaused || stepping(false);
	}

	boolean allowFrame() {
		return !framesPaused || stepping(true);
	}

	private boolean stepping(boolean frames) {
		if (step != null && step.isCancelled()) step = null;
		return step != null && steppingFrames == frames;
	}

	void boundary(BridgeRuntime runtime, Minecraft minecraft, long ticks, long frames, boolean rendered) {
		tick = ticks;
		frame = frames;
		if (history != null) trace(runtime, minecraft, rendered ? "frame" : "tick");
		if (condition != null && (rendered == condition.get("field").getAsString().equals("frame"))) {
			check(runtime, minecraft);
		}
		if (stepping(rendered) && (rendered ? frame : tick) >= target) finish(minecraft);
	}

	// Only one managed worker listens. Compare cheap values before taking a
	// snapshot; neither a repeated status RPC nor disk I/O runs on the game loop.
	void changed(BridgeRuntime runtime, Minecraft minecraft, Object screen) {
		if (observer == null || observer.isDone()) return;
		float health = minecraft.player == null ? -1 : minecraft.player.getHealth();
		int screenId = System.identityHashCode(screen);
		int levelId = System.identityHashCode(minecraft.level);
		if (!initial && lastScreen == screenId && lastLevel == levelId && lastHealth == health
				&& lastPause == ticksPaused && lastFramePause == framesPaused && lastHit == hit) return;
		initial = false;
		lastScreen = screenId;
		lastLevel = levelId;
		lastHealth = health;
		lastPause = ticksPaused;
		lastFramePause = framesPaused;
		lastHit = hit;
		JsonObject state = runtime.lifecycle(minecraft);
		if (health >= 0) state.addProperty("health", health);
		observer.complete(state);
		observer = null;
	}

	// A single client-thread observer, independent of the worker's long-poll listener.
	// Retain the first boundary of each state change, including short-lived ones.
	private void trace(BridgeRuntime runtime, Minecraft minecraft, String boundary) {
		if (overflow) return;
		JsonObject state = observedState(runtime, minecraft);
		if (state.equals(previous)) return;
		if (history.size() >= 4096) { overflow = true; return; }
		previous = state;
		JsonObject point = new JsonObject();
		point.addProperty("boundary", boundary);
		point.addProperty("frame", frame);
		point.addProperty("tick", tick);
		point.add("state", state);
		history.add(point);
	}

	private JsonObject observedState(BridgeRuntime runtime, Minecraft minecraft) {
		JsonObject state = runtime.lifecycle(minecraft);
		state.remove("tick");
		state.remove("frame");
		state.remove("execution");
		if (minecraft.player != null) {
			state.addProperty("selectedSlot", BridgeRuntime.selectedSlot(minecraft));
			state.addProperty("health", minecraft.player.getHealth());
		}
		return state;
	}

	private JsonObject history(BridgeRuntime runtime, Minecraft minecraft, JsonObject params) {
		String action = params.has("action") ? params.get("action").getAsString() : "";
		if (action.equals("start")) {
			if (history != null) throw invalid("Trace already active");
			history = new JsonArray();
			trace(runtime, minecraft, "start");
		} else if (!action.equals("drain") && !action.equals("stop")) throw invalid("Expected start, drain or stop");
		if (history == null) throw invalid("No active trace");
		JsonObject response = new JsonObject();
		response.add("changes", history);
		response.add("state", observedState(runtime, minecraft));
		response.add("clock", VirtualClock.INSTANCE.status());
		response.addProperty("overflow", overflow);
		response.addProperty("tick", tick);
		response.addProperty("frame", frame);
		history = action.equals("stop") ? null : new JsonArray();
		overflow = false;
		if (history == null) previous = null;
		return response;
	}

	private void cancelWait() {
		if (waiter != null) waiter.completeExceptionally(new BridgeRpcException(-32040, "Breakpoint cleared"));
		waiter = null;
	}

	private void finish(Minecraft minecraft) {
		if (step == null) return;
		var pending = step;
		step = null;
		pending.complete(status(minecraft));
	}

	JsonObject status(Minecraft minecraft) {
		JsonObject state = new JsonObject();
		state.addProperty("tick", tick);
		state.addProperty("frame", frame);
		state.addProperty("ticksPaused", ticksPaused);
		state.addProperty("framesPaused", framesPaused);
		state.addProperty("integrated", minecraft.getSingleplayerServer() != null);
		if (step != null) state.addProperty("stepping", steppingFrames ? "frames" : "ticks");
		if (condition != null) state.add("breakpoint", condition);
		if (hit != null) state.add("hit", hit);
		return state;
	}

	void handle(BridgeRuntime runtime, Minecraft minecraft, String method, JsonObject params,
			CompletableFuture<JsonElement> result) {
		String scope = params.has("scope") ? params.get("scope").getAsString() : "all";
		if (scope.equals("server")) {
			integrated(minecraft.getSingleplayerServer(), method, params, result);
			return;
		}
		if (!Set.of("ticks", "frames", "all").contains(scope)) throw invalid("Invalid clock scope");
		boolean frames = scope.equals("frames");
		switch (method) {
			case "execution.pause", "execution.resume" -> {
				boolean pause = method.equals("execution.pause");
				if (step != null && (scope.equals("all") || frames == steppingFrames)) {
					step.completeExceptionally(new BridgeRpcException(-32040, "Step interrupted"));
					step = null;
				}
				if (!frames) ticksPaused = pause;
				if (!scope.equals("ticks")) framesPaused = pause;
				if (!pause) hit = null;
			}
			case "execution.step" -> {
				if (scope.equals("all")) throw invalid("Choose ticks or frames for a step");
				if (step != null) throw invalid("A step is already running");
				if (!(frames ? framesPaused : ticksPaused)) throw invalid("Pause this clock before stepping");
				target = (frames ? frame : tick) + count(params);
				steppingFrames = frames;
				hit = null;
				step = result;
				return;
			}
			case "execution.break" -> {
				validateCondition(params);
				cancelWait();
				condition = params.deepCopy();
				hit = null;
				check(runtime, minecraft);
			}
			case "execution.clear" -> { cancelWait(); condition = null; hit = null; }
			case "execution.wait" -> {
				if (hit == null) {
					if (condition == null) throw invalid("No breakpoint armed");
					if (waiter != null && !waiter.isDone()) throw invalid("Already waiting for the breakpoint");
					waiter = result;
					return;
				}
			}
			case "execution.trace" -> {
				result.complete(history(runtime, minecraft, params));
				return;
			}
			case "execution.changes" -> {
				if (observer != null && !observer.isDone()) throw invalid("State listener already connected");
				observer = result;
				return;
			}
			case "execution.status" -> { }
			default -> throw invalid("Unknown execution method");
		}
		result.complete(status(minecraft));
	}

	private static void validateCondition(JsonObject params) {
		if (!params.has("field") || !params.has("op") || !params.has("value") || !params.get("value").isJsonPrimitive()) {
			throw invalid("A breakpoint requires field, op and a scalar value");
		}
		String field = params.get("field").getAsString();
		String op = params.get("op").getAsString();
		JsonPrimitive value = params.getAsJsonPrimitive("value");
		boolean valid = switch (field) {
			case "tick", "frame", "health" -> value.isNumber() && Double.isFinite(value.getAsDouble())
					&& Set.of("eq", "lt", "lte", "gt", "gte").contains(op);
			case "screen", "phase" -> value.isString() && op.equals("eq");
			case "worldReady", "menuReady" -> value.isBoolean() && op.equals("eq");
			default -> false;
		};
		if (!valid) throw invalid("Invalid breakpoint field, comparison or value type");
	}

	private void check(BridgeRuntime runtime, Minecraft minecraft) {
		String field = condition.get("field").getAsString();
		JsonElement actual = switch (field) {
			case "tick" -> new JsonPrimitive(tick);
			case "frame" -> new JsonPrimitive(frame);
			case "health" -> minecraft.player == null ? null : new JsonPrimitive(minecraft.player.getHealth());
			default -> runtime.lifecycle(minecraft).get(field);
		};
		if (actual == null || actual.isJsonNull()) return;
		JsonElement expected = condition.get("value");
		boolean matches = switch (condition.get("op").getAsString()) {
			case "lt" -> actual.getAsDouble() < expected.getAsDouble();
			case "lte" -> actual.getAsDouble() <= expected.getAsDouble();
			case "gt" -> actual.getAsDouble() > expected.getAsDouble();
			case "gte" -> actual.getAsDouble() >= expected.getAsDouble();
			default -> actual.equals(expected) || (field.equals("screen") && actual.getAsString().endsWith("." + expected.getAsString()));
		};
		if (!matches) return;
		hit = condition.deepCopy();
		condition = null;
		hit.add("actual", actual);
		hit.addProperty("tick", tick);
		hit.addProperty("frame", frame);
		hit.addProperty("timeMs", System.currentTimeMillis());
		ticksPaused = framesPaused = true;
		finish(minecraft);
		if (waiter != null) waiter.complete(status(minecraft));
		waiter = null;
	}

	private static int count(JsonObject params) {
		try {
			if (params.has("count") && params.getAsJsonPrimitive("count").isNumber()) {
				int count = params.get("count").getAsBigDecimal().intValueExact();
				if (count >= 1 && count <= 10000) return count;
			}
		} catch (ArithmeticException | ClassCastException ignored) { }
		throw invalid("count must be an integer from 1 to 10000");
	}

	private static BridgeRpcException invalid(String message) {
		return new BridgeRpcException(-32602, message);
	}

	// Integrated-server simulation is independent of the client tick/GUI loop.
	private static void integrated(MinecraftServer server, String method, JsonObject params,
			CompletableFuture<JsonElement> result) {
		if (server == null) throw invalid("No integrated server; target the dedicated server instead");
		int amount = method.equals("execution.step") ? count(params) : 0;
		server.execute(() -> {
			if (result.isDone()) return;
			try {
				var manager = server.tickRateManager();
				switch (method) {
					case "execution.pause", "execution.resume" -> {
						manager.stopStepping();
						manager.setFrozen(method.equals("execution.pause"));
					}
					case "execution.step" -> {
						long end = server.overworld().getGameTime() + amount;
						if (server.isPaused() || manager.isSteppingForward() || !manager.stepGameIfPaused(amount)) {
							throw invalid("Pause the integrated simulation and close the pause menu before stepping");
						}
						awaitStep(server, end, result);
						return;
					}
					case "execution.status" -> { }
					default -> throw invalid("Unsupported integrated server operation");
				}
				result.complete(serverStatus(server));
			} catch (RuntimeException failure) {
				result.completeExceptionally(failure);
			}
		});
	}

	private static JsonObject serverStatus(MinecraftServer server) {
		JsonObject result = new JsonObject();
		result.addProperty("ticksPaused", server.tickRateManager().isFrozen());
		result.addProperty("tick", server.overworld().getGameTime());
		return result;
	}

	private static void awaitStep(MinecraftServer server, long end, CompletableFuture<JsonElement> result) {
		CompletableFuture.delayedExecutor(30, TimeUnit.MILLISECONDS).execute(() -> server.execute(() -> {
			var manager = server.tickRateManager();
			if (result.isCancelled()) manager.stopStepping();
			else if (manager.isSteppingForward()) awaitStep(server, end, result);
			else if (!manager.isFrozen() || server.overworld().getGameTime() != end) {
				result.completeExceptionally(new BridgeRpcException(-32040, "Server step interrupted"));
			} else result.complete(serverStatus(server));
		}));
	}
}
