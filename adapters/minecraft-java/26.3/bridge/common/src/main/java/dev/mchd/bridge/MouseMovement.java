package dev.mchd.bridge;

import net.minecraft.client.MouseHandler;

final class MouseMovement {
	private MouseMovement() {}

	static void move(MouseHandler handler, long window, double x, double y) {
		handler.onMove(window, x, y, x - BridgeApi.x(handler), y - BridgeApi.y(handler));
	}
}
