package dev.mchd.bridge.mixin;

import dev.mchd.bridge.MchdBridge;
import dev.mchd.bridge.VirtualClock;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Minecraft.class)
public abstract class MinecraftMixin {
    @Inject(method = "tick", at = @At("HEAD"), cancellable = true)
    private void mchd$beforeTick(CallbackInfo callback) {
        if (!MchdBridge.allowTick((Minecraft) (Object) this)) callback.cancel();
        else VirtualClock.enter();
    }

    // The second error section begins after the task/tick loop, before the
    // render target is cleared or bound. Keep the last completed frame intact.
    @Inject(method = "runTick", at = @At(value = "INVOKE", ordinal = 1,
            target = "Lcom/mojang/blaze3d/platform/Window;setErrorSection(Ljava/lang/String;)V"), cancellable = true)
    private void mchd$beforeRender(boolean renderLevel, CallbackInfo callback) {
        Minecraft minecraft = (Minecraft) (Object) this;
        MchdBridge.pump(minecraft);
        if (!MchdBridge.allowFrame(minecraft)) {
            org.lwjgl.glfw.GLFW.glfwPollEvents();
            java.util.concurrent.locks.LockSupport.parkNanos(5_000_000L);
            callback.cancel();
        }
    }

    @Inject(method = "tick", at = @At("RETURN"))
    private void mchd$tick(CallbackInfo callback) {
        VirtualClock.leave();
        MchdBridge.tick((Minecraft) (Object) this);
    }

    @Inject(method = "runTick", at = @At("TAIL"))
    private void mchd$frame(boolean renderLevel, CallbackInfo callback) {
        MchdBridge.frame((Minecraft) (Object) this);
    }

}
