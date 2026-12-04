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
    private const val MAX_NODES = 400
    private const val MAX_MARKERS = 200
    private const val MAX_DEPTH = 12
    private val SCREEN_STATES = setOf("on", "off", "dozing", "unknown")

    data class PageSignature(val fingerprint: String, val complete: Boolean)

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
        return PageSignature(fingerprint(classes, resourceIds), !truncated)
    }

    fun verify(service: AccessibilityService?, verification: JSONObject?): ActionResult {
        if (service == null || (service is AccessibilityServiceImpl && !service.isServiceConnected())) {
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
        if (signature.fingerprint != expectedFingerprint) {
            return ActionResult.Fail("page-fingerprint-mismatch", "page signature changed; refusing replay")
        }
        return ActionResult.Ok(mapOf(
            "verified" to true,
            "algorithm" to ALGORITHM,
            "packageName" to actualPackage,
            "fingerprint" to signature.fingerprint,
        ))
    }
}
