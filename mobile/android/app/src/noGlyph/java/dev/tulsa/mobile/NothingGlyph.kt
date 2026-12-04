package dev.tulsa.mobile

import android.content.Context

@Suppress("UNUSED_PARAMETER")
internal class NothingGlyph(context: Context) {
    val supported = false

    fun start() = Unit
    fun stop() = Unit
    fun setEnabled(allowed: Boolean) = Unit
    fun show(signal: GlyphSignal, reportPercent: Int = 0) = Unit
}
