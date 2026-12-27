package dev.mchd.bridge.fabric;

import dev.mchd.bridge.MchdBridge;
import net.fabricmc.api.ClientModInitializer;

public final class MchdBridgeFabric implements ClientModInitializer {
    @Override
    public void onInitializeClient() {
        dev.mchd.bridge.GuiTrace.fabricOrigins(() -> {
            var origins = new java.util.HashMap<java.nio.file.Path, String>();
            for (var mod : net.fabricmc.loader.api.FabricLoader.getInstance().getAllMods()) {
                var origin = mod.getOrigin();
                if (origin.getKind() == net.fabricmc.loader.api.metadata.ModOrigin.Kind.PATH) {
                    for (var path : origin.getPaths()) origins.put(path.toAbsolutePath().normalize(), mod.getMetadata().getId());
                }
            }
            return origins;
        });
        MchdBridge.start("minecraft-java/1.21.1/fabric");
    }
}
