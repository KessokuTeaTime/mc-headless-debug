package dev.mchd.bridge.mixin;

import net.minecraft.client.gui.components.inventory.SlotWidget;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(AbstractContainerScreen.class)
public interface AbstractContainerScreenAccessor {
	@Accessor("leftPos")
	int mchd$getLeftPos();

	@Accessor("topPos")
	int mchd$getTopPos();

	@Invoker("getHoveredSlot")
	SlotWidget mchd$getHoveredWidget();

}
