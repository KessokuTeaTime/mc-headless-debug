package dev.mchd.bridge;

import net.minecraft.server.MinecraftServer;
import net.minecraft.world.level.GameType;

final class LanPublisher {
	private LanPublisher() {}

	static boolean publish(MinecraftServer server, GameType mode, boolean commands, int port) {
		return server.publishServer(MinecraftServer.MultiplayerScope.LAN, mode, commands, port);
	}
}
