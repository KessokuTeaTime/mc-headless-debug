package dev.mchd.bridge.mixin;

import dev.mchd.bridge.GuiTrace;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.navigation.ScreenRectangle;
import net.minecraft.network.chat.Component;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Pseudo;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Coerce;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

// Adaptive ink bypasses GuiGraphicsExtractor.text and submits individual glyph meshes.
@Pseudo
@Mixin(targets = "band.kessokuteatime.equator.internal.InkElement", remap = false)
public abstract class EquatorTraceMixin {
    @Inject(method = "text(Lnet/minecraft/client/gui/GuiGraphicsExtractor;Lnet/minecraft/network/chat/Component;IILband/kessokuteatime/equator/Ink;Lnet/minecraft/client/gui/navigation/ScreenRectangle;)V",
            at = @At("HEAD"), require = 0)
    private static void mchd$ink(GuiGraphicsExtractor gui, Component value, int x, int y, @Coerce Object ink,
                                 ScreenRectangle clip, CallbackInfo ci) {
        if (!GuiTrace.active()) return;
        int color;
        try {
            color = (int) ink.getClass().getMethod("color").invoke(ink);
        } catch (ReflectiveOperationException ignored) {
            return;
        }
        var font = Minecraft.getInstance().font;
        var pose = gui.pose();
        var bounds = clip == null ? null : clip.transformMaxBounds(pose);
        var text = value.getVisualOrderText();
        GuiTrace.record(GuiTrace.text(text, color, false), GuiGraphicsExtractor.class,
                (px, py) -> gui.containsPointInScissor(px, py) && (bounds == null || bounds.containsPoint(px, py)),
                x, y, font.width(text), font.lineHeight, pose.m00(), pose.m01(), pose.m10(), pose.m11(), pose.m20(), pose.m21());
    }
}
