# SPDX-License-Identifier: Apache-2.0
# ShadowAuto shell-daemon 一键验收。
# Windows：默认用 gradlew.bat；检测到 sh（Git Bash / WSL）时用 ./gradlew。
# 其它平台直接使用 ./gradlew。

.DEFAULT_GOAL := help

GRADLE_TESTS := com.dsh.mobilebridge.shelldaemon.*

ifneq ($(OS),Windows_NT)
GRADLEW := ./gradlew
else
ifneq (,$(or $(findstring /sh,$(SHELL)),$(findstring sh.exe,$(SHELL))))
GRADLEW := ./gradlew
else
GRADLEW := ./gradlew.bat
endif
endif

.PHONY: verify test-daemon test-protocol test-shell-daemon ac-table help

## verify：跑 Kotlin 单测 + Node 协议测试，并打印 AC 覆盖对照表。
verify: test-daemon test-protocol test-shell-daemon ac-table

## test-daemon：只跑 shelldaemon 包的 JVM 单测（离线模式）。
test-daemon:
	cd android && $(GRADLEW) --offline :app:testDebugUnitTest --tests "$(GRADLE_TESTS)" --console=plain

## test-protocol：只跑跨语言长度前缀/错误信封契约测试。
test-protocol:
	node --test test/shell-daemon-protocol.test.mjs

## test-shell-daemon：只跑 PC 侧生命周期模块（lib/shell-daemon.js）的单测。
test-shell-daemon:
	node --test test/shell-daemon.test.mjs

## ac-table：只打印 AC 到测试文件的对照表。
ac-table:
	@echo ShadowAuto shell-daemon AC 覆盖:
	@echo S1 AC1.1-1.3 JSON-RPC 启动/协议协商/错误信封:
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/ShellDaemonServerTest.kt
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/JsonRpcProtocolTest.kt
	@echo S2 AC2.1-2.3 虚拟屏创建/降级/查询:
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/VirtualDisplayManagerTest.kt
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/PngSizeTest.kt
	@echo S3 AC3.1-3.5 注入/文本/按键/截屏/统一错误:
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/InputInjectorTest.kt
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/GestureMathTest.kt
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/KeyMappingTest.kt
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/TextInjectionTest.kt
	@echo   android/app/src/test/java/com/dsh/mobilebridge/shelldaemon/ScreenServiceTest.kt
	@echo 跨语言线格式:
	@echo   test/shell-daemon-protocol.test.mjs
	@echo PC 侧生命周期 lib/shell-daemon.js:
	@echo   test/shell-daemon.test.mjs

## help：列出可用 target。
help:
	@echo ShadowAuto shell-daemon Makefile
	@echo   make verify        跑单测 + 协议测试 + 打印 AC 覆盖表
	@echo   make test-daemon   只跑 shelldaemon 包 JVM 单测
	@echo   make test-protocol 只跑 Node 协议契约测试
	@echo   make test-shell-daemon 只跑 PC 侧生命周期单测
	@echo   make ac-table      只打印 AC 覆盖对照表
	@echo   make help          显示本帮助
