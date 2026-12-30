architectury {
    common("fabric", "neoforge") {
        platformPackage("neoforge", "forge")
    }
}
val sharedBridge = rootProject.file("../../26.2/bridge/common/src/main/java/dev/mchd/bridge")

sourceSets {
    main {
        java.setSrcDirs(listOf("src/main/java"))
    }
}

tasks.compileJava {
    source(
        sharedBridge.resolve("AudioLoopback.java"),
        sharedBridge.resolve("AudioProbe.java"),
        sharedBridge.resolve("AudioRecorder.java"),
        sharedBridge.resolve("mixin/AudioLibraryMixin.java"),
        sharedBridge.resolve("mixin/ChannelAccessor.java"),
        sharedBridge.resolve("mixin/SoundEngineAccessor.java"),
        sharedBridge.resolve("mixin/SoundManagerAccessor.java"),
        sharedBridge.resolve("BridgeRpcException.java"),
        sharedBridge.resolve("ClientEntities.java"),
        sharedBridge.resolve("FrameBurst.java"),
        sharedBridge.resolve("FrameTarget.java"),
        sharedBridge.resolve("SlotComponents.java"),
        sharedBridge.resolve("VirtualClock.java"),
        sharedBridge.resolve("SavedWorld.java"),
        sharedBridge.resolve("WorldCheckpoint.java"),
        sharedBridge.resolve("HudMatte.java"),
        sharedBridge.resolve("GuiTrace.java"),
        sharedBridge.resolve("DrawSource.java"),
        sharedBridge.resolve("ExecutionControl.java"),
        sharedBridge.resolve("BridgeServer.java"),
        sharedBridge.resolve("MchdBridge.java")
    )
}

dependencies {
    add("compileOnly", libs.fabric.loader)
    add("compileOnly", "net.fabricmc:sponge-mixin:0.16.5+mixin.0.8.7")
}
