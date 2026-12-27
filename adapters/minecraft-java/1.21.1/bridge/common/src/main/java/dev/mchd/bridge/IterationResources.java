package dev.mchd.bridge;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import net.minecraft.SharedConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.server.packs.PackType;
import net.minecraft.server.packs.repository.Pack;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;

final class IterationResources {
    private static final String DIRECTORY_NAME = "mchd-iteration";
    private static final String PACK_ID = "file/" + DIRECTORY_NAME;
    private static final Gson GSON = new Gson();

    private IterationResources() {
    }

    static CompletableFuture<Void> reload(Minecraft minecraft) throws IOException {
        Path packDirectory = minecraft.getResourcePackDirectory().resolve(DIRECTORY_NAME);
        boolean present = Files.exists(packDirectory);
        if (present) {
            if (!Files.isDirectory(packDirectory)) {
                throw new IOException("Iteration resource pack path is not a directory");
            }
            writeMetadata(packDirectory);
        }

        var repository = minecraft.getResourcePackRepository();
        repository.reload();
        List<String> selected = new ArrayList<>(repository.getSelectedIds());
        selected.removeIf(PACK_ID::equals);
        if (present) {
            if (!repository.getAvailableIds().contains(PACK_ID)) {
                throw new IOException("Minecraft did not discover the iteration resource pack");
            }
            // Selected packs are ordered from lowest to highest priority.
            selected.add(PACK_ID);
        }
        repository.setSelected(selected);
        persistSelection(minecraft, repository.getSelectedPacks());
        return minecraft.reloadResourcePacks();
    }

    private static void writeMetadata(Path packDirectory) throws IOException {
        JsonObject pack = new JsonObject();
        pack.addProperty("description", "MC Headless Debug iteration resources");
        pack.addProperty(
                "pack_format",
                SharedConstants.getCurrentVersion().getPackVersion(PackType.CLIENT_RESOURCES)
        );
        JsonObject metadata = new JsonObject();
        metadata.add("pack", pack);
        Files.writeString(
                packDirectory.resolve("pack.mcmeta"),
                GSON.toJson(metadata),
                StandardCharsets.UTF_8
        );
    }

    private static void persistSelection(Minecraft minecraft, Iterable<Pack> selectedPacks) {
        minecraft.options.resourcePacks.clear();
        minecraft.options.incompatibleResourcePacks.clear();
        for (Pack pack : selectedPacks) {
            if (pack.isFixedPosition()) continue;
            minecraft.options.resourcePacks.add(pack.getId());
            if (!pack.getCompatibility().isCompatible()) {
                minecraft.options.incompatibleResourcePacks.add(pack.getId());
            }
        }
        minecraft.options.save();
    }
}
