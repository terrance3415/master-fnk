import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.FileSystemOperations
import javax.inject.Inject

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing comes from env vars or -P gradle properties; nothing secret is committed.
fun signingValue(name: String): String? =
    (findProperty(name) as String?)?.takeIf { it.isNotBlank() } ?: System.getenv(name)?.takeIf { it.isNotBlank() }

val keystorePath = signingValue("MFNK_KEYSTORE_PATH")

android {
    namespace = "com.terrance.masterfnk"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.terrance.masterfnk"
        minSdk = 26
        targetSdk = 36
        versionCode = 2
        versionName = "1.1.0"
    }
    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = signingValue("MFNK_KEYSTORE_PASSWORD")
                keyAlias = signingValue("MFNK_KEY_ALIAS") ?: "upload"
                keyPassword = signingValue("MFNK_KEY_PASSWORD") ?: signingValue("MFNK_KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            if (keystorePath != null) signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    sourceSets.getByName("main").java.srcDir("${rootProject.projectDir}/../kotlin/src")
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
            excludes += "META-INF/versions/**"
        }
    }
}

// ---- Bundle the full web studio (scripts/build_web.mjs -> dist-web) into assets/web ----
val repoRoot: File = rootProject.projectDir.parentFile

val buildWebStudio by tasks.registering(Exec::class) {
    description = "Builds the web studio into dist-web (npm ci on first run)."
    workingDir = repoRoot
    commandLine("sh", "-c", "[ -d node_modules/onnxruntime-web ] || npm ci; node scripts/build_web.mjs")
    inputs.dir(File(repoRoot, "web"))
    inputs.file(File(repoRoot, "scripts/build_web.mjs"))
    inputs.file(File(repoRoot, "package-lock.json"))
    outputs.dir(File(repoRoot, "dist-web"))
    // -PskipWebBuild reuses an existing dist-web (e.g. built by an earlier CI step).
    onlyIf { !project.hasProperty("skipWebBuild") }
}

abstract class SyncWebStudio : DefaultTask() {
    @get:InputDirectory
    abstract val distDir: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val fs: FileSystemOperations

    @TaskAction
    fun sync() {
        val index = distDir.get().file("index.html").asFile
        check(index.exists()) { "dist-web/index.html is missing; run node scripts/build_web.mjs" }
        fs.sync {
            from(distDir)
            into(outputDir.dir("web"))
            exclude("sw.js", ".nojekyll")
        }
    }
}

val syncWebStudio by tasks.registering(SyncWebStudio::class) {
    dependsOn(buildWebStudio)
    distDir.set(File(repoRoot, "dist-web"))
    outputDir.set(layout.buildDirectory.dir("generated/webStudio"))
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(syncWebStudio, SyncWebStudio::outputDir)
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("org.bouncycastle:bcprov-jdk18on:1.80")
}
