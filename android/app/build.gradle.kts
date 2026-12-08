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
        versionCode = 13
        versionName = "0.8.5"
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
}
