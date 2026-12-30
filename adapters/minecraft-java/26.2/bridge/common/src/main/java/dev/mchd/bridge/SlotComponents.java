package dev.mchd.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.serialization.JsonOps;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.TreeSet;
import net.minecraft.client.Minecraft;
import net.minecraft.core.component.DataComponentPatch;
import net.minecraft.nbt.NbtOps;
import net.minecraft.world.item.ItemStack;

final class SlotComponents {
	private SlotComponents() {}

	// Read by Jdi.java without invoking code in the game. Never keep a closed menu alive.
	private record Snapshot(String token, java.lang.ref.WeakReference<ItemStack> stack) {}
	private static volatile Snapshot latest;

	static void capture(JsonObject gui, ItemStack stack) {
		String token = java.util.UUID.randomUUID().toString();
		latest = new Snapshot(token, stack.isEmpty() ? null : new java.lang.ref.WeakReference<>(stack));
		gui.addProperty("slotToken", token);
	}

	// Keep NBT numeric types and arrays; JSON fingerprints alone cannot restore them.
	static String componentData(Minecraft minecraft, ItemStack stack) {
		if (stack.isEmpty() || stack.getComponentsPatch().isEmpty()) return "{}";
		var ops = minecraft.level.registryAccess().createSerializationContext(NbtOps.INSTANCE);
		return DataComponentPatch.CODEC.encodeStart(ops, stack.getComponentsPatch()).getOrThrow().toString();
	}

	// Compare persistent overrides, not client-local defaults or object identity.
	static JsonObject fingerprints(Minecraft minecraft, ItemStack stack) {
		JsonObject result = new JsonObject();
		if (stack.isEmpty()) return result;
		var patch = stack.getComponentsPatch();
		if (patch.isEmpty()) return result;
		var ops = minecraft.level.registryAccess().createSerializationContext(JsonOps.INSTANCE);
		var encoded = DataComponentPatch.CODEC.encodeStart(ops, patch).getOrThrow().getAsJsonObject();
		try {
			MessageDigest digest = MessageDigest.getInstance("SHA-256");
			for (var entry : encoded.entrySet()) {
				byte[] bytes = ordered(entry.getValue()).toString().getBytes(StandardCharsets.UTF_8);
				result.addProperty(entry.getKey(), HexFormat.of().formatHex(digest.digest(bytes)));
			}
		} catch (NoSuchAlgorithmException impossible) {
			throw new AssertionError(impossible);
		}
		return result;
	}

	// Object order can differ between JVMs. List order and exact numeric tokens matter.
	private static JsonElement ordered(JsonElement value) {
		if (value.isJsonObject()) {
			JsonObject object = value.getAsJsonObject();
			JsonObject sorted = new JsonObject();
			for (String key : new TreeSet<>(object.keySet())) sorted.add(key, ordered(object.get(key)));
			return sorted;
		}
		if (value.isJsonArray()) {
			JsonArray array = new JsonArray();
			for (JsonElement element : value.getAsJsonArray()) array.add(ordered(element));
			return array;
		}
		return value;
	}
}
