package com.dsh.mobilebridge.control

/** 顶栏通道胶囊的短文案（原型 DMB-025）：只有这三类可靠标签 + 未识别/未绑定兜底。 */
object ChannelLabel {
    fun shortLabel(kind: String?): String = when (kind?.trim()?.lowercase()) {
        "primary" -> "主通道"
        "tailscale" -> "Tailscale"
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
