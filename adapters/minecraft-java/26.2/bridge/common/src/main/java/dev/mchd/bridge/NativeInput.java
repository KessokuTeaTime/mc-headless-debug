package dev.mchd.bridge;

import net.minecraft.client.input.KeyEvent;
import net.minecraft.client.input.MouseButtonInfo;

final class NativeInput {
	private NativeInput() {}

	static KeyEvent key(int key, int scancode, int modifiers, boolean repeat) {
		return BridgeApi.key(key, scancode, modifiers, repeat);
	}

	static MouseButtonInfo button(int button, int modifiers) {
		return new MouseButtonInfo(button, modifiers);
	}
}
