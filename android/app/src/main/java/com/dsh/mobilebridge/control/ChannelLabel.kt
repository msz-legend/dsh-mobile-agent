package com.dsh.mobilebridge.control

/** 顶栏通道胶囊的短文案：公网/Tailscale/备用公网/局域网四类可靠标签 + 未识别兜底；不再显示“主通道”。 */
object ChannelLabel {
    fun shortLabel(kind: String?): String = when (kind?.trim()?.lowercase()) {
        "primary" -> "公网"
        "tailscale" -> "Tailscale"
        "public-backup" -> "备用公网"
        "lan" -> "局域网"
        else -> "未知通道"
    }

    /** 当前生效 base 在通道列表里找不到时也要显示兜底，不留旧通道文案。 */
    fun forCurrent(channels: List<Channel>, currentBase: String?): String {
        val current = ChannelStore.normalize(currentBase) ?: return "未知通道"
        val hit = channels.firstOrNull { ChannelStore.normalize(it.base) == current } ?: return "未知通道"
        return shortLabel(hit.kind)
    }
}
