architectury {
	common("fabric", "neoforge") {
		platformPackage("neoforge", "forge")
	}
}

val sharedBridge = rootProject.file("../../26.2/bridge/common/src/main/java/dev/mchd/bridge")

tasks.compileJava {
	source(fileTree(sharedBridge) {
		exclude("MinecraftAccess.java")
		exclude("mixin/HudVignetteMixin.java")
		exclude("mixin/EquatorTraceMixin.java")
		exclude("LanPublisher.java")
	})
	source(rootProject.file("../../1.21.1/bridge/common/src/main/java/dev/mchd/bridge/LanPublisher.java"))
}

dependencies {
	add("implementation", libs.fabric.loader)
}
