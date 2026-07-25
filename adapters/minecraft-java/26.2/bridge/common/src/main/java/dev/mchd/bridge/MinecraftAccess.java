package dev.mchd.bridge;

import com.mojang.blaze3d.pipeline.RenderTarget;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.Overlay;
import net.minecraft.client.gui.screens.Screen;

final class MinecraftAccess {
	private MinecraftAccess() {
	}

	static Screen screen(Minecraft minecraft) {
		return minecraft.gui.screen();
	}

	static Overlay overlay(Minecraft minecraft) {
		return minecraft.gui.overlay();
	}

	static void setScreen(Minecraft minecraft, Screen screen) {
		minecraft.gui.setScreen(screen);
	}

	static RenderTarget mainRenderTarget(Minecraft minecraft) {
		return minecraft.gameRenderer.mainRenderTarget();
	}
}
