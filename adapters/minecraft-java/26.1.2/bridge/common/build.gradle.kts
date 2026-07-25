architectury {
	common("fabric", "neoforge") {
		platformPackage("neoforge", "forge")
	}
}

val sharedBridge = rootProject.file("../../26.2/bridge/common/src/main/java/dev/mchd/bridge")

tasks.compileJava {
	source(fileTree(sharedBridge) {
		exclude("MinecraftAccess.java")
	})
}

dependencies {
	add("implementation", libs.fabric.loader)
}
