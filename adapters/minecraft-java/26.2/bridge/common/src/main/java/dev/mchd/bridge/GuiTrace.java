package dev.mchd.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.BiPredicate;
import net.minecraft.client.Minecraft;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.util.FormattedCharSequence;
import net.minecraft.world.item.ItemStack;

/** One client-thread extraction pass. No stack walking or geometry work while idle. */
public final class GuiTrace {
    private static GuiTrace pending, current, extracted;
    private static long sequence;
    private final boolean screenshot;
    private static java.util.Map<java.nio.file.Path, String> origins = java.util.Map.of();

    public static void fabricOrigins(java.util.function.Supplier<java.util.Map<java.nio.file.Path, String>> loader) {
        origins = loader.get();
    }
    private final CompletableFuture<JsonElement> result;
    private final JsonObject filter;
    private final JsonArray draws = new JsonArray(), overlaps = new JsonArray();
    private final int width, height;
    private int matches, clipped, outside, scaled, intersections, layered;
    private final JsonArray contentOverlaps = new JsonArray();

    private GuiTrace(JsonObject filter, CompletableFuture<JsonElement> result) {
        this.filter = filter;
        screenshot = filter.has("screenshot") && filter.remove("screenshot").getAsBoolean();
        this.result = result.orTimeout(15, TimeUnit.SECONDS);
        var window = Minecraft.getInstance().getWindow();
        width = window.getGuiScaledWidth();
        height = window.getGuiScaledHeight();
    }

    static void request(JsonObject params, CompletableFuture<JsonElement> result) {
        if (pending != null && !pending.result.isDone()) throw new BridgeRpcException(-32012, "GUI trace already pending");
        for (var entry : params.entrySet()) {
            if (!List.of("kind", "text", "contains", "item", "texture", "source", "method", "mod", "color", "count", "shadow", "screenshot", "mixin", "mixinMod", "handler").contains(entry.getKey())
                    || !entry.getValue().isJsonPrimitive()) throw new BridgeRpcException(-32602, "Invalid GUI selector: " + entry.getKey());
        }
        if (params.has("screenshot") && !params.getAsJsonPrimitive("screenshot").isBoolean()) throw new BridgeRpcException(-32602, "screenshot must be boolean");
        pending = new GuiTrace(params.deepCopy(), result);
    }

    public static void begin() {
        if (extracted != null) {
            extracted.result.completeExceptionally(new IllegalStateException("GUI frame was not rendered"));
            extracted = null;
        }
        current = pending != null && !pending.result.isDone() ? pending : null;
    }

    public static boolean active() { return current != null; }

    public static void end() {
        extracted = current;
        current = null;
    }

    public static void rendered() {
        GuiTrace trace = extracted;
        if (trace == null) return;
        extracted = pending = null;
        if (trace.result.isDone()) return;
        JsonObject out = new JsonObject();
        out.addProperty("captureId", ++sequence);
        out.addProperty("width", trace.width);
        out.addProperty("height", trace.height);
        out.addProperty("matches", trace.matches);
        out.addProperty("found", trace.matches > 0);
        out.addProperty("truncated", trace.matches > trace.draws.size());
        out.addProperty("clipped", trace.clipped);
        out.addProperty("outside", trace.outside);
        out.addProperty("scaled", trace.scaled);
        out.addProperty("overlapCount", trace.intersections);
        out.addProperty("textureOverlapCount", trace.layered);
        out.addProperty("contentOverlapCount", trace.intersections - trace.layered);
        out.add("contentOverlaps", trace.contentOverlaps);
        out.add("overlaps", trace.overlaps);
        out.add("draws", trace.draws);
        if (!trace.screenshot) {
            trace.result.complete(out);
            return;
        }
        var capture = new CompletableFuture<JsonElement>();
        capture.whenComplete((value, error) -> {
            if (error != null) trace.result.completeExceptionally(error);
            else {
                out.add("path", value.getAsJsonObject().get("path"));
                trace.result.complete(out);
            }
        });
        try {
            MchdBridge.captureTrace(capture);
        } catch (RuntimeException error) {
            trace.result.completeExceptionally(error);
        }
    }

