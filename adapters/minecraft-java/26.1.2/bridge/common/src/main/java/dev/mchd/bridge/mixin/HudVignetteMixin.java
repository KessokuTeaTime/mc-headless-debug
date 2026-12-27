package dev.mchd.bridge.mixin;

import dev.mchd.bridge.HudMatte;
import net.minecraft.client.gui.Gui;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Gui.class)
public abstract class HudVignetteMixin {
    @Inject(method = "extractVignette", at = @At("HEAD"), cancellable = true)
    private void mchd$skipWorldShading(CallbackInfo callback) {
        if (HudMatte.active()) callback.cancel();
    }
}
