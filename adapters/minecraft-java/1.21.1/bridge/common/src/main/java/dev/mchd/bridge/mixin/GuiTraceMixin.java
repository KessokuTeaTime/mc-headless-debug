package dev.mchd.bridge.mixin;

import com.google.gson.JsonObject;
import dev.mchd.bridge.GuiTrace;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.FormattedCharSequence;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.Level;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(GuiGraphics.class)
public abstract class GuiTraceMixin {
    @Unique
    private void mchd$record(JsonObject draw, int x, int y, int width, int height) {
        GuiGraphics gui = (GuiGraphics)(Object)this;
        var m = gui.pose().last().pose();
        GuiTrace.record(draw, GuiGraphics.class, gui::containsPointInScissor, x, y, width, height,
                m.m00(), m.m01(), m.m10(), m.m11(), m.m30(), m.m31());
    }

    @Inject(method = "drawString(Lnet/minecraft/client/gui/Font;Lnet/minecraft/util/FormattedCharSequence;IIIZ)I", at = @At("HEAD"))
    private void mchd$text(Font font, FormattedCharSequence value, int x, int y, int color, boolean shadow, CallbackInfoReturnable<Integer> ci) {
        if (GuiTrace.active()) mchd$record(GuiTrace.text(value, color, shadow), x, y, font.width(value), font.lineHeight);
    }

    @Inject(method = "drawString(Lnet/minecraft/client/gui/Font;Ljava/lang/String;IIIZ)I", at = @At("HEAD"))
    private void mchd$string(Font font, String value, int x, int y, int color, boolean shadow, CallbackInfoReturnable<Integer> ci) {
        if (GuiTrace.active() && value != null) mchd$record(GuiTrace.text(value, color, shadow), x, y, font.width(value), font.lineHeight);
    }

    @Inject(method = "renderItem(Lnet/minecraft/world/entity/LivingEntity;Lnet/minecraft/world/level/Level;Lnet/minecraft/world/item/ItemStack;IIII)V", at = @At("HEAD"))
    private void mchd$item(LivingEntity entity, Level level, ItemStack stack, int x, int y, int seed, int depth, CallbackInfo ci) {
        if (GuiTrace.active() && !stack.isEmpty()) mchd$record(GuiTrace.item(stack), x, y, 16, 16);
    }

    @Inject(method = "blitSprite(Lnet/minecraft/resources/ResourceLocation;IIIII)V", at = @At("HEAD"))
    private void mchd$sprite(ResourceLocation id, int x, int y, int z, int width, int height, CallbackInfo ci) {
        if (GuiTrace.active()) mchd$record(GuiTrace.texture(id, 0, 1, 0, 1), x, y, width, height);
    }

    @Inject(method = "blitSprite(Lnet/minecraft/resources/ResourceLocation;IIIIIIIII)V", at = @At("HEAD"))
    private void mchd$portion(ResourceLocation id, int sw, int sh, int u, int v, int x, int y, int z, int width, int height, CallbackInfo ci) {
        if (GuiTrace.active() && sw > 0 && sh > 0) mchd$record(GuiTrace.texture(id, (float)u/sw, (float)(u+width)/sw,
                (float)v/sh, (float)(v+height)/sh), x, y, width, height);
    }

    @Inject(method = "innerBlit(Lnet/minecraft/resources/ResourceLocation;IIIIIFFFF)V", at = @At("HEAD"))
    private void mchd$texture(ResourceLocation id, int x, int right, int y, int bottom, int z, float u0, float u1, float v0, float v1, CallbackInfo ci) {
        if (GuiTrace.active()) mchd$record(GuiTrace.texture(id, u0, u1, v0, v1), x, y, right-x, bottom-y);
    }
}
