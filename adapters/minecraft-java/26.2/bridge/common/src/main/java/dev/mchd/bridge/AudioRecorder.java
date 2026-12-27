package dev.mchd.bridge;

import static dev.mchd.bridge.AudioLoopback.FRAME_BYTES;
import static dev.mchd.bridge.AudioLoopback.RATE;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.channels.FileChannel;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

final class AudioRecorder {
	private static final int BYTES_PER_MS = RATE / 1000 * FRAME_BYTES;
	private static final int MAX_MS = 60_000;
	private static final int HEADER = 44;
	private static AudioRecorder current;

	private final Path file;
	private final ByteBuffer wave;
	private final CompletableFuture<JsonElement> timed;
	private boolean saving;

	private AudioRecorder(Path game, int durationMs, CompletableFuture<JsonElement> timed) {
		this.file = game.resolve("mchd-audio-" + UUID.randomUUID() + ".wav");
		this.wave = ByteBuffer.allocate(HEADER + durationMs * BYTES_PER_MS).order(ByteOrder.LITTLE_ENDIAN);
		this.wave.position(HEADER);
		this.timed = timed;
	}

	static synchronized void handle(Path game, String method, JsonObject params, CompletableFuture<JsonElement> result) {
		if (method.equals("audio.status")) {
			result.complete(status());
			return;
		}
		if (method.equals("audio.stop")) {
			if (current == null || current.timed != null || current.saving) {
				throw new BridgeRpcException(-32060, "No manual audio capture to stop");
			}
			if (current.duration() == 0) throw new BridgeRpcException(-32060, "No samples yet; wait for the mixer before stopping");
			current.save(result);
			return;
		}
		if (!AudioLoopback.active()) {
			throw new BridgeRpcException(-32060, "Audio loopback unavailable; start the client with --audio and wait for menuReady");
		}
		if (current != null) throw new BridgeRpcException(-32060, "Audio capture already active or awaiting audio.stop");
		boolean manual = method.equals("audio.start");
		int durationMs = manual ? MAX_MS : 3000;
		if (params.has("durationMs")) {
			JsonElement value = params.get("durationMs");
			double ms = value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber() ? value.getAsDouble() : 0;
			if (ms < 1 || ms > MAX_MS || ms != (int) ms) {
				throw new BridgeRpcException(-32602, "durationMs must be an integer from 1 to 60000");
			}
			durationMs = (int) ms;
		}
		current = new AudioRecorder(game, durationMs, manual ? null : result);
		if (manual) result.complete(status());
	}

	private int duration() {
		return (wave.position() - HEADER) / BYTES_PER_MS;
	}

	private static JsonObject status() {
		JsonObject status = new JsonObject();
		status.addProperty("captureEnabled", AudioLoopback.active());
		status.addProperty("state", current == null ? "idle" : current.saving ? "saving"
				: current.wave.hasRemaining() ? "recording" : "full");
		if (current != null) {
			status.addProperty("manual", current.timed == null);
			status.addProperty("durationMs", current.duration());
			status.addProperty("limitMs", (current.wave.capacity() - HEADER) / BYTES_PER_MS);
		}
		return status;
	}

	static synchronized void samples(ByteBuffer pcm) {
		if (current == null || current.saving || !current.wave.hasRemaining()) return;
		if (current.timed != null && current.timed.isCancelled()) {
			current = null;
			return;
		}
		int bytes = Math.min(pcm.remaining(), current.wave.remaining());
		current.wave.put(current.wave.position(), pcm, pcm.position(), bytes);
		current.wave.position(current.wave.position() + bytes);
		if (!current.wave.hasRemaining() && current.timed != null) current.save(current.timed);
	}

	static synchronized void interrupted() {
		if (current == null || current.saving) return;
		if (current.timed != null) {
			current.timed.completeExceptionally(new BridgeRpcException(-32060, "Audio device closed during recording"));
		}
		current = null;
	}

	private void save(CompletableFuture<JsonElement> result) {
		saving = true;
		int durationMs = duration();
		int bytes = durationMs * BYTES_PER_MS;
		// File I/O must not stall the game thread or the real-time mixer.
		Thread.startVirtualThread(() -> {
			ByteBuffer data = wave.duplicate().order(ByteOrder.LITTLE_ENDIAN);
			data.position(0).limit(HEADER + bytes);
			data.putInt(0x46464952).putInt(36 + bytes).putInt(0x45564157); // RIFF, WAVE
			data.putInt(0x20746d66).putInt(16).putShort((short) 1).putShort((short) 2); // fmt, PCM, stereo
			data.putInt(RATE).putInt(RATE * FRAME_BYTES).putShort((short) FRAME_BYTES).putShort((short) 16);
			data.putInt(0x61746164).putInt(bytes).rewind(); // data
			try (FileChannel output = FileChannel.open(file, StandardOpenOption.WRITE, StandardOpenOption.CREATE_NEW)) {
				while (data.hasRemaining()) output.write(data);
			} catch (IOException error) {
				finish(result, null, error);
				return;
			}
			JsonObject capture = new JsonObject();
			capture.addProperty("path", file.toAbsolutePath().toString());
			capture.addProperty("durationMs", durationMs);
			capture.addProperty("sampleRate", RATE);
			capture.addProperty("channels", 2);
			finish(result, capture, null);
		});
	}

	private static synchronized void finish(CompletableFuture<JsonElement> result, JsonObject capture, IOException error) {
		current = null;
		if (error == null) result.complete(capture);
		else result.completeExceptionally(error);
	}
}
