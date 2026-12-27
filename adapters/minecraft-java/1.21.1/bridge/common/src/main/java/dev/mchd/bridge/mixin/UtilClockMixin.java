package dev.mchd.bridge.mixin;

import dev.mchd.bridge.VirtualClock;
import net.minecraft.Util;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(Util.class)
public abstract class UtilClockMixin {
    @Inject(method = "getNanos", at = @At("HEAD"), cancellable = true)
    private static void mchd$time(CallbackInfoReturnable<Long> callback) {
        if (VirtualClock.scoped()) callback.setReturnValue(VirtualClock.nanos());
    }
}
