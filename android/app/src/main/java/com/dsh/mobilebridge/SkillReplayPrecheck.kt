// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.accessibilityservice.AccessibilityService
import android.view.accessibility.AccessibilityNodeInfo
import com.dsh.mobilebridge.control.ActionResult
import org.json.JSONArray
import org.json.JSONObject

/**
 * Device-side, execute-time page verification for deterministic skill replay.
 *
 * A host observation is not proof at execution time: approval may take time, and
 * the page may change. The phone therefore recomputes the page signature from
 * the active accessibility window immediately before the first plan step. If
 * identity, screen state, or page signature cannot be established, no step runs.
 */
object SkillReplayPrecheck {
    const val ALGORITHM = "page-signature-v1"
    private const val MAX_NODES = 600
    // Complex list pages (e.g. Sina Mail inbox) exceed 200 class/rid markers on a
    // single screen. A premature marker cap marks the page incomplete and blocks
    // every replay, so mirror getUiTree's higher node budget instead.
    private const val MAX_MARKERS = 600
    // 12 was too shallow for the Sina Mail inbox: nodes at the boundary still
    // have children, which marks the page incomplete. Mirror getUiTree's depth.
    private const val MAX_DEPTH = 20
    private val SCREEN_STATES = setOf("on", "off", "dozing", "unknown")

    data class PageSignature(val fingerprint: String, val complete: Boolean, val nodeCount: Int = 0)

    /** Mirrors lib/demonstration-recorder.js buildPageSignature() exactly. */
    fun fingerprint(classes: Collection<String>, resourceIds: Collection<String>): String {
        val stable = classes.toSortedSet() + resourceIds.map { "rid:$it" }.toSortedSet()
        var h = 2166136261L
        for (marker in stable) {
            for (ch in marker) {
                h = ((h xor ch.code.toLong()) * 16777619L) and 0xffffffffL
            }
            h = ((h xor 0x2cL) * 16777619L) and 0xffffffffL
        }
        return "fp-" + java.lang.Long.toUnsignedString(h, 36)
    }

    /**
     * Build the signature from the same compact tree shape the phone exposes to
     * the recorder: class/resourceId only, bounded depth and node count.
     */
    fun signatureFromTree(root: AccessibilityNodeInfo): PageSignature {
        val markers = mutableListOf<String>()
        var nodes = 0
        var truncated = false

        fun visit(node: AccessibilityNodeInfo, depth: Int) {
            if (truncated || markers.size >= MAX_MARKERS) {
                truncated = true
                return
            }
            nodes++
            if (nodes > MAX_NODES) {
                truncated = true
                return
            }
            val cls = node.className?.toString().orEmpty()
            val rid = node.viewIdResourceName.orEmpty()
            if (cls.isNotEmpty()) markers.add("class:$cls")
            if (rid.isNotEmpty()) markers.add("rid:$rid")
            if (markers.size >= MAX_MARKERS) {
                truncated = true
                return
            }
            if (depth >= MAX_DEPTH) {
                if (node.childCount > 0) truncated = true
                return
            }
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: continue
                visit(child, depth + 1)
            }
        }

