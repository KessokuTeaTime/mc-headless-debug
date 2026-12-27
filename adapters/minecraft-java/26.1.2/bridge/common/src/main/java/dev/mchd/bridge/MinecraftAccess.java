package dev.mchd.bridge;

import com.mojang.blaze3d.pipeline.RenderTarget;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.ChatComponent;
import net.minecraft.client.gui.screens.Overlay;
import net.minecraft.client.gui.screens.Screen;

public final class MinecraftAccess {
	public static void clearHud(boolean white) {
		com.mojang.blaze3d.systems.RenderSystem.getDevice().createCommandEncoder()
			.clearColorTexture(mainRenderTarget(Minecraft.getInstance()).getColorTexture(), white ? -1 : 0xff000000);
	}
	private MinecraftAccess() {
	}

	static Screen screen(Minecraft minecraft) {
		return minecraft.screen;
	}

	static Overlay overlay(Minecraft minecraft) {
		return minecraft.getOverlay();
	}

	static void setScreen(Minecraft minecraft, Screen screen) {
		minecraft.setScreen(screen);
	}

	static void submitReadback() {
		// 26.1 submits texture copies immediately; flush before polling fences.
		org.lwjgl.opengl.GL11.glFlush();
	}

	static RenderTarget mainRenderTarget(Minecraft minecraft) {
		return minecraft.getMainRenderTarget();
	}

	static ChatComponent chat(Minecraft minecraft) {
		return minecraft.gui.getChat();
	}

	static void setGuiScale(Minecraft minecraft, int scale) {
		minecraft.options.guiScale().set(scale);
		minecraft.resizeGui();
	}
}
