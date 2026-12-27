package dev.mchd.bridge;

import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.EntityHitResult;
import net.minecraft.world.phys.HitResult;

final class FrameTarget {
	private FrameTarget() {}

	static JsonObject resize(Minecraft minecraft, JsonObject params) {
		int width = VirtualClock.number(params, "width", 320, 4096);
		int height = VirtualClock.number(params, "height", 240, 2160);
		minecraft.getWindow().setWindowed(width, height);
		JsonObject result = new JsonObject();
		result.addProperty("ok", true);
		return result;
	}

	static JsonObject inspect(Minecraft minecraft) {
		JsonObject result = new JsonObject();
		var player = minecraft.player;
		var hit = minecraft.hitResult;
		if (player == null || minecraft.level == null) {
			result.addProperty("type", "unavailable");
			return result;
		}
		result.addProperty("item", BuiltInRegistries.ITEM.getKey(player.getMainHandItem().getItem()).toString());
		if (hit == null || hit.getType() == HitResult.Type.MISS) {
			result.addProperty("type", "miss");
			return result;
		}
		result.addProperty("distance", player.getEyePosition().distanceTo(hit.getLocation()));
		if (hit instanceof BlockHitResult block) {
			var pos = block.getBlockPos();
			var state = minecraft.level.getBlockState(pos);
			result.addProperty("type", "block");
			result.addProperty("block", BuiltInRegistries.BLOCK.getKey(state.getBlock()).toString());
			result.addProperty("x", pos.getX());
			result.addProperty("y", pos.getY());
			result.addProperty("z", pos.getZ());
			result.addProperty("face", block.getDirection().getName());
			result.addProperty("correctTool", player.hasCorrectToolForDrops(state));
			// Survival estimate, not the HUD's text or an instruction to mine the block.
			if (!player.isCreative() && !player.isSpectator()) {
				float progress = state.getDestroyProgress(player, minecraft.level, pos);
				if (progress > 0) {
					int ticks = Math.max(1, (int) Math.ceil(1.0F / progress));
					result.addProperty("breakTicks", ticks);
					result.addProperty("breakSeconds", ticks / 20.0);
				}
			}
		} else if (hit instanceof EntityHitResult entityHit) {
			var entity = entityHit.getEntity();
			result.addProperty("type", "entity");
			result.addProperty("entity", BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString());
			result.addProperty("uuid", entity.getUUID().toString());
			if (entity instanceof LivingEntity living) result.addProperty("health", living.getHealth());
		}
		return result;
	}
}
