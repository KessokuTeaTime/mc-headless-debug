package dev.mchd.bridge;

import com.google.gson.JsonElement;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

/** Only the requested frame is cleared, after the world and before the GUI pass. */
public final class HudMatte {
    private record Request(boolean white, Runnable readback, CompletableFuture<JsonElement> result) {}
    private static volatile Request pending;
    private static Request drawing;

    private HudMatte() {}

    public static boolean active() {
        Request request = pending;
        return request != null && !request.result.isDone();
    }

    static synchronized void request(String color, Runnable readback, CompletableFuture<JsonElement> result) {
        if (!color.equals("black") && !color.equals("white")) throw new IllegalArgumentException("Invalid GUI matte");
        if (pending != null && !pending.result.isDone()) throw new IllegalStateException("GUI capture already pending");
        pending = new Request(color.equals("white"), readback, result.orTimeout(15, TimeUnit.SECONDS));
    }

    public static void begin(Consumer<Boolean> clear) {
        Request request = pending;
        if (request == null || request.result.isDone() || drawing != null) return;
        try {
            clear.accept(request.white);
            drawing = request;
        } catch (RuntimeException error) {
            request.result.completeExceptionally(error);
        }
    }

    public static void end() {
        Request request = drawing;
        if (request == null) return;
        drawing = null;
        pending = null;
        try {
            request.readback.run();
        } catch (RuntimeException error) {
            request.result.completeExceptionally(error);
        }
    }
}
