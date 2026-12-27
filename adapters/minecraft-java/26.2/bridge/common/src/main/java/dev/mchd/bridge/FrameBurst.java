package dev.mchd.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

// GPU readback may require subsequent frames. Queue one capture per frame
// without waiting on disk writes, then return results in submission order.
final class FrameBurst {
	private final String prefix = "burst-" + UUID.randomUUID();
	private final List<CompletableFuture<JsonElement>> writes = new ArrayList<>();
	private final CompletableFuture<JsonElement> result;
	private final int frames;
	private final int key;
	private final JsonArray schedule;

	FrameBurst(int frames, int key, CompletableFuture<JsonElement> result) {
		if (frames < 1 || frames > 32 || key < -1 || key > 348) {
			throw VirtualClock.invalid("Expected 1–32 frames and an optional GLFW key");
		}
		this.frames = frames;
		this.key = key;
		this.result = result;
		this.schedule = null;
	}

	FrameBurst(JsonObject params, CompletableFuture<JsonElement> result) {
		if (!params.has("samples") || !params.get("samples").isJsonArray()) throw VirtualClock.invalid("Expected samples");
		schedule = params.getAsJsonArray("samples");
		if (schedule.size() < 2 || schedule.size() > 65) throw VirtualClock.invalid("Expected 2–65 samples");
		int previous = -1;
		for (JsonElement element : schedule) {
			if (!element.isJsonObject()) throw VirtualClock.invalid("Expected sample objects");
			JsonObject sample = element.getAsJsonObject();
			int time = VirtualClock.number(sample, "atMs", 0, 600_000);
			if (previous < 0 ? time != 0 : time <= previous) throw VirtualClock.invalid("Times must start at zero and strictly increase");
			if (sample.has("key")) {
				VirtualClock.number(sample,"key",0,348);
				if (element == schedule.get(schedule.size() - 1)) throw VirtualClock.invalid("The last sample cannot tap a key");
			}
			previous = time;
		}
		this.frames = schedule.size() - 1;
		this.key = -1;
		this.result = result;
		VirtualClock.INSTANCE.beginSamples();
	}

	boolean done() {
		if (!result.isDone()) return false;
		if (schedule != null) VirtualClock.INSTANCE.resume();
		return true;
	}

	boolean timed() {
		return schedule != null;
	}

	void capture(BridgeRuntime runtime, Minecraft minecraft, long tick, long frame) {
		if (result.isDone() || writes.size() > frames) return;
		try {
			int index = writes.size();
			String name = prefix + "-" + index + ".png";
			JsonObject point = schedule == null ? null : schedule.get(index).getAsJsonObject();
			int tap = point == null ? (index == 0 ? key : -1) : (point.has("key") ? point.get("key").getAsInt() : -1);
			long measured = point == null ? -1 : VirtualClock.INSTANCE.measuredMs();
			CompletableFuture<JsonElement> write = new CompletableFuture<>();
			writes.add(write.thenApply(value -> {
				JsonObject sample = value.getAsJsonObject();
				sample.addProperty("tick", tick);
				sample.addProperty("frame", frame);
				if (point != null) {
					sample.addProperty("atMs", measured);
					if (tap >= 0) sample.addProperty("key", tap);
				}
				return sample;
			}));
			runtime.captureFrame(minecraft, name, write);
			if (tap >= 0) {
				JsonObject event = new JsonObject();
				event.addProperty("type", "key");
				event.addProperty("key", tap);
				event.addProperty("action", "press");
				try {
					BridgeRuntime.dispatchInputEvent(minecraft, event);
				} finally {
					event.addProperty("action", "release");
					BridgeRuntime.dispatchInputEvent(minecraft, event);
				}
			}
			if (writes.size() > frames) {
				if (timed()) VirtualClock.INSTANCE.resume();
				CompletableFuture.allOf(writes.toArray(CompletableFuture[]::new)).whenComplete((ignored, error) -> {
					if (error != null) result.completeExceptionally(error);
					else {
						JsonArray samples = new JsonArray();
						for (var pending : writes) samples.add(pending.join());
						result.complete(samples);
					}
				});
			} else if (timed()) {
				long next = schedule.get(index + 1).getAsJsonObject().get("atMs").getAsLong();
				if (tap >= 0) VirtualClock.INSTANCE.afterInput(next);
				else VirtualClock.INSTANCE.sampleAt(next);
			}
		} catch (RuntimeException error) {
			result.completeExceptionally(error);
		}
	}
}
