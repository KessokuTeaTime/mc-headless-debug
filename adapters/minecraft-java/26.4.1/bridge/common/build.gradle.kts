architectury { common("fabric") }

sourceSets.main {
    java.srcDir("../../../ports/26.4/common/src/main/java")
    java.source(objects.sourceDirectorySet("base", "base").apply {
        srcDir("../../../26.2/bridge/common/src/main/java")
        exclude("**/AbstractContainerScreenAccessor.java", "**/MouseHandlerInvoker.java", "**/MouseMovement.java", "**/LanPublisher.java", "**/NativeInput.java", "**/BridgeApi.java")
    })
    java.source(objects.sourceDirectorySet("sdl", "sdl").apply {
        srcDir("../../../26.3/bridge/common/src/main/java")
        exclude("**/MouseHandlerInvoker.java")
    })
    resources.srcDir("../../../26.2/bridge/common/src/main/resources")
}

dependencies { add("implementation", libs.fabric.loader) }
