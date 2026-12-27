package dev.mchd.bridge.mixin;

import dev.mchd.bridge.VirtualClock;
import net.minecraft.client.renderer.GameRenderer;
import net.minecraft.util.Util;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(GameRenderer.class)
public abstract class RenderClockMixin {
	@Inject(method = "extract", at = @At("HEAD"))
	private void mchd$traceBegin(CallbackInfo callback) {
		dev.mchd.bridge.GuiTrace.begin();
	}

	@Inject(method = "extract", at = @At("RETURN"))
	private void mchd$traceEnd(CallbackInfo callback) {
		dev.mchd.bridge.GuiTrace.end();
	}

	@Inject(method = "render", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/render/GuiRenderer;render"))
	private void mchd$matte(CallbackInfo callback) {
		dev.mchd.bridge.HudMatte.begin(dev.mchd.bridge.MinecraftAccess::clearHud);
	}

	@Inject(method = "render", at = @At("RETURN"))
	private void mchd$readback(CallbackInfo callback) {
		dev.mchd.bridge.HudMatte.end();
		dev.mchd.bridge.GuiTrace.rendered();
	}

	@Inject(method = {"extract", "render"}, at = @At("HEAD"))
	private void mchd$begin(CallbackInfo callback) {
		VirtualClock.enterFrame();
	}

	@Inject(method = {"extract", "render"}, at = @At("RETURN"))
	private void mchd$end(CallbackInfo callback) {
		VirtualClock.rendered(Util.getNanos());
	}
}
