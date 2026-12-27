package dev.mchd.bridge.mixin;

import com.mojang.blaze3d.audio.Library;
import dev.mchd.bridge.AudioLoopback;
import java.nio.IntBuffer;
import org.lwjgl.openal.ALC10;
import org.lwjgl.system.MemoryStack;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Library.class)
public abstract class AudioLibraryMixin {
	@Shadow
	private long currentDevice;

	@Redirect(
			method = "tryOpenDevice",
			at = @At(
					value = "INVOKE", remap = false,
					target = "Lorg/lwjgl/openal/ALC10;alcOpenDevice(Ljava/lang/CharSequence;)J"))
	private static long mchd$openDevice(CharSequence requestedDevice) {
		if (Boolean.getBoolean("mchd.audioCapture")) return AudioLoopback.openDevice();
		return ALC10.alcOpenDevice(requestedDevice);
	}

	@Redirect(
			method = "init",
			at = @At(
					value = "INVOKE", remap = false,
					target = "Lorg/lwjgl/openal/ALC10;alcCreateContext(JLjava/nio/IntBuffer;)J"))
	private long mchd$createContext(long device, IntBuffer attributes) {
		if (!AudioLoopback.isDevice(device)) return ALC10.alcCreateContext(device, attributes);
		try (MemoryStack stack = MemoryStack.stackPush()) {
			return ALC10.alcCreateContext(device, AudioLoopback.withFormat(stack, attributes));
		}
	}

	@Inject(method = "init", at = @At("RETURN"))
	private void mchd$startRenderer(CallbackInfo callback) {
		AudioLoopback.start(this.currentDevice);
	}

	@Inject(method = "cleanup", at = @At("HEAD"))
	private void mchd$stopRenderer(CallbackInfo callback) {
		AudioLoopback.stop(this.currentDevice);
	}
}
