package dev.mchd.bridge;

import dev.mchd.bridge.mixin.MouseHandlerInvoker;
import net.minecraft.client.MouseHandler;

final class MouseMovement {
	private MouseMovement() {}

	static void move(MouseHandler handler, long window, double x, double y) {
		((MouseHandlerInvoker) handler).mchd$onMove(window, x, y);
	}
}
