package dev.mchd.bridge;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.IntBuffer;
import java.util.concurrent.locks.LockSupport;
import org.lwjgl.openal.ALC10;
import org.lwjgl.openal.SOFTLoopback;
import org.lwjgl.system.MemoryStack;
import org.lwjgl.system.MemoryUtil;

public final class AudioLoopback {
	static final int RATE = 48_000;
	static final int FRAME_BYTES = 2 * Short.BYTES;
	private static final int BLOCK_MS = 10;
	private static final int FRAMES = RATE * BLOCK_MS / 1000;
	private static volatile long device;
	private static volatile Thread renderer;

	private AudioLoopback() {}

	public static boolean active() {
		Thread thread = renderer;
		return thread != null && thread.isAlive();
	}

	public static boolean isDevice(long candidate) {
		return candidate != 0L && candidate == device;
	}

	public static synchronized long openDevice() {
		stop(device);
		device = SOFTLoopback.alcLoopbackOpenDeviceSOFT((CharSequence) null);
		if (device == 0L) throw new IllegalStateException("Failed to open OpenAL Soft loopback device");
		return device;
	}

	// Loopback requires a format on both context creation and device resets. Keep game attributes (e.g. HRTF).
	public static IntBuffer withFormat(MemoryStack stack, IntBuffer attributes) {
		IntBuffer merged = stack.mallocInt(attributes.remaining() + 7);
		for (int i = attributes.position(); i + 1 < attributes.limit(); i += 2) {
			int key = attributes.get(i);
			if (key == 0) break;
			if (key != ALC10.ALC_FREQUENCY && key != SOFTLoopback.ALC_FORMAT_CHANNELS_SOFT
					&& key != SOFTLoopback.ALC_FORMAT_TYPE_SOFT) {
				merged.put(key).put(attributes.get(i + 1));
			}
		}
		merged.put(ALC10.ALC_FREQUENCY).put(RATE);
		merged.put(SOFTLoopback.ALC_FORMAT_CHANNELS_SOFT).put(SOFTLoopback.ALC_STEREO_SOFT);
		merged.put(SOFTLoopback.ALC_FORMAT_TYPE_SOFT).put(SOFTLoopback.ALC_SHORT_SOFT);
		return merged.put(0).flip();
	}

	public static synchronized void start(long candidate) {
		if (isDevice(candidate)) {
			renderer = Thread.ofPlatform().daemon().name("mchd-audio-loopback").start(() -> render(candidate));
		}
	}

	public static synchronized void stop(long candidate) {
		if (!isDevice(candidate)) return;
		device = 0L;
		Thread thread = renderer;
		renderer = null;
		if (thread == null) return;
		thread.interrupt();
		// Minecraft must not release the native device while alcRenderSamplesSOFT is in flight.
		boolean interrupted = false;
		while (thread.isAlive()) {
			try {
				thread.join();
			} catch (InterruptedException ignored) {
				interrupted = true;
			}
		}
		if (interrupted) Thread.currentThread().interrupt();
	}

	private static void render(long candidate) {
		ByteBuffer pcm = MemoryUtil.memAlloc(FRAMES * FRAME_BYTES).order(ByteOrder.LITTLE_ENDIAN);
		long deadline = System.nanoTime();
		try {
			// A loopback device has no hardware clock. Keep advancing even when no clip is armed.
			while (isDevice(candidate)) {
				deadline += BLOCK_MS * 1_000_000L;
				long remaining;
				while ((remaining = deadline - System.nanoTime()) > 0) {
					LockSupport.parkNanos(remaining);
					if (Thread.interrupted()) return;
				}
				SOFTLoopback.alcRenderSamplesSOFT(candidate, pcm, FRAMES);
				AudioRecorder.samples(pcm);
			}
		} finally {
			MemoryUtil.memFree(pcm);
			AudioRecorder.interrupted();
		}
	}
}
