import java.io.File
import java.io.FileInputStream
import java.util.Properties
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    // START: FlutterFire Configuration
    id("com.google.gms.google-services")
    // END: FlutterFire Configuration
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "com.sourav.playrtdndemo"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "com.sourav.playrtdndemo"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    val keystorePropertiesFile = file("../key.properties")
    val keystoreProperties = Properties()
    val hasKeystoreProperties = keystorePropertiesFile.isFile
    if (hasKeystoreProperties) {
        FileInputStream(keystorePropertiesFile).use { keystoreProperties.load(it) }
    }

    fun resolveKeystoreFile(rawPath: String?): File? {
        val trimmed = rawPath?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return null
        }
        val expanded = if (trimmed.startsWith("~/")) {
            System.getProperty("user.home") + trimmed.substring(1)
        } else {
            trimmed
        }
        val appRelative = file(expanded)
        if (appRelative.isFile) {
            return appRelative
        }
        val androidRootRelative = rootProject.file(expanded)
        return if (androidRootRelative.isFile) androidRootRelative else appRelative
    }

    val requiredSigningKeys = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
    val missingSigningKeys = if (hasKeystoreProperties) {
        requiredSigningKeys.filter { keystoreProperties.getProperty(it).isNullOrBlank() }
    } else {
        requiredSigningKeys
    }
    val resolvedStoreFile = if (hasKeystoreProperties) {
        resolveKeystoreFile(keystoreProperties.getProperty("storeFile"))
    } else {
        null
    }
    val isReleaseSigningReady =
        hasKeystoreProperties &&
        missingSigningKeys.isEmpty() &&
        resolvedStoreFile != null &&
        resolvedStoreFile.isFile

    signingConfigs {
        if (isReleaseSigningReady) {
            create("release") {
                storeFile = resolvedStoreFile
                storePassword = keystoreProperties.getProperty("storePassword").trim()
                keyAlias = keystoreProperties.getProperty("keyAlias").trim()
                keyPassword = keystoreProperties.getProperty("keyPassword").trim()
            }
        }
    }

    buildTypes {
        release {
            if (isReleaseSigningReady) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    gradle.taskGraph.whenReady {
        val isAppReleaseTask = allTasks.any { task ->
            task.project == project && task.name.contains("Release", ignoreCase = true)
        }
        if (isAppReleaseTask) {
            if (!hasKeystoreProperties) {
                throw GradleException(
                    "Release build aborted: missing ${keystorePropertiesFile.absolutePath}. " +
                        "Create app/android/key.properties with storeFile, storePassword, keyAlias, and keyPassword."
                )
            }
            if (missingSigningKeys.isNotEmpty()) {
                throw GradleException(
                    "Release build aborted: app/android/key.properties is missing required key(s): " +
                        missingSigningKeys.joinToString(", ")
                )
            }
            if (resolvedStoreFile == null || !resolvedStoreFile.isFile) {
                throw GradleException(
                    "Release build aborted: release keystore file does not exist at '${resolvedStoreFile?.path ?: ""}'."
                )
            }
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
