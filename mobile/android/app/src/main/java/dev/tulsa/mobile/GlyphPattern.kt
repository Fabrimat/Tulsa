package dev.tulsa.mobile

internal enum class GlyphSignal { Recording, Pill, Action, Report, Speaker }

internal data class GlyphPattern(val zones: IntRange, val durationMs: Long)

internal fun glyphPattern(signal: GlyphSignal, reportPercent: Int = 0): GlyphPattern? = when (signal) {
    GlyphSignal.Recording -> GlyphPattern(5..5, 550)
    GlyphSignal.Pill -> GlyphPattern(0..1, 650)
    GlyphSignal.Action -> GlyphPattern(0..2, 650)
    GlyphSignal.Report -> if (reportPercent in 1..100) {
        GlyphPattern(0..((reportPercent - 1) * 6 / 100), 1_500)
    } else null
    GlyphSignal.Speaker -> GlyphPattern(3..3, 300)
}

internal fun glyphAllowed(enabled: Boolean, dndOff: Boolean, saver: Boolean, batteryPercent: Int?) =
    enabled && dndOff && !saver && batteryPercent != null && batteryPercent >= 20
