package dev.mchd.bridge;

import com.mojang.blaze3d.pipeline.RenderTarget;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.ChatComponent;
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

	static void submitReadback() {
		com.mojang.blaze3d.systems.RenderSystem.getDevice().createCommandEncoder().submit();
	}

	static RenderTarget mainRenderTarget(Minecraft minecraft) {
		return minecraft.gameRenderer.mainRenderTarget();
	}

	static ChatComponent chat(Minecraft minecraft) {
		return minecraft.gui.hud.getChat();
	}

	static void setGuiScale(Minecraft minecraft, int scale) {
		minecraft.options.guiScale().set(scale);
		minecraft.resizeGui();
	}
}
