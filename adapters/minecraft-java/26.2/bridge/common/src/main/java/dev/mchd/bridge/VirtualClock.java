package dev.mchd.bridge;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.util.concurrent.CompletableFuture;

/** Client-thread animation time. Never substitute the clock in the outer game loop,
 * server, worker threads, frame limiter or RPC deadlines. */
public final class VirtualClock {
	static final VirtualClock INSTANCE = new VirtualClock();
	private static final long MS = 1_000_000L;
	private static volatile Thread owner;
	private int depth;
	private long instant;
	private boolean frameLatched;
	private long origin;
	private long realAnchor;
	private long virtualAnchor;
	private double rate = 1;
	private boolean controlled;
	private boolean sampling;
	private long afterInput = -1;
	private long stopAt = -1;
	private long rendered;
	private boolean observed;
	private JsonObject hit;
	private CompletableFuture<JsonElement> waiter;

	private VirtualClock() {}

	public static boolean scoped() {
		return owner == Thread.currentThread();
	}

	public static long nanos() {
		return INSTANCE.instant;
	}

	public static void enter() {
		enter(false);
	}

	// The modern renderer extracts the HUD, flushes GPU callbacks, then draws
	// it. At a nonzero rate both passes must see the same frame timestamp.
	public static void enterFrame() {
		enter(true);
	}

	private static void enter(boolean frame) {
		VirtualClock clock = INSTANCE;
		if (clock.depth++ == 0 && clock.controlled) {
			if (frame && clock.frameLatched) clock.instant = clock.rendered;
			else clock.instant = clock.current();
			owner = Thread.currentThread();
		}
	}

	public static void leave() {
		if (--INSTANCE.depth == 0 && owner != null) owner = null;
	}

	// A third-party mixin can cancel a client tick before the RETURN injection.
	// Never carry that scope into frame pacing or the next RPC pump.
	static void resetScope() {
		INSTANCE.depth = 0;
		INSTANCE.frameLatched = false;
		if (owner != null) owner = null;
	}

	public static void rendered(long observedNanos) {
		INSTANCE.rendered = observedNanos;
		INSTANCE.observed = scoped();
		INSTANCE.frameLatched = INSTANCE.observed;
		leave();
	}

	private long current() {
		if (rate == 0) return virtualAnchor;
		long real = BridgeRuntime.realNanos();
		if (!controlled) return real;
		long value = virtualAnchor + (long) ((real - realAnchor) * rate);
		if (stopAt >= 0 && value - origin >= stopAt) {
			virtualAnchor = origin + stopAt;
			rate = 0;
			return virtualAnchor;
		}
		return value;
	}

	private void start() {
		if (controlled) return;
		origin = realAnchor = virtualAnchor = BridgeRuntime.realNanos();
		controlled = true;
		observed = false;
	}

	private void clear() {
		stopAt = -1;
		hit = null;
		if (waiter != null) waiter.completeExceptionally(new BridgeRpcException(-32040, "Clock breakpoint cleared"));
		waiter = null;
	}

	void resume() {
		clear();
		controlled = sampling = observed = false;
		afterInput = -1;
		rate = 1;
	}

	void beginSamples() {
		if (controlled) throw invalid("Resume the manual clock before sampling");
		start();
		sampling = true;
		rate = 0;
	}

	// Some bindings are consumed by Minecraft.tick rather than the keyboard callback.
	// Keep their original timestamp until the client has processed the tap.
	void afterInput(long atMs) {
		afterInput = atMs;
	}

	boolean waitingForTick() {
		return afterInput >= 0;
	}

	void ticked() {
		if (afterInput < 0) return;
		sampleAt(afterInput);
		afterInput = -1;
	}

	void sampleAt(long atMs) {
		virtualAnchor = origin + atMs * MS;
		observed = false;
	}

	long measuredMs() {
		if (!sampling || !observed || rendered != virtualAnchor) {
			throw new BridgeRpcException(-32040, "Renderer did not observe the requested virtual time");
		}
		return (rendered - origin) / MS;
	}

	void boundary(long frame) {
		if (!sampling && stopAt >= 0 && observed && rendered - origin == stopAt) {
			long elapsedMs = stopAt / MS;
			stopAt = -1;
			breakpoint(elapsedMs, frame);
			if (waiter != null) waiter.complete(status());
			waiter = null;
		}
	}

