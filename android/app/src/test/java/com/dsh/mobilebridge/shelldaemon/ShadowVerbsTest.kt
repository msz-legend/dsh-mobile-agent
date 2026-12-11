// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** S4 纯逻辑单测：动词表、风险分级、交还/确认真值表。无需 fake 后端，不碰 android.jar。 */
class ShadowVerbsTest {
  @Test
  fun allowedSetIsTheExactFixedContract() {
    assertEquals(
      setOf(
        "display_list",
        "tap",
        "swipe",
        "type",
        "press_key",
        "screenshot",
        "ui_tree",
        "handoff_to_main",
        "status",
      ),
      ShadowVerbs.ALLOWED,
    )
    assertEquals(9, ShadowVerbs.ALLOWED.size)
    // ping 由 RpcHandler 保留做链路保活，不属于虚拟屏动词表。
    assertFalse(ShadowVerbs.isAllowed("ping"))
    assertFalse(ShadowVerbs.isAllowed("nope"))
    assertTrue(ShadowVerbs.isAllowed("handoff_to_main"))
  }

  @Test
  fun revisionIsStable() {
    assertEquals("dsh-shadow-1", ShadowVerbs.REVISION)
    assertEquals("dsh-handoff-1", HandoffPolicy.VERSION)
  }

  @Test
  fun riskClassificationIsExact() {
    assertEquals(Risk.SAFE, ShadowVerbs.riskOf("display_list"))
    assertEquals(Risk.SENSITIVE, ShadowVerbs.riskOf("tap"))
    assertEquals(Risk.SENSITIVE, ShadowVerbs.riskOf("swipe"))
    assertEquals(Risk.SENSITIVE, ShadowVerbs.riskOf("type"))
    assertEquals(Risk.SENSITIVE, ShadowVerbs.riskOf("press_key"))
    assertEquals(Risk.SAFE, ShadowVerbs.riskOf("screenshot"))
    assertEquals(Risk.SAFE, ShadowVerbs.riskOf("ui_tree"))
    assertEquals(Risk.HANDOFF_ONLY, ShadowVerbs.riskOf("handoff_to_main"))
    assertEquals(Risk.SAFE, ShadowVerbs.riskOf("status"))
    assertEquals(ShadowVerbs.ALLOWED.size, ShadowVerbs.riskMap().size)
    assertNull(ShadowVerbs.riskOf("ping"))
  }

  @Test
  fun mustHandBackTruthTable() {
    // 三项状态任一为真都必须交还；OR 语义，不只是"锁屏时"。
    for (secure in listOf(false, true)) {
      for (locked in listOf(false, true)) {
        for (foregroundSensitive in listOf(false, true)) {
          val expected = secure || locked || foregroundSensitive
          assertEquals(
            expected,
            HandoffPolicy.mustHandBack(secure, locked, foregroundSensitive),
            "secure=$secure locked=$locked foreground=$foregroundSensitive",
          )
        }
      }
    }
    assertFalse(HandoffPolicy.mustHandBack(false, false, false))
    assertTrue(HandoffPolicy.mustHandBack(true, false, false))
    assertTrue(HandoffPolicy.mustHandBack(false, true, false))
    assertTrue(HandoffPolicy.mustHandBack(false, false, true))
  }

  @Test
  fun needsConfirmTruthTable() {
    for (risk in Risk.entries) {
      for (first in listOf(false, true)) {
        for (label in listOf(false, true)) {
          val expected = risk == Risk.SENSITIVE && (first || label)
          assertEquals(
            expected,
            HandoffPolicy.needsConfirm(risk, first, label),
            "risk=$risk first=$first label=$label",
          )
        }
      }
    }
    // 默认（无显式 flag）对任何风险都不触发，保证既有 RPC 调用零 false positive。
    assertFalse(HandoffPolicy.needsConfirm(Risk.SENSITIVE, false, false))
    assertTrue(HandoffPolicy.needsConfirm(Risk.SENSITIVE, true, false))
    assertTrue(HandoffPolicy.needsConfirm(Risk.SENSITIVE, false, true))
    assertFalse(HandoffPolicy.needsConfirm(Risk.SAFE, true, true))
    assertFalse(HandoffPolicy.needsConfirm(Risk.HANDOFF_ONLY, true, true))
  }
}
