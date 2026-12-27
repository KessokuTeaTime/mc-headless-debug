package dev.mchd.bridge.mixin;

import com.mojang.blaze3d.audio.Library;
import dev.mchd.bridge.AudioLoopback;
import java.nio.IntBuffer;
import org.lwjgl.openal.SOFTHRTF;
import org.lwjgl.system.MemoryStack;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

@Mixin(Library.class)
public abstract class AudioHrtfMixin {
    // 1.21.1 sets directional audio by resetting the device before context creation.
    @Redirect(method = "setHrtf", at = @At(value = "INVOKE", remap = false,
            target = "Lorg/lwjgl/openal/SOFTHRTF;alcResetDeviceSOFT(JLjava/nio/IntBuffer;)Z"))
    private boolean mchd$reset(long device, IntBuffer attributes) {
        if (!AudioLoopback.isDevice(device)) return SOFTHRTF.alcResetDeviceSOFT(device, attributes);
        try (MemoryStack stack = MemoryStack.stackPush()) {
            return SOFTHRTF.alcResetDeviceSOFT(device, AudioLoopback.withFormat(stack, attributes));
        }
    }
}
