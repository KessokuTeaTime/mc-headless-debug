package dev.mchd.bridge;

import com.google.gson.JsonElement;
import net.minecraft.client.Minecraft;
import net.minecraft.util.DirectoryLock;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;

final class SavedWorld {
	private SavedWorld() {}

	static String folder(Minecraft minecraft, JsonElement input) {
		if (input == null || !input.isJsonPrimitive() || !input.getAsJsonPrimitive().isString()) throw invalid();
		String name = input.getAsString();
		if (name.isBlank() || name.startsWith(".") || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0
				|| name.indexOf(':') >= 0 || name.indexOf('\0') >= 0) throw invalid();
		Path saves = minecraft.getLevelSource().getBaseDir().toAbsolutePath().normalize();
		Path world = saves.resolve(name).normalize();
		Path data = world.resolve("level.dat");
		try {
			if (!saves.equals(world.getParent()) || Files.isSymbolicLink(saves)
					|| !Files.isDirectory(world, LinkOption.NOFOLLOW_LINKS) || Files.isHidden(world)
					|| !Files.isReadable(world) || !Files.isWritable(world) || !Files.isExecutable(world)
					|| !Files.isRegularFile(data, LinkOption.NOFOLLOW_LINKS) || !Files.isReadable(data)
					|| Files.size(data) == 0) throw invalid();
			try (var paths = Files.walk(world)) {
				if (paths.anyMatch(Files::isSymbolicLink)) throw invalid();
			}
			if (DirectoryLock.isLocked(world)) throw invalid();
		} catch (IOException | UncheckedIOException | SecurityException error) {
			throw invalid();
		}
		return name;
	}

	private static BridgeRpcException invalid() {
		return new BridgeRpcException(-32602, "Invalid or unusable world folder");
	}
}
