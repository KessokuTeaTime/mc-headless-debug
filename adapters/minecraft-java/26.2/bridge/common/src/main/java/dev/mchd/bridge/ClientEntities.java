package dev.mchd.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;

final class ClientEntities {
    private ClientEntities() {}

    // Query the observer's replicated world, not the integrated server's authoritative state.
    static JsonArray inspect(Minecraft minecraft, JsonObject params) {
        if (minecraft.level == null) throw new BridgeRpcException(-32012, "No client world is loaded");
        String filter = params.has("type") ? params.get("type").getAsString() : null;
        JsonArray result = new JsonArray();
        for (Entity entity : minecraft.level.entitiesForRendering()) {
            String type = BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString();
            if (filter != null && !filter.equals(type)) continue;
            JsonObject value = new JsonObject();
            value.addProperty("uuid", entity.getUUID().toString());
            value.addProperty("type", type);
            value.addProperty("x", entity.getX());
            value.addProperty("y", entity.getY());
            value.addProperty("z", entity.getZ());
            if (entity instanceof ItemEntity item) {
                var stack = item.getItem();
                value.addProperty("item", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
                value.addProperty("count", stack.getCount());
            }
            result.add(value);
        }
        return result;
    }
}
