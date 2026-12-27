package dev.mchd.bridge;

import com.google.gson.JsonObject;
import java.io.IOException;
import java.lang.StackWalker.StackFrame;
import java.lang.invoke.MethodType;
import java.net.JarURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.transformer.meta.MixinMerged;

final class DrawSource {
    private static final StackWalker WALKER = StackWalker.getInstance(StackWalker.Option.RETAIN_CLASS_REFERENCE);
    private static final ClassValue<Map<String, String>> MIXINS = new ClassValue<>() {
        @Override protected Map<String, String> computeValue(Class<?> type) {
            Map<String, String> merged = new HashMap<>();
            try {
                for (var method : type.getDeclaredMethods()) {
                    var annotation = method.getAnnotation(MixinMerged.class);
                    if (annotation == null) continue;
                    var desc = MethodType.methodType(method.getReturnType(), method.getParameterTypes());
                    merged.put(method.getName() + desc.descriptorString(), annotation.mixin());
                }
            } catch (LinkageError | TypeNotPresentException ignored) {
                // Optional mod dependencies can prevent reflective enumeration.
            }
            return merged;
        }
    };

    private static final class Names {
        static final Map<String, String> TABLE = load();

        private static Map<String, String> load() {
            Path file = Minecraft.getInstance().gameDirectory.toPath().resolve("mchd-trace.tiny");
            if (!Files.isRegularFile(file)) return Map.of();
            Map<String, String> names = new HashMap<>();
            try (var input = Files.newBufferedReader(file)) {
                var columns = java.util.Arrays.asList(input.readLine().split("\t"));
                int runtime = columns.indexOf("intermediary"), named = columns.indexOf("named");
                if (runtime < 3 || named < 3) return Map.of();
                String owner = "";
                for (String line; (line = input.readLine()) != null;) {
                    if (line.startsWith("c\t")) {
                        var parts = line.split("\t", -1);
                        owner = parts[runtime - 2].replace('/', '.');
                        names.put(owner, parts[named - 2].replace('/', '.'));
                    } else if (line.startsWith("\tm\t")) {
                        var parts = line.split("\t", -1);
                        if (parts[runtime].startsWith("method_") && !parts[named].isEmpty()) {
                            names.put(owner + '.' + parts[runtime], parts[named]);
                        }
                    }
                }
            } catch (IOException | RuntimeException error) {
                MchdBridge.LOGGER.warn("Cannot read GUI mappings", error);
                return Map.of();
            }
            return names;
        }
    }

    static void describe(JsonObject draw, Class<?> graphics, Map<Path, String> origins) {
        WALKER.walk(stream -> {
            var frames = stream.limit(40).iterator();
            boolean first = true;
            while (frames.hasNext()) {
                StackFrame frame = frames.next();
                Class<?> type = frame.getDeclaringClass();
                if (type == DrawSource.class || type == GuiTrace.class || type == graphics && frame.getMethodName().contains("mchd")) continue;
                String mixin = MIXINS.get(type).get(frame.getMethodName() + frame.getDescriptor());
                if (mixin != null && mixin.startsWith("dev.mchd.")) continue;
                if (type == graphics && mixin == null) continue;
                if (first) {
                    String source = frame.getClassName(), method = frame.getMethodName();
                    if (source.startsWith("net.minecraft.class_")) {
                        draw.addProperty("runtimeClass", source);
                        draw.addProperty("runtimeMethod", method);
                        method = Names.TABLE.getOrDefault(source + '.' + method, method);
                        source = Names.TABLE.getOrDefault(source, source);
                    }
                    draw.addProperty("source", source);
                    draw.addProperty("method", method);
                    draw.addProperty("line", frame.getLineNumber());
                    var code = type.getProtectionDomain().getCodeSource();
                    String mod = identify(draw, code == null ? null : code.getLocation(), origins);
                    if (mod == null) mod = type.getModule().getName();
                    if (mod == null && source.startsWith("net.minecraft.")) mod = "minecraft";
                    if (mod != null) draw.addProperty("mod", mod);
                    first = false;
                }
                if (mixin == null) continue;
                draw.addProperty("mixin", mixin);
                draw.addProperty("handler", frame.getMethodName());
                draw.addProperty("targetClass", frame.getClassName());
                String resource = mixin.replace('.', '/') + ".class";
                URL url = type.getClassLoader().getResource(resource);
                String owner = identify(draw, url, origins);
                if (owner != null) draw.addProperty("mixinMod", owner);
                break;
            }
            return null;
        });
    }

    private static String identify(JsonObject draw, URL location, Map<Path, String> origins) {
        if (location == null) return null;
        try {
            if (location.getProtocol().equals("jar") && location.openConnection() instanceof JarURLConnection jar) {
                location = jar.getJarFileURL();
            }
            String path = location.getPath();
            draw.addProperty(draw.has("mixin") ? "mixinArtifact" : "artifact", path.substring(path.lastIndexOf('/') + 1));
            if (location.getProtocol().equals("file")) return origins.get(Path.of(location.toURI()).normalize());
        } catch (IOException | java.net.URISyntaxException | IllegalArgumentException ignored) {
            // A loader may expose classes via a non-file URL.
        }
        return null;
    }
}
