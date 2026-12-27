package dev.mchd.bridge.mixin;

import dev.mchd.bridge.MchdBridge;
import dev.mchd.bridge.VirtualClock;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

import java.util.concurrent.locks.LockSupport;

@Mixin(Minecraft.class)
public abstract class MinecraftMixin {
	@Inject(method = "tick", at = @At("HEAD"), cancellable = true)
	private void mchd$allowTick(CallbackInfo callback) {
		Minecraft minecraft = (Minecraft) (Object) this;
		if (!MchdBridge.allowTick(minecraft)) callback.cancel();
		else VirtualClock.enter();
	}

	@Inject(method = "tick", at = @At("RETURN"))
	private void mchd$tick(CallbackInfo callback) {
		VirtualClock.leave();
		MchdBridge.tick((Minecraft) (Object) this);
	}

	@Inject(method = "renderFrame", at = @At("HEAD"), cancellable = true)
	private void mchd$allowFrame(boolean renderLevel, CallbackInfo callback) {
		Minecraft minecraft = (Minecraft) (Object) this;
		MchdBridge.pump(minecraft);
		if (!MchdBridge.allowFrame(minecraft)) {
			LockSupport.parkNanos(5_000_000L);
			callback.cancel();
		}
	}

	@Inject(method = "renderFrame", at = @At("TAIL"))
	private void mchd$frame(boolean renderLevel, CallbackInfo callback) {
		MchdBridge.frame((Minecraft) (Object) this);
	}

}
