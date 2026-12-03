package dev.tulsa.mobile

import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

internal fun demoLive(stop: Flow<Unit>): Flow<RoomEvent> = channelFlow {
    send(RoomEvent.Ready)
    send(RoomEvent.Names(mapOf("ada" to "Ada", "sam" to "Sam", "riley" to "Riley")))
    val rehearsal = launch {
        delay(1_200)
        send(RoomEvent.Turn("ada", "Ada", "Let's try the new room controls.", 2_500))
        delay(3_200)
        send(RoomEvent.Turn("sam", "Sam", "I'll check the preview in both themes.", 2_100))
        delay(1_700)
        send(RoomEvent.Pill("decision", "Keep both themes in the review.", false))
        delay(1_700)
        send(RoomEvent.Pill("preview", "Review the preview in both themes.", true))
        delay(3_200)
        send(RoomEvent.Turn("riley", "Riley", "Let's use the same timeline on both devices.", 2_700))
    }
    stop.first()
    rehearsal.cancel()
    send(RoomEvent.Ended)
}