	// Stable JDI method breakpoint. At entry the target frame is complete and
	// the argument values are available even when the bridge thread is suspended.
	private void breakpoint(long elapsedMs, long frame) {
		hit = new JsonObject();
		hit.addProperty("atMs", elapsedMs);
		hit.addProperty("frame", frame);
	}

	JsonObject status() {
		JsonObject state = new JsonObject();
		long elapsed = controlled ? current() - origin : 0;
		state.addProperty("controlled", controlled);
		state.addProperty("sampling", sampling);
		state.addProperty("elapsedMs", elapsed / (double) MS);
		state.addProperty("rate", rate);
		if (observed) state.addProperty("renderedMs", (rendered - origin) / (double) MS);
		if (stopAt >= 0) state.addProperty("breakAtMs", stopAt / MS);
		if (hit != null) state.add("hit", hit);
		return state;
	}

	boolean route(String method, JsonObject params, CompletableFuture<JsonElement> result, FrameBurst burst) {
		if (method.equals("runtime.stop")) {
			resume();
			return false;
		}
		if (burst != null && burst.timed() && !switch (method) {
			case "runtime.status", "runtime.lifecycle", "execution.status", "execution.changes", "clock.status",
					"gui.inspect", "input.state", "player.get", "player.list", "audio.inspect", "audio.status",
					"audio.record", "audio.start", "audio.stop" -> true;
			default -> false;
		}) throw invalid("A timed capture is active");
		if (!method.startsWith("clock.") || method.equals("clock.capture")) return false;
		if (burst != null && !method.equals("clock.status")) throw invalid("A capture is active");
		handle(method, params, result);
		return true;
	}

	private void handle(String method, JsonObject params, CompletableFuture<JsonElement> result) {
		switch (method) {
			case "clock.status" -> { }
			case "clock.resume" -> resume();
			case "clock.clear" -> clear();
			case "clock.freeze", "clock.rate" -> {
				double speed = 0;
				if (method.equals("clock.rate")) {
					if (!numeric(params,"rate")) throw invalid("Expected rate");
					speed = params.get("rate").getAsDouble();
					if (!(speed > 0 && speed <= 16)) throw invalid("Expected rate in (0,16]");
				}
				if (controlled) {
					long now = current();
					if (stopAt >= 0 && now - origin >= stopAt) throw invalid("Pending breakpoint frame");
					virtualAnchor = now;
				} else start();
				realAnchor = BridgeRuntime.realNanos();
				rate = speed;
				hit = null;
			}
			case "clock.advance" -> {
				if (!controlled || rate != 0) throw invalid("Freeze the animation clock before advancing");
				if (stopAt >= 0 && virtualAnchor - origin >= stopAt) throw invalid("Pending breakpoint frame");
				long delta = number(params,"ms",1,600_000) * MS;
				if (stopAt >= 0) delta = Math.min(delta, stopAt - (virtualAnchor - origin));
				virtualAnchor += delta;
				hit = null;
			}
			case "clock.break" -> {
				long at = number(params,"atMs",1,3_600_000) * MS;
				if (!controlled || at <= current() - origin) throw invalid("Choose a future time on a controlled clock");
				clear();
				stopAt = at;
			}
			case "clock.wait" -> {
				if (hit == null) {
					if (stopAt < 0) throw invalid("No clock breakpoint armed");
					if (waiter != null && !waiter.isDone()) throw invalid("Already waiting for clock breakpoint");
					waiter = result;
					return;
				}
			}
			default -> throw invalid("Unknown clock operation");
		}
		result.complete(status());
	}

	private static boolean numeric(JsonObject params, String key) {
		return params.has(key) && params.get(key).isJsonPrimitive() && params.getAsJsonPrimitive(key).isNumber();
	}

	static int number(JsonObject params, String key, int min, int max) {
		if (numeric(params,key)) {
			try {
				int value = params.get(key).getAsBigDecimal().intValueExact();
				if (value >= min && value <= max) return value;
			} catch (ArithmeticException ignored) { }
		}
		throw invalid("Expected integer " + key + " in [" + min + "," + max + "]");
	}

	static BridgeRpcException invalid(String message) {
		return new BridgeRpcException(-32602, message);
	}
}
