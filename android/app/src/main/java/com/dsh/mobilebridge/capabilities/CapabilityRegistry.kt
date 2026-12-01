// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

/**
 * Single source of truth for capabilities, indexed by stable id (spec §2).
 * Duplicate ids are rejected so a capability cannot be silently replaced.
 */
class CapabilityRegistry {
    private val byId = LinkedHashMap<String, Capability>()

    /** Register a capability. Throws IllegalArgumentException on duplicate id. */
    @Synchronized
    fun register(capability: Capability) {
        require(!byId.containsKey(capability.id)) {
            "duplicate capability id: ${capability.id}"
        }
        byId[capability.id] = capability
    }

    fun get(id: String): Capability? = byId[id]

    fun ids(): List<String> = byId.keys.toList()

    fun all(): List<Capability> = byId.values.toList()

    @Synchronized
    fun clear() = byId.clear()
}