    public static JsonObject text(String text, int color, boolean shadow) {
        JsonObject draw = new JsonObject();
        draw.addProperty("kind", "text");
        draw.addProperty("text", text);
        draw.addProperty("color", String.format("#%08x", color));
        draw.addProperty("shadow", shadow);
        return draw;
    }

    public static JsonObject text(FormattedCharSequence sequence, int color, boolean shadow) {
        StringBuilder text = new StringBuilder();
        sequence.accept((index, style, code) -> { text.appendCodePoint(code); return true; });
        return text(text.toString(), color, shadow);
    }

    public static JsonObject item(ItemStack stack) {
        JsonObject draw = new JsonObject();
        draw.addProperty("kind", "item");
        draw.addProperty("item", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
        draw.addProperty("count", stack.getCount());
        draw.addProperty("name", stack.getHoverName().getString());
        return draw;
    }

    public static JsonObject texture(Object id, float u0, float u1, float v0, float v1) {
        JsonObject draw = new JsonObject();
        draw.addProperty("kind", "texture");
        draw.addProperty("texture", id.toString());
        draw.addProperty("u0", u0); draw.addProperty("u1", u1);
        draw.addProperty("v0", v0); draw.addProperty("v1", v1);
        return draw;
    }

    private boolean accepts(JsonObject draw) {
        for (var entry : filter.entrySet()) {
            String key = entry.getKey(), expected = entry.getValue().getAsString();
            if (key.equals("contains")) {
                if (!draw.has("text") || !draw.get("text").getAsString().contains(expected)) return false;
            } else if (!draw.has(key) || !draw.get(key).getAsString().equals(expected)) return false;
        }
        return true;
    }

    public static void record(JsonObject draw, Class<?> graphics, BiPredicate<Integer,Integer> inside,
                              int x, int y, int w, int h, float a, float b, float c, float d, float tx, float ty) {
        GuiTrace t = current;
        DrawSource.describe(draw, graphics, origins);
        if (!t.accepts(draw) || ++t.matches > 512) return;
        float px = a*x + c*y + tx, py = b*x + d*y + ty;
        int left = (int)Math.floor(px + Math.min(0,a*w) + Math.min(0,c*h));
        int top = (int)Math.floor(py + Math.min(0,b*w) + Math.min(0,d*h));
        int right = (int)Math.ceil(px + Math.max(0,a*w) + Math.max(0,c*h));
        int bottom = (int)Math.ceil(py + Math.max(0,b*w) + Math.max(0,d*h));
        double sx = Math.hypot(a,b), sy = Math.hypot(c,d);
        boolean scaled = Math.abs(sx - 1) > 0.001 || Math.abs(sy - 1) > 0.001;
        boolean outside = left < 0 || top < 0 || right > t.width || bottom > t.height;
        boolean clipped = !inside.test(left, top) || !inside.test(right - 1, bottom - 1);
        if (outside) t.outside++;
        if (clipped) t.clipped++;
        if (scaled) t.scaled++;
        draw.addProperty("x", left); draw.addProperty("y", top);
        draw.addProperty("width", right-left); draw.addProperty("height", bottom-top);
        draw.addProperty("scaleX", sx); draw.addProperty("scaleY", sy);
        draw.addProperty("outside", outside); draw.addProperty("clipped", clipped);
        for (int i = 0; i < t.draws.size(); i++) {
            JsonObject prev = t.draws.get(i).getAsJsonObject();
            int x0 = prev.get("x").getAsInt(), y0 = prev.get("y").getAsInt();
            if (x0 >= right || y0 >= bottom || x0 + prev.get("width").getAsInt() <= left || y0 + prev.get("height").getAsInt() <= top) continue;
            boolean layer = prev.has("texture") || draw.has("texture");
            t.intersections++;
            if (layer) t.layered++;
            if (t.overlaps.size() < 128 || (!layer && t.contentOverlaps.size() < 128)) {
                JsonArray pair = new JsonArray(); pair.add(i); pair.add(t.draws.size());
                if (t.overlaps.size() < 128) t.overlaps.add(pair);
                if (!layer && t.contentOverlaps.size() < 128) t.contentOverlaps.add(pair);
            }
        }
        t.draws.add(draw);
    }
}
