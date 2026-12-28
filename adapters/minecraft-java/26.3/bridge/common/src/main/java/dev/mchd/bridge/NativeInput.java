package dev.mchd.bridge;

import net.minecraft.client.input.KeyEvent;
import net.minecraft.client.input.MouseButtonInfo;

// The wire format and recordings use GLFW. 26.3 uses SDL physical scancodes
// for bindings, layout keycodes for shortcuts and one-based mouse buttons.
final class NativeInput {
	private NativeInput() {}

	static KeyEvent key(int key, int scancode, int modifiers, boolean repeat) {
		int physical = physicalKey(key);
		int shortcut = key >= 'A' && key <= 'Z' ? Character.toLowerCase(key)
				: key >= 32 && key <= 96 ? key : (1 << 30) | physical;
		return BridgeApi.key(physical, shortcut, modifiers(modifiers), repeat);
	}

	static MouseButtonInfo button(int button, int modifiers) {
		int nativeButton = switch (button) {
			case 1 -> 3;
			case 2 -> 2;
			default -> button + 1;
		};
		return new MouseButtonInfo(nativeButton, modifiers(modifiers));
	}

	private static int modifiers(int flags) {
		return (flags & 1) | ((flags & 2) << 5) | ((flags & 4) << 6) | ((flags & 8) << 7)
				| ((flags & 16) << 9) | ((flags & 32) << 7);
	}

	private static int physicalKey(int key) {
		if (key >= 'A' && key <= 'Z') return 4 + key - 'A';
		if (key >= '1' && key <= '9') return 30 + key - '1';
		if (key >= 290 && key <= 301) return 58 + key - 290;
		if (key >= 302 && key <= 313) return 104 + key - 302;
		if (key >= 321 && key <= 329) return 89 + key - 321;
		return switch (key) {
			case '0' -> 39;
			case 257 -> 40;
			case 256 -> 41;
			case 259 -> 42;
			case 258 -> 43;
			case ' ' -> 44;
			case '-' -> 45;
			case '=' -> 46;
			case '[' -> 47;
			case ']' -> 48;
			case '\\' -> 49;
			case ';' -> 51;
			case '\'' -> 52;
			case '`' -> 53;
			case ',' -> 54;
			case '.' -> 55;
			case '/' -> 56;
			case 280 -> 57;
			case 283 -> 70;
			case 281 -> 71;
			case 284 -> 72;
			case 260 -> 73;
			case 268 -> 74;
			case 266 -> 75;
			case 261 -> 76;
			case 269 -> 77;
			case 267 -> 78;
			case 262 -> 79;
			case 263 -> 80;
			case 264 -> 81;
			case 265 -> 82;
			case 282 -> 83;
			case 331 -> 84;
			case 332 -> 85;
			case 333 -> 86;
			case 334 -> 87;
			case 335 -> 88;
			case 320 -> 98;
			case 330 -> 99;
			case 348 -> 101;
			case 336 -> 103;
			case 341 -> 224;
			case 340 -> 225;
			case 342 -> 226;
			case 343 -> 227;
			case 345 -> 228;
			case 344 -> 229;
			case 346 -> 230;
			case 347 -> 231;
			default -> throw new BridgeRpcException(-32602, "Unsupported GLFW key: " + key);
		};
	}
}
