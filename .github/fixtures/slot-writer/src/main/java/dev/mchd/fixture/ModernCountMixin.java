package dev.mchd.fixture;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

// Fabric 26.3 uses Mojang names instead of intermediary names.
@Mixin(targets = "net.minecraft.world.item.ItemStack", remap = false)
abstract class ModernCountMixin {
    @Shadow private int count;

    @Inject(method = "<init>(Lnet/minecraft/core/Holder;ILnet/minecraft/core/component/DataComponentPatch;)V", at = @At("RETURN"))
    private void changeTestCount(CallbackInfo ci) {
        if (count == 13) count = 14;
    }
}
