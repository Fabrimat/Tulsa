package dev.tulsa.mobile

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

internal const val SAMPLE_RATE = 16_000
private const val FRAME_SAMPLES = SAMPLE_RATE / 10

internal fun roomAudioFrame(samples: ShortArray, count: Int): ByteArray {
    val result = ByteArray(1 + count * 4)
    result[0] = 1
    repeat(count) { index ->
        result[1 + index * 4] = samples[index].toByte()
        result[2 + index * 4] = (samples[index].toInt() shr 8).toByte()
    }
    return result
}

internal sealed interface RoomEvent {
    data object Ready : RoomEvent
    data object Ended : RoomEvent
    data object PillsPaused : RoomEvent
    data class Names(val names: Map<String, String>) : RoomEvent
    data class Turn(val speaker: String, val name: String?, val text: String, val durationMs: Long?) : RoomEvent
    data class Pill(val id: String, val text: String, val action: Boolean) : RoomEvent
    data class Roster(val voices: List<Voice>, val excerpt: String) : RoomEvent
}

internal data class RoomState(
    val ready: Boolean = false,
    val ended: Boolean = false,
    val names: Map<String, String> = emptyMap(),
    val talk: Map<String, Long> = emptyMap(),
    val speaker: String? = null,
    val latest: String = "",
    val pill: RoomEvent.Pill? = null,
    private val roster: List<Voice>? = null,
) {
    fun apply(event: RoomEvent): RoomState = when {
        ended -> this
        event == RoomEvent.Ended -> RoomState(ended = true)
        event == RoomEvent.PillsPaused -> RoomState(ready = ready)
        event == RoomEvent.Ready -> copy(ready = true)
        event is RoomEvent.Roster -> RoomState(
            ready = ready,
            roster = event.voices,
            speaker = event.voices.firstOrNull { it.speaking }?.id,
            latest = event.excerpt,
        )
        roster != null -> this
        event is RoomEvent.Names -> copy(names = event.names)
        event is RoomEvent.Pill -> copy(pill = event)
        event is RoomEvent.Turn -> copy(
            speaker = event.speaker,
            latest = event.text,
            names = if (event.name == null) names else names + (event.speaker to event.name),
            talk = talk + (event.speaker to ((talk[event.speaker] ?: 0) + (event.durationMs ?: 0))),
        )
        else -> this
    }

    fun voices(): List<Voice> {
        roster?.let { return it }
        val total = talk.values.sum()
        return (talk.keys + names.keys).map { id ->
            Voice(id, names[id] ?: id, if (total > 0) ((talk[id] ?: 0) * 100.0 / total).roundToInt() else null,
                speaking = id == speaker)
        }
    }
}

