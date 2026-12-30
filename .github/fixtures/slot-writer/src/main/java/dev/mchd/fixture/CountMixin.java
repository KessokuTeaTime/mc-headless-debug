package dev.mchd.fixture;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

// Fabric 1.21.1 intermediary ItemStack.count in the network decode constructor.
@Mixin(targets = "net.minecraft.class_1799", remap = false)
abstract class CountMixin {
    @Shadow private int field_8031;

    @Inject(method = "<init>(Lnet/minecraft/class_6880;ILnet/minecraft/class_9326;)V", at = @At("RETURN"))
    private void changeTestCount(CallbackInfo ci) {
        if (field_8031 == 13) field_8031 = 14;
        if (method_7919() == 37) method_7974(39);
    }

    @Shadow public abstract int method_7919(); // getDamageValue
    @Shadow public abstract void method_7974(int damage); // setDamageValue
}
