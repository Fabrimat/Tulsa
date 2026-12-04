package dev.tulsa.mobile

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class MeetingDetailStateTest {
    @Test fun failedDetailRefreshLeavesNoPriorReportVisible() = runBlocking {
        val prior = demoMeetings.first { it.id == "handoff" }
        val refreshed = prior.copy(summary = "", decisions = emptyList(), actions = emptyList(), voices = emptyList())
        val refreshStarted = CompletableDeferred<Unit>()
        val failRefresh = CompletableDeferred<Unit>()
        val source = object : MeetingSource by DemoSource() {
            var nextDetail: suspend () -> Meeting = { prior }
            override suspend fun detail(id: String): Meeting = nextDetail()
        }
        val state = MeetingDetailState()
        state.load(source, prior.id)
        assertEquals(prior, state.meeting)

        source.nextDetail = {
            refreshStarted.complete(Unit)
            failRefresh.await()
            throw IOException("Synthetic detail refresh failure")
        }
        val refresh = async { runCatching { state.load(source, prior.id) } }
        withTimeout(5_000) { refreshStarted.await() }
        assertNull(state.meeting)
        failRefresh.complete(Unit)
        assertTrue(refresh.await().exceptionOrNull() is IOException)
        assertNull(state.meeting)

        source.nextDetail = { refreshed }
        state.load(source, prior.id)
        assertEquals(refreshed, state.meeting)
    }
}
