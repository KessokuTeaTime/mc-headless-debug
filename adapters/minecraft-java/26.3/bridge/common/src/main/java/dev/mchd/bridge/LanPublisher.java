package dev.mchd.bridge;

import net.minecraft.server.MinecraftServer;
import net.minecraft.world.level.GameType;

final class LanPublisher {
	private LanPublisher() {}

	static boolean publish(MinecraftServer server, GameType mode, boolean commands, int port) {
		// Since 26.3 guests inherit the world game type instead of a publish argument.
		if (!server.publishServer(MinecraftServer.MultiplayerScope.LAN, commands, port)) return false;
		if (server.getDefaultGameType() != mode) server.setDefaultGameType(mode);
		return true;
	}
}
