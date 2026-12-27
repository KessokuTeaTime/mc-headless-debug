package dev.mchd.bridge.mixin;

import dev.mchd.bridge.VirtualClock;
import net.minecraft.client.renderer.GameRenderer;
import net.minecraft.Util;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(GameRenderer.class)
public abstract class RenderClockMixin {
    @Inject(method = "render", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/Gui;render(Lnet/minecraft/client/gui/GuiGraphics;Lnet/minecraft/client/DeltaTracker;)V"))
    private void mchd$matte(CallbackInfo callback) {
        dev.mchd.bridge.HudMatte.begin(white -> {
            float c = white ? 1 : 0;
            com.mojang.blaze3d.systems.RenderSystem.clearColor(c, c, c, 1);
            com.mojang.blaze3d.systems.RenderSystem.clear(16384, false);
        });
    }

    @Inject(method = "render", at = @At("HEAD"))
    private void mchd$begin(CallbackInfo callback) {
        dev.mchd.bridge.GuiTrace.begin();
        VirtualClock.enterFrame();
    }

    @Inject(method = "render", at = @At("RETURN"))
    private void mchd$end(CallbackInfo callback) {
        dev.mchd.bridge.GuiTrace.end();
        dev.mchd.bridge.GuiTrace.rendered();
        dev.mchd.bridge.HudMatte.end();
        VirtualClock.rendered(Util.getNanos());
    }
}