internal fun TulsaServer.live(
    id: String,
    capture: Boolean,
    stop: Flow<Unit>,
    record: suspend (WebSocket, AtomicBoolean) -> Unit = ::sendMicrophone,
): Flow<RoomEvent> = channelFlow {
    val messages = Channel<String>(64)
    val closed = CompletableDeferred<Unit>()
    val peerClosing = AtomicBoolean()
    val handshake = JSONObject().put("type", if (capture) "hello" else "observe")
        .put("meetingId", id).put("token", connection.liveToken)
    if (capture) handshake.put("layout", "room").put("roomRoster", true)
    val request = Request.Builder().url(connection.url.newBuilder().addPathSegment("live").build()).build()
    val socket = http.newWebSocket(request, object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            if (!webSocket.send(handshake.toString())) messages.close(IOException("Could not start room"))
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (messages.trySend(text).isFailure) messages.close(IOException("Room event buffer closed"))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            messages.close(IOException("Room connection lost"))
            closed.complete(Unit)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            peerClosing.set(true)
            webSocket.close(1000, null)
            messages.close()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            messages.close()
            closed.complete(Unit)
        }
    })
    var mic: Job? = null
    var stopJob: Job? = null
    try {
        val firstMessage = withTimeout(10_000) { messages.receiveCatching().getOrNull() }
        if (firstMessage == null) {
            withTimeoutOrNull(1_000) { closed.await() }
            error("Room connection closed before acknowledgement")
        }
        val first = JSONObject(firstMessage)
        val expected = if (capture) "ready" else "room-state"
        check(first.optString("type") == expected && first.optString("meetingId") == id) { "Room unavailable" }
        var rawEventsAllowed = !capture && first.optString("layout") != "room"
        send(RoomEvent.Ready)
        if (rawEventsAllowed) first.optJSONObject("names")?.let { send(RoomEvent.Names(it.stringValues())) }
        if (capture) {
            val recording = launch(Dispatchers.IO) { record(socket, peerClosing) }
            mic = recording
            stopJob = launch {
                stop.firstOrNull() ?: return@launch
                recording.cancelAndJoin()
                if (peerClosing.get()) return@launch
                check(socket.send("""{"type":"stop"}""") || peerClosing.get()) { "Could not stop room" }
                delay(10_000)
                error("Tulsa did not confirm the end of the room")
            }
        }
        for (message in messages) {
            val json = JSONObject(message)
            when (json.getString("type")) {
                "room-roster" -> {
                    rawEventsAllowed = false
                    send(json.roomRoster())
                }
                "pills-paused" -> if (rawEventsAllowed) {
                    rawEventsAllowed = false
                    send(RoomEvent.PillsPaused)
                }
                "names" -> if (rawEventsAllowed) send(RoomEvent.Names(json.getJSONObject("names").stringValues()))
                "utterance" -> if (rawEventsAllowed) send(RoomEvent.Turn(json.getString("speaker"),
                    json.optString("name").takeIf { it.isNotBlank() }, json.getString("text"),
                    json.optLong("durationMs", -1).takeIf { it >= 0 }))
                "pill" -> if (rawEventsAllowed) json.getJSONObject("pill").let {
                    send(RoomEvent.Pill(it.getString("id"), it.getString("text"), it.optString("kind") == "action"))
                }
                "room-ended", "ended" -> {
                    peerClosing.set(true)
                    stopJob?.cancel()
                    mic?.cancel()
                    socket.close(1000, null)
                    send(RoomEvent.Ended)
                    withTimeoutOrNull(1_000) { closed.await() }
                    return@channelFlow
                }
                "error" -> error("Tulsa declined the live session")
            }
        }
        mic?.cancel()
        stopJob?.cancel()
        withTimeoutOrNull(1_000) { closed.await() }
        error("Room connection closed")
    } finally {
        mic?.cancel()
        stopJob?.cancel()
        socket.cancel()
        messages.cancel()
    }
}

private fun JSONObject.stringValues(): Map<String, String> =
    keys().asSequence().associateWith { getString(it) }

private fun JSONObject.roomRoster(): RoomEvent.Roster {
    val snapshot = getJSONArray("voices")
    var excerpt = ""
    val voices = List(snapshot.length()) { index ->
        val voice = snapshot.getJSONObject(index)
        val label = voice.getString("label")
        val matched = voice.optString("state") == "matched"
        if (matched) {
            val latest = voice.optBoolean("latest")
            if (latest) excerpt = voice.optionalText("excerpt").orEmpty()
            val share = voice.optDouble("share").takeIf { it in 0.0..1.0 }
            Voice(label, voice.optionalText("alias") ?: voice.getString("name"),
                share?.let { (it * 100).roundToInt() }, speaking = latest)
        } else {
            Voice(label, label, share = null)
        }
    }
    return RoomEvent.Roster(voices, excerpt)
}

private fun JSONObject.optionalText(key: String): String? =
    if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() }

@SuppressLint("MissingPermission") // The activity requests RECORD_AUDIO before starting a capture.
private suspend fun sendMicrophone(socket: WebSocket, peerClosing: AtomicBoolean) {
    if (peerClosing.get()) return
    val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    check(minimum > 0) { "Room microphone unavailable" }
    val audio = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
        .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build())
        .setBufferSizeInBytes(maxOf(minimum, FRAME_SAMPLES * 4)).build()
    try {
        check(audio.state == AudioRecord.STATE_INITIALIZED)
        audio.startRecording()
        check(audio.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        val frame = ShortArray(FRAME_SAMPLES)
        while (currentCoroutineContext().isActive && !peerClosing.get()) {
            val count = audio.read(frame, 0, frame.size, AudioRecord.READ_BLOCKING)
            check(count > 0) { "Microphone stopped" }
            currentCoroutineContext().ensureActive()
            if (peerClosing.get()) break
            val sent = socket.queueSize() < 64_000 && socket.send(roomAudioFrame(frame, count).toByteString())
            check(sent || peerClosing.get()) {
                "Room connection cannot keep up"
            }
        }
    } finally {
        try {
            if (audio.recordingState == AudioRecord.RECORDSTATE_RECORDING) audio.stop()
        } finally {
            audio.release()
        }
    }
}
