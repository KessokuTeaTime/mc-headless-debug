package dev.mchd.bridge.mixin;

import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.Slot;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;

@Mixin(AbstractContainerScreen.class)
public interface AbstractContainerScreenAccessor {
    @Accessor("leftPos")
    int mchd$leftPos();

    @Accessor("topPos")
    int mchd$topPos();

    @Accessor("hoveredSlot")
    Slot mchd$hoveredSlot();

    @Accessor("menu")
    AbstractContainerMenu mchd$menu();
}
