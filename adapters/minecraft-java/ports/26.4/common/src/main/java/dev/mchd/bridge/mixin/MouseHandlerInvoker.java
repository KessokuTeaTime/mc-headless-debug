package dev.mchd.bridge.mixin;

import net.minecraft.client.MouseHandler;
import net.minecraft.client.input.MouseButtonInfo;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(MouseHandler.class)
public interface MouseHandlerInvoker {
	@Accessor("xpos")
	double mchd$x();

	@Accessor("ypos")
	double mchd$y();

	@Accessor("activeButton")
	MouseButtonInfo mchd$activeButton();

	@Invoker("onButton")
	void mchd$onButton(long window, MouseButtonInfo button, int action);

	@Invoker("onScroll")
	void mchd$onScroll(long window, double xOffset, double yOffset);
}
