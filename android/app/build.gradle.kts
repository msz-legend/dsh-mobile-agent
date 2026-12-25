// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing: read from local.properties (gitignored), never commit the keystore.
// Expected keys: release.keystore.file / release.keystore.password / release.key.alias / release.key.password
val localProps =
    Properties().apply {
        val f = rootProject.file("local.properties")
        if (f.exists()) f.inputStream().use { load(it) }
    }

android {
    namespace = "com.dsh.mobilebridge"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.dsh.mobilebridge"
        minSdk = 29
        targetSdk = 35
        versionCode = 22
        versionName = "0.8.16"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("release") {
            val ksPath = localProps.getProperty("release.keystore.file")
            if (!ksPath.isNullOrBlank()) {
                storeFile = file(ksPath)
                storePassword = localProps.getProperty("release.keystore.password")
                keyAlias = localProps.getProperty("release.key.alias")
                keyPassword = localProps.getProperty("release.key.password")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            if (!localProps.getProperty("release.keystore.file").isNullOrBlank()) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        viewBinding = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    // Lint vital check pulls lint-gradle which is not needed for producing the APK.
    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}


// ---------------------------------------------------------------------------
// shell-daemon 部署件（A1/A2）
//
// 两个必须做对的事实：
// 1) app_process 只能从 jar 里加载 **dex**，不能加载 .class（直接 push class jar 会 SIGABRT）；
// 2) app_process 没有 Kotlin 运行时，所以 kotlin-stdlib 也要一起 dex 进去。
// 因此链路是：compileDebugKotlin → classes jar → d8（带 android.jar 作 lib，--min-api 29）→ dex jar。
// 产物：android/app/build/outputs/shell-daemon/dsh-shell-daemon.jar（单文件，网关 push 它就够）
// ---------------------------------------------------------------------------
val shellDaemonClassesJar by tasks.registering(Jar::class) {
    group = "build"
    description = "Stage the shell-daemon classes (pre-dex)."
    dependsOn("compileDebugKotlin")
    archiveFileName.set("shell-daemon-classes.jar")
    destinationDirectory.set(layout.buildDirectory.dir("intermediates/shell-daemon"))
    from(layout.buildDirectory.dir("tmp/kotlin-classes/debug")) {
        include("com/dsh/mobilebridge/shelldaemon/**")
    }
}

val shellDaemonDex by tasks.registering(Exec::class) {
    group = "build"
    description = "Dex the shell-daemon classes together with kotlin-stdlib for app_process."
    dependsOn(shellDaemonClassesJar)

    val dexDir = layout.buildDirectory.dir("intermediates/shell-daemon/dex")
    val buildTools =
        file(android.sdkDirectory)
            .resolve("build-tools")
            .listFiles()
            ?.filter { it.isDirectory }
            ?.maxByOrNull { it.name }
            ?: error("Android build-tools not found under ${android.sdkDirectory}")
    val d8 = buildTools.resolve(if (System.getProperty("os.name").startsWith("Windows")) "d8.bat" else "d8")
    val androidJar = file(android.sdkDirectory).resolve("platforms/android-35/android.jar")
    val stdlib = configurations.getByName("debugRuntimeClasspath")
        .filter { it.name.startsWith("kotlin-stdlib-") && it.extension == "jar" }

    inputs.file(shellDaemonClassesJar.flatMap { it.archiveFile })
    outputs.dir(dexDir)
    doFirst {
        val dir = dexDir.get().asFile
        dir.deleteRecursively()
        dir.mkdirs()
        commandLine(
            d8.absolutePath,
            "--release",
            "--min-api", "29",
            "--lib", androidJar.absolutePath,
            "--output", dir.absolutePath,
            shellDaemonClassesJar.get().archiveFile.get().asFile.absolutePath,
            *stdlib.map { it.absolutePath }.toTypedArray(),
        )
    }
}

val shellDaemonJar by tasks.registering(Jar::class) {
    group = "build"
    description = "Package the dexed shell daemon as the single file the gateway pushes to the device."
    dependsOn(shellDaemonDex)
    archiveFileName.set("dsh-shell-daemon.jar")
    destinationDirectory.set(layout.buildDirectory.dir("outputs/shell-daemon"))
    from(layout.buildDirectory.dir("intermediates/shell-daemon/dex"))
}
dependencies {
    // AndroidX Core
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("com.google.android.material:material:1.11.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.activity:activity-ktx:1.8.2")
    implementation("androidx.fragment:fragment-ktx:1.6.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.7.0")

    // OkHttp WebSocket client
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // 无线调试自配对（App 自启 shell daemon）：libadb-android 走 ADB 的 SPAKE2 + TLS 协商
    implementation("com.github.MuntashirAkon:libadb-android:3.1.1")
    // libadb 在 Android 9+ 上要求 Conscrypt（TLS 1.3 / X25519）
    implementation("org.conscrypt:conscrypt-android:2.5.3")
    // bcprov 是 libadb 的硬依赖（PairingAuthCtx 用它做 SHA256/AES-GCM/HKDF 原语），不能去掉。
    // 用 jdk15to18 变体：jdk18on 是多版本 jar（module-info 为 Java 21 字节码），
    // 会被 AGP 的 Jetifier 拒绝（Unsupported class file major version 65）。
    implementation("org.bouncycastle:bcprov-jdk15to18:1.78.1")
    // 注意：不要加 bcpkix。自签名证书改用 X509SelfSigner（纯 JDK 手写 DER）：
    // bcpkix 的 JcaContentSignerBuilder 静态初始化引用 org.bouncycastle.asn1.edec.EdECObjectIdentifiers，
    // 而 Android boot classpath 自带的精简版 BC 会遮蔽 APK 版本，该类在 ColorOS/Android 17 上
    // 直接 NoClassDefFoundError（实测），导致证书生成失败、TLS 配对必然失败。

    // WebView 预热 / Profile 预取（冷启动优化）
    implementation("androidx.webkit:webkit:1.13.0")

    // Security - EncryptedSharedPreferences
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // QR 扫码配对（一次性连接码）
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    // Coroutines
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.7.3")

    // Kotlin unit tests (Task 1/3/4/6/9 capability architecture)
    testImplementation(kotlin("test"))
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.7.3")
    // JVM 单测里 android.jar 的 org.json 是空壳（方法返回默认值），
    // 会话缓存/RPC 解析这类纯 JSON 逻辑必须用真实实现才能被验证。
    testImplementation("org.json:json:20240303")

    // 实测辅助（BaseOverrideTool）：真机临时改写 publicBase 指向 mock 服务器，测完还原。
    androidTestImplementation("androidx.test:core:1.5.0")
    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    androidTestImplementation("androidx.test:runner:1.5.2")
}
