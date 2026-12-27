package dev.mchd.bridge;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.lang.ref.WeakReference;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import net.minecraft.client.Minecraft;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Vec3i;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.levelgen.structure.templatesystem.StructurePlaceSettings;
import net.minecraft.world.level.levelgen.structure.templatesystem.StructureTemplate;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

final class WorldCheckpoint {
    private record Pose(Vec3 position, float yaw, float pitch, Vec3 velocity, float health, int food, float saturation) {}
    private record Snapshot(WeakReference<ServerLevel> world, UUID owner, Pose pose, ItemStack[] items,
                            int slot, BlockPos origin, Vec3i size, StructureTemplate template) {}
    private Snapshot saved;

    void handle(Minecraft game, JsonObject params, CompletableFuture<JsonElement> result) {
        var server = game.getSingleplayerServer();
        if (server == null || game.player == null || BridgeRuntime.checkpointScreenOpen(game)) {
            throw new BridgeRpcException(-32012, "Checkpoint requires an open integrated world with no screen");
        }
        UUID id = game.player.getUUID();
        server.execute(() -> {
            try {
                ServerPlayer player = server.getPlayerList().getPlayer(id);
                if (player == null || !player.isAlive() || player.isPassenger() || player.containerMenu != player.inventoryMenu
                        || server.getPlayerList().getPlayers().size() != 1) {
                    throw new IllegalStateException("Checkpoint requires one living, unmounted player with closed inventory");
                }
                ServerLevel level = (ServerLevel) player.level();
                if (params.has("capture")) saved = capture(level, player, params.get("capture").getAsString());
                else restore(level, player);
                JsonObject response = new JsonObject();
                response.addProperty("captured", params.has("capture"));
                result.complete(response);
            } catch (RuntimeException error) {
                result.completeExceptionally(error);
            }
        });
    }

    private static void checkRegion(ServerLevel level, BlockPos origin, Vec3i size) {
        BlockPos end = origin.offset(size).offset(-1, -1, -1);
        if (!level.isInWorldBounds(origin) || !level.isInWorldBounds(end) || !level.hasChunksAt(origin, end)) {
            throw new IllegalArgumentException("Checkpoint region must be within loaded world bounds");
        }
    }

    private static Snapshot capture(ServerLevel level, ServerPlayer player, String scopes) {
        Pose pose = null;
        ItemStack[] items = null;
        BlockPos origin = null;
        Vec3i size = null;
        StructureTemplate template = null;
        for (String scope : scopes.split(",", -1)) {
            if (scope.equals("player")) {
                var food = player.getFoodData();
                pose = new Pose(player.position(), player.getYRot(), player.getXRot(), player.getDeltaMovement(),
                        player.getHealth(), food.getFoodLevel(), food.getSaturationLevel());
            } else if (scope.equals("inventory")) {
                var inventory = player.getInventory();
                items = new ItemStack[inventory.getContainerSize()];
                for (int i = 0; i < items.length; i++) items[i] = inventory.getItem(i).copy();
            } else {
                String[] parts = scope.split(":", -1);
                if (!parts[0].equals("region") || parts.length != 7 || template != null) {
                    throw new IllegalArgumentException("Expected player, inventory or one region:x:y:z:width:height:depth");
                }
                origin = new BlockPos(Integer.parseInt(parts[1]), Integer.parseInt(parts[2]), Integer.parseInt(parts[3]));
                size = new Vec3i(Integer.parseInt(parts[4]), Integer.parseInt(parts[5]), Integer.parseInt(parts[6]));
                for (int n : new int[]{size.getX(), size.getY(), size.getZ()}) {
                    if (n < 1 || n > 16) throw new IllegalArgumentException("Region dimensions must be 1..16");
                }
                checkRegion(level, origin, size);
                template = new StructureTemplate();
                BridgeRuntime.captureRegion(template, level, origin, size);
            }
        }
        return new Snapshot(new WeakReference<>(level), player.getUUID(), pose, items,
                BridgeRuntime.checkpointSlot(player), origin, size, template);
    }

    private void restore(ServerLevel level, ServerPlayer player) {
        Snapshot s = saved;
        if (s == null || s.world.get() != level || !s.owner.equals(player.getUUID())) {
            throw new IllegalStateException("Checkpoint belongs to another world or player");
        }
        if (s.template != null) {
            checkRegion(level, s.origin, s.size);
            BlockPos end = s.origin.offset(s.size);
            var box = new AABB(s.origin.getX(), s.origin.getY(), s.origin.getZ(), end.getX(), end.getY(), end.getZ());
            for (var entity : level.getEntities(player, box, e -> !(e instanceof Player))) entity.discard();
            if (!s.template.placeInWorld(level, s.origin, s.origin, new StructurePlaceSettings().setIgnoreEntities(false)
                    .setKnownShape(true), level.getRandom(), 2 | 16 | 32)) {
                throw new IllegalStateException("Failed to place checkpoint region");
            }
        }
        if (s.items != null) {
            var inventory = player.getInventory();
            for (int i = 0; i < s.items.length; i++) inventory.setItem(i, s.items[i].copy());
            BridgeRuntime.restoreSlot(player, s.slot);
            player.inventoryMenu.broadcastFullState();
        }
        if (s.pose != null) {
            Pose p = s.pose;
            player.connection.teleport(p.position.x, p.position.y, p.position.z, p.yaw, p.pitch);
            player.setDeltaMovement(p.velocity);
            player.setHealth(p.health);
            player.getFoodData().setFoodLevel(p.food);
            player.getFoodData().setSaturation(p.saturation);
        }
    }
}
