architectury {
	common("fabric")
}

val sharedJava = objects.sourceDirectorySet("sharedJava", "shared 26.2 Java sources").apply {
	srcDir("../../../26.2/bridge/common/src/main/java")
	exclude("dev/mchd/bridge/mixin/MouseHandlerInvoker.java")
	exclude("dev/mchd/bridge/MouseMovement.java")
	exclude("dev/mchd/bridge/LanPublisher.java")
	exclude("dev/mchd/bridge/NativeInput.java")
}

sourceSets.main {
	java.source(sharedJava)
	resources.srcDir("../../../26.2/bridge/common/src/main/resources")
}

dependencies {
	add("implementation", libs.fabric.loader)
}
