package dev.tulsa.mobile

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DemoSourceTest {
    @Test fun approvesOnlyTheChosenAction() = runBlocking {
        val source = DemoSource()
        source.approve("orbit", "review")
        assertFalse(source.meetings().first { it.id == "handoff" }.actions.first().approved)
        source.approve("handoff", "review")
        assertTrue(source.meetings().first { it.id == "handoff" }.actions.first().approved)
    }
}
