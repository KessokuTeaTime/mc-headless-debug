package dev.mchd.fixture;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

// One connection, one slot update per trial. Ignore copies made on the render thread.
@Mixin(targets = "net.minecraft.class_1799", remap = false)
abstract class IntermittentCountMixin {
    @Shadow private int field_8031;
    @Unique private static int mchd$updates;

    @Inject(method = "<init>(Lnet/minecraft/class_6880;ILnet/minecraft/class_9326;)V", at = @At("RETURN"))
    private void alternateCount(CallbackInfo ci) {
        if (field_8031 == 13 && Thread.currentThread().getName().startsWith("Netty") && ++mchd$updates % 2 == 0) {
            field_8031 = 14;
        }
    }
}
