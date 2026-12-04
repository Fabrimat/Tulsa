// SPDX-License-Identifier: Apache-2.0
plugins {
    id("com.android.application") version "8.13.2"
    id("org.jetbrains.kotlin.android") version "2.3.0"
    id("org.jetbrains.kotlin.plugin.compose") version "2.3.0"
    id("app.cash.paparazzi") version "2.0.0-alpha05"
}
val glyphEnabled = providers.gradleProperty("tulsa.glyph").orNull == "true"

if (glyphEnabled) {
    // Keep local SDK builds separate from the APK path uploaded by CI.
    layout.buildDirectory.set(layout.projectDirectory.dir("build/glyph"))
}

android {
    namespace = "dev.tulsa.mobile"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = "dev.tulsa.mobile"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }
    sourceSets.named("main") {
        java.srcDir(if (glyphEnabled) "src/glyph/java" else "src/noGlyph/java")
    }
    if (glyphEnabled) {
        val glyphManifest = "src/glyph/AndroidManifest.xml"
        sourceSets.named("debug") { manifest.srcFile(glyphManifest) }
        sourceSets.named("release") { manifest.srcFile(glyphManifest) }
        defaultConfig.manifestPlaceholders["nothingKey"] = "unkeyed"
        buildTypes.named("debug") { manifestPlaceholders["nothingKey"] = "test" }
    }
    buildFeatures { compose = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
}
kotlin { jvmToolchain(21) }

if (glyphEnabled) {
    val fetchGlyphSdk = tasks.register<Exec>("fetchGlyphSdk") {
        workingDir(rootProject.projectDir)
        commandLine("bash", "fetch-glyph-sdk.sh")
    }
    // The script checks the pinned checksum even when the AAR is already cached.
    val glyphSdk = files(rootProject.file(".gradle/vendor/glyph-matrix-sdk-2.0.aar"))
        .builtBy(fetchGlyphSdk)
    dependencies.add("implementation", glyphSdk)
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.01.01"))
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.json:json:20250517")
}
