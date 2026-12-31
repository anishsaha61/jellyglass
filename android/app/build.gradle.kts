import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Set by CI from repository secrets. Without them the build gets the debug key and its own
// application id, so it can never block a properly signed install.
val keystore = System.getenv("ANDROID_KEYSTORE_FILE")?.takeIf { it.isNotBlank() }

android {
    namespace = "me.anishsaha.jellyglass"
    compileSdk = 36
    ndkVersion = System.getenv("ANDROID_NDK_VERSION") ?: "28.2.13676358"

    defaultConfig {
        applicationId = "me.anishsaha.jellyglass"
        minSdk = 26
        targetSdk = 36
        versionCode = (System.getenv("VERSION_CODE") ?: "1").toInt()
        // CI: X.Y.Z from the tag android-vX.Y.Z, otherwise 0.0.0-dev.N (ci/release.sh).
        versionName = System.getenv("VERSION_NAME") ?: "0.0.0-dev.$versionCode"
        // Only for ci/update.sh: a server to ask for releases instead of GitHub. Empty in every published APK.
        resValue("string", "test_releases", System.getenv("TEST_RELEASES") ?: "")
        // Also for that test: do not try to update without Android's question.
        resValue("bool", "test_always_ask", (System.getenv("TEST_ALWAYS_ASK") == "yes").toString())
        // The native libraries are built by build-native.sh, not by Gradle.
        ndk { abiFilters += (System.getenv("ABIS") ?: "arm64-v8a").split(",") }
    }
    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            // Small Kotlin code that is reached through JNI: shrinking risks more than it saves.
            isMinifyEnabled = false
            if (keystore != null) {
                signingConfig = signingConfigs.getByName("release")
            } else {
                signingConfig = signingConfigs.getByName("debug")
                applicationIdSuffix = ".debug"
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    lint { abortOnError = true }
}

kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_17 } }

// The two halves of the TLS verifier must have the same version.
val verifierVersion = rootProject.file("Cargo.lock").readLines().let { lines ->
    lines[lines.indexOf("name = \"rustls-platform-verifier-android\"") + 1].substringAfter('"').substringBefore('"')
}

dependencies {
    val media3 = "1.8.0"
    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-hls:$media3")
    implementation("androidx.media3:media3-ui:$media3")
    implementation("androidx.activity:activity:1.10.1")
    implementation("androidx.core:core:1.16.0")
    implementation("org.rustls:rustls-platform-verifier:$verifierVersion")
}
