package dev.mchd.bridge;

import net.minecraft.client.input.KeyEvent;
import net.minecraft.client.input.MouseButtonInfo;

final class NativeInput {
	private NativeInput() {}

	static KeyEvent key(int key, int scancode, int modifiers) {
		return new KeyEvent(key, scancode, modifiers);
	}

	static MouseButtonInfo button(int button, int modifiers) {
		return new MouseButtonInfo(button, modifiers);
	}
}
