package dev.mchd.bridge.mixin;

import com.google.gson.JsonObject;
import dev.mchd.bridge.GuiTrace;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.resources.Identifier;
import net.minecraft.util.FormattedCharSequence;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.Level;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.Coerce;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(GuiGraphicsExtractor.class)
public abstract class GuiTraceMixin {
    @Unique
    private void mchd$record(JsonObject draw, int x, int y, int width, int height) {
        GuiGraphicsExtractor gui = (GuiGraphicsExtractor)(Object)this;
        var m = gui.pose();
        GuiTrace.record(draw, GuiGraphicsExtractor.class, gui::containsPointInScissor, x, y, width, height,
                m.m00(), m.m01(), m.m10(), m.m11(), m.m20(), m.m21());
    }

    @Inject(method = "text(Lnet/minecraft/client/gui/Font;Lnet/minecraft/util/FormattedCharSequence;IIIZ)V", at = @At("HEAD"))
    private void mchd$text(Font font, FormattedCharSequence value, int x, int y, int color, boolean shadow, CallbackInfo ci) {
        if (GuiTrace.active() && (color >>> 24) != 0) mchd$record(GuiTrace.text(value, color, shadow), x, y, font.width(value), font.lineHeight);
    }

    @Inject(method = "item(Lnet/minecraft/world/entity/LivingEntity;Lnet/minecraft/world/level/Level;Lnet/minecraft/world/item/ItemStack;III)V", at = @At("HEAD"))
    private void mchd$item(LivingEntity entity, Level level, ItemStack stack, int x, int y, int seed, CallbackInfo ci) {
        if (GuiTrace.active() && !stack.isEmpty()) mchd$record(GuiTrace.item(stack), x, y, 16, 16);
    }

    @Inject(method = {
        "blitSprite(Lcom/mojang/blaze3d/pipeline/RenderPipeline;Lnet/minecraft/resources/Identifier;IIIII)V",
        "blitSprite(Lnet/minecraft/client/gui/GuiPipeline;Lnet/minecraft/resources/Identifier;IIIII)V",
        "blitSprite(Lcom/mojang/renderpearl/api/pipeline/RenderPipeline;Lnet/minecraft/resources/Identifier;IIIII)V"
    }, remap = false, at = @At("HEAD"))
    private void mchd$sprite(@Coerce Object pipeline, Identifier id, int x, int y, int width, int height, int color, CallbackInfo ci) {
        if (GuiTrace.active()) mchd$record(GuiTrace.texture(id, 0, 1, 0, 1), x, y, width, height);
    }

    @Inject(method = {
        "blitSprite(Lcom/mojang/blaze3d/pipeline/RenderPipeline;Lnet/minecraft/resources/Identifier;IIIIIIIII)V",
        "blitSprite(Lnet/minecraft/client/gui/GuiPipeline;Lnet/minecraft/resources/Identifier;IIIIIIIII)V",
        "blitSprite(Lcom/mojang/renderpearl/api/pipeline/RenderPipeline;Lnet/minecraft/resources/Identifier;IIIIIIIII)V"
    }, remap = false, at = @At("HEAD"))
    private void mchd$portion(@Coerce Object pipeline, Identifier id, int sw, int sh, int u, int v, int x, int y, int width, int height, int color, CallbackInfo ci) {
        if (GuiTrace.active() && sw > 0 && sh > 0) mchd$record(GuiTrace.texture(id, (float)u/sw, (float)(u+width)/sw,
                (float)v/sh, (float)(v+height)/sh), x, y, width, height);
    }

    @Inject(method = {
        "innerBlit(Lcom/mojang/blaze3d/pipeline/RenderPipeline;Lnet/minecraft/resources/Identifier;IIIIFFFFI)V",
        "innerBlit(Lnet/minecraft/client/gui/GuiPipeline;Lnet/minecraft/resources/Identifier;IIIIFFFFI)V",
        "innerBlit(Lcom/mojang/renderpearl/api/pipeline/RenderPipeline;Lnet/minecraft/resources/Identifier;IIIIFFFFI)V"
    }, remap = false, at = @At("HEAD"))
    private void mchd$texture(@Coerce Object pipeline, Identifier id, int x, int right, int y, int bottom, float u0, float u1, float v0, float v1, int color, CallbackInfo ci) {
        if (GuiTrace.active()) mchd$record(GuiTrace.texture(id, u0, u1, v0, v1), x, y, right-x, bottom-y);
    }
}
