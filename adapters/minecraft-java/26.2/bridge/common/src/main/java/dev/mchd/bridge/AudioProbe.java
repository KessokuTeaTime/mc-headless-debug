package dev.mchd.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.mchd.bridge.mixin.ChannelAccessor;
import dev.mchd.bridge.mixin.SoundEngineAccessor;
import dev.mchd.bridge.mixin.SoundManagerAccessor;
import java.util.concurrent.CompletableFuture;
import java.util.function.Function;
import net.minecraft.client.Minecraft;
import net.minecraft.client.resources.sounds.SoundInstance;
import net.minecraft.sounds.SoundSource;
import org.lwjgl.openal.AL10;
import org.lwjgl.openal.AL11;
import org.lwjgl.openal.ALC10;
import org.lwjgl.openal.ALC11;

final class AudioProbe {
	private AudioProbe() {}

	static void inspect(Minecraft minecraft, Function<SoundInstance, ?> eventId, CompletableFuture<JsonElement> result) {
		var manager = (SoundManagerAccessor) minecraft.getSoundManager();
		var engine = (SoundEngineAccessor) manager.mchd$soundEngine();
		JsonObject audio = new JsonObject();
		JsonObject volumes = new JsonObject();
		for (SoundSource category : SoundSource.values()) {
			volumes.addProperty(category.getName(), minecraft.options.getSoundSourceVolume(category));
		}
		audio.add("volumes", volumes);
		JsonArray sources = new JsonArray();
		audio.add("sources", sources);
		audio.addProperty("loaded", engine.mchd$loaded());
		if (!engine.mchd$loaded()) {
			result.complete(audio);
			return;
		}

		// Snapshot game objects here. Only the sound executor may inspect live channel handles.
		engine.mchd$channels().forEach((instance, handle) -> {
			JsonObject source = new JsonObject();
			source.addProperty("event", eventId.apply(instance).toString());
			source.addProperty("category", instance.getSource().getName());
			source.addProperty("sound", instance.getSound().getLocation().toString());
			source.addProperty("streaming", instance.getSound().shouldStream());
			handle.execute(channel -> {
				int id = ((ChannelAccessor) channel).mchd$source();
				source.addProperty("state", switch (AL10.alGetSourcei(id, AL10.AL_SOURCE_STATE)) {
					case AL10.AL_INITIAL -> "initial";
					case AL10.AL_PLAYING -> "playing";
					case AL10.AL_PAUSED -> "paused";
					case AL10.AL_STOPPED -> "stopped";
					default -> "unknown";
				});
				source.addProperty("gain", AL10.alGetSourcef(id, AL10.AL_GAIN));
				source.addProperty("pitch", AL10.alGetSourcef(id, AL10.AL_PITCH));
				source.addProperty("offsetSeconds", AL10.alGetSourcef(id, AL11.AL_SEC_OFFSET));
				sources.add(source);
			});
		});
		// FIFO barrier: released handles skip their callback, so don't wait for a per-source count.
		engine.mchd$channelAccess().executeOnChannels(ignored -> {
			long device = ALC10.alcGetContextsDevice(ALC10.alcGetCurrentContext());
			String name = ALC10.alcGetString(device, ALC11.ALC_ALL_DEVICES_SPECIFIER);
			audio.addProperty("device", name);
			boolean loopback = AudioLoopback.isDevice(device);
			audio.addProperty("captureEnabled", loopback);
			audio.addProperty("noOutput", loopback || "No Output".equals(name) || "OpenAL Soft on No Output".equals(name));
			audio.addProperty("listenerGain", AL10.alGetListenerf(AL10.AL_GAIN));
			result.complete(audio);
		});
	}
}