        visit(root, 0)
        val classes = markers.filter { it.startsWith("class:") }.map { it.removePrefix("class:") }.toSortedSet()
        val resourceIds = markers.filter { it.startsWith("rid:") }.map { it.removePrefix("rid:") }.toSortedSet()
        return PageSignature(fingerprint(classes, resourceIds), !truncated, nodes)
    }

    /** Bounded rid collector for anchor mode (no full fingerprint needed). */
    private fun collectResourceIds(node: AccessibilityNodeInfo, out: MutableSet<String>, depth: Int) {
        if (out.size >= MAX_NODES || depth > MAX_DEPTH) return
        node.viewIdResourceName?.takeIf { it.isNotBlank() }?.let { out.add(it) }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            collectResourceIds(child, out, depth + 1)
        }
    }

    fun verify(service: AccessibilityService?, verification: JSONObject?): ActionResult {        if (service == null || (service is AccessibilityServiceImpl && !service.isServiceConnected())) {
            return ActionResult.Fail("permission_lost", "Accessibility service unavailable for page verification")
        }
        if (verification == null) {
            return ActionResult.Fail("invalid-verification", "missing plan verification")
        }
        val algorithm = verification.optString("algorithm", "")
        if (algorithm != ALGORITHM) {
            return ActionResult.Fail("unsupported-page-signature", "unsupported page signature algorithm: $algorithm")
        }
        val expectedPackage = verification.optString("expectedPackage", "")
        val expectedFingerprint = verification.optString("expectedFingerprint", "")
        if (expectedPackage.isBlank() || expectedFingerprint.isBlank()) {
            return ActionResult.Fail("invalid-verification", "expectedPackage and expectedFingerprint are required")
        }

        val preconditions = verification.optJSONArray("preconditions") ?: JSONArray()
        for (i in 0 until preconditions.length()) {
            val item = preconditions.optJSONObject(i) ?: return ActionResult.Fail("invalid-verification", "invalid precondition")
            when (item.optString("type", "")) {
                "screen_state" -> {
                    val value = item.optString("value", "")
                    if (value !in SCREEN_STATES) {
                        return ActionResult.Fail("invalid-verification", "invalid screen_state precondition")
                    }
                    val actual = PowerManagerHolder.screenState()
                    if (actual != value) {
                        return ActionResult.Fail("screen-state-mismatch", "screen is $actual, expected $value")
                    }
                }
                "foreground_package" -> {
                    if (item.optString("value", "") != expectedPackage) {
                        return ActionResult.Fail("invalid-verification", "foreground_package conflicts with expectedPackage")
                    }
                }
                else -> return ActionResult.Fail("invalid-verification", "unsupported precondition type")
            }
        }

        val root = service.rootInActiveWindow
            ?: return ActionResult.Fail("permission_lost", "no active accessibility window for page verification")
        val actualPackage = root.packageName?.toString().orEmpty()
        if (actualPackage != expectedPackage) {
            return ActionResult.Fail("expected-package-mismatch", "foreground package is ${actualPackage.ifBlank { "<unknown>" }}, expected $expectedPackage")
        }
        val signature = signatureFromTree(root)
        if (!signature.complete) {
            return ActionResult.Fail("page-incomplete", "active page tree is truncated; refusing replay")
        }
        // anchor: 前缀 = 动态列表页的降级校验（包名已在上面对过）：
        // 只要求 pageSignature.resourceIds 里的锚点都出现在当前树里，不做全页
        // 指纹比对——列表内容（未读数/新邮件/刷新箭头）每次都会变，全页指纹
        // 对这类页面必然漂移。anchor 模式由 host 侧 skill-store 校验必须携带
        // 非空 resourceIds 才能通过，因此不会退化成无校验放行。
        if (expectedFingerprint.startsWith("anchor:")) {
            val anchors = verification.optJSONArray("expectedResourceIds") ?: JSONArray()
            if (anchors.length() == 0) {
                return ActionResult.Fail("invalid-verification", "anchor mode requires expectedResourceIds")
            }
            val present = HashSet<String>()
            collectResourceIds(root, present, 0)
            for (i in 0 until anchors.length()) {
                val rid = anchors.optString(i, "")
                if (rid.isNotBlank() && rid !in present) {
                    return ActionResult.Fail(
                        "page-fingerprint-mismatch",
                        "anchor missing on current page: $rid",
                    )
                }
            }
            return ActionResult.Ok(mapOf(
                "verified" to true,
                "algorithm" to ALGORITHM,
                "packageName" to actualPackage,
                "fingerprint" to expectedFingerprint,
                "mode" to "anchor",
            ))
        }
        if (signature.fingerprint != expectedFingerprint) {
            // Surface the device-computed signature so the host can re-pin a
            // drifted skill without a debug session (see scripts/compute-page-fingerprint.mjs).
            // ActionResult.Fail has no data field, so encode the actual signature
            // in the message itself (parseable: actual=<fp> nodes=<n>).
            return ActionResult.Fail(
                "page-fingerprint-mismatch",
                "page signature changed; refusing replay (actual=${signature.fingerprint} nodes=${signature.nodeCount})",
            )
        }
        return ActionResult.Ok(mapOf(
            "verified" to true,
            "algorithm" to ALGORITHM,
            "packageName" to actualPackage,
            "fingerprint" to signature.fingerprint,
        ))
    }
}
