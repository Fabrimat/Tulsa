package dev.tulsa.mobile

import org.junit.Assert.*
import org.junit.Test

class GlyphPatternTest {
    @Test fun progressUsesAtMostSixZones() {
        assertNull(glyphPattern(GlyphSignal.Report, 0))
        assertEquals(0..0, glyphPattern(GlyphSignal.Report, 1)?.zones)
        assertEquals(0..2, glyphPattern(GlyphSignal.Report, 50)?.zones)
        assertEquals(0..5, glyphPattern(GlyphSignal.Report, 100)?.zones)
    }

    @Test fun suppressesSignalsWhenPolicyDoesNotAllowLighting() {
        assertTrue(glyphAllowed(true, true, false, 20))
        assertFalse(glyphAllowed(false, true, false, 100))
        assertFalse(glyphAllowed(true, false, false, 100))
        assertFalse(glyphAllowed(true, true, true, 100))
        assertFalse(glyphAllowed(true, true, false, 19))
        assertFalse(glyphAllowed(true, true, false, null))
    }
}
