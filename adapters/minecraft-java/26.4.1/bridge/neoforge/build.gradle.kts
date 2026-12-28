import org.gradle.api.component.AdhocComponentWithVariants

plugins {
	alias(libs.plugins.shadow)
}

architectury {
	platformSetupLoomIde()
	neoForge()
}

val common by configurations.creating
val shadowCommon by configurations.creating

repositories {
	maven("https://maven.neoforged.net/releases/")
}

configurations.named("compileClasspath") {
	extendsFrom(common)
}
configurations.named("runtimeClasspath") {
	extendsFrom(common)
}
configurations.named("developmentNeoForge") {
	extendsFrom(common)
}

dependencies {
	"neoForge"(libs.neoforge)
	common(project(path = ":common")) {
		isTransitive = false
	}
	// No platform calls or remapping are needed. Architectury's NeoForge
	// transformer cannot read the Java 27 entries in the 26.3 classpath.
	shadowCommon(project(path = ":common", configuration = "runtimeElements")) {
		isTransitive = false
	}
}

tasks.jar {
	archiveClassifier.set("raw")
}

tasks.shadowJar {
	configurations = listOf(shadowCommon)
	archiveClassifier.set("")
	destinationDirectory.set(rootProject.layout.buildDirectory.dir("libs"))
	exclude("architectury.common.json")
}

tasks.assemble {
	dependsOn(tasks.shadowJar)
}

components.getByName<AdhocComponentWithVariants>("java") {
	withVariantsFromConfiguration(configurations["shadowRuntimeElements"]) {
		skip()
	}
}
