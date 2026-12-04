package dev.tulsa.mobile

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

class TransportTest {
    private val token = "synthetic-token-only"

    @Test fun configuredConnectionsRequireHttpsEvenOnSharedIpv4Space() {
        assertNull(Connection.create("http://100.64.0.1:8787", token, token))
        assertNotNull(Connection.create("https://tulsa.example", token, token))
        assertNull(Connection.create("http://100.63.0.1", token, token))
        assertNull(Connection.create("http://100.128.0.1", token, token))
        assertNull(Connection.create("http://tulsa.example", token, token))
        assertNull(Connection.create("https://tulsa.example?bearer=test", token, token))
        assertNull(Connection.create("https://a@tulsa.example", token, token))
    }

    @Test fun pcmUsesLittleEndianRoomChannelWithSilentRight() {
        val samples = shortArrayOf(0x1234, -2, 0)
        assertArrayEquals(byteArrayOf(1, 0x34, 0x12, 0, 0, -2, -1, 0, 0), roomAudioFrame(samples, 2))
    }

    @Test fun meetingReadsUseBearerAndDecodeReport() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"meeting":{"id":"m","title":"Synthetic review",
                "status":"reported","occurredAt":"2026-01-01T10:00:00Z","settings":{"cloudProcessing":false}},
                "report":{"summary":"Sample summary","decisions":[{"text":"Use a fixture"}]},
                "actionItems":[{"id":"a","text":"Review","status":"proposed"}],
                "participation":{"speakers":[{"speaker":"S1","share":0.55}]}}"""))
            val source = TulsaServer(Connection(server.url("/"), token, token))
            val meeting = source.detail("m")
            assertEquals("Sample summary", meeting.summary)
            assertEquals(listOf("Use a fixture"), meeting.decisions)
            assertEquals(55, meeting.voices.single().share)
            assertFalse(meeting.actions.single().approved)
            val request = server.takeRequest(3, TimeUnit.SECONDS)!!
            assertEquals("/meetings/m", request.path)
            assertEquals("Bearer $token", request.getHeader("Authorization"))
        }
    }

    @Test fun observerSendsTokenInFirstMessageAndReadsRoomEvents() = runBlocking {
        MockWebServer().use { server ->
            val serverClosed = CompletableFuture<Int>()
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = Unit
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    serverClosed.complete(code)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val hello = JSONObject(text)
                    if (hello.optString("type") == "observe" && hello.optString("token") == token) {
                        webSocket.send("""{"type":"room-state","meetingId":"m","names":{"S1":"Ada"}}""")
                        webSocket.send("""{"type":"utterance","speaker":"S1","text":"Synthetic turn","at":3000,"durationMs":150000}""")
                        webSocket.send("""{"type":"ended"}""")
                    } else webSocket.close(1008, "Unexpected handshake")
                }
            }))
            val source = TulsaServer(Connection(server.url("/"), token, token))
            val events = source.live("m", false, emptyFlow()).toList()
            val handshake = server.takeRequest(3, TimeUnit.SECONDS)!!
            assertEquals("/live", handshake.path)
            assertNull(handshake.getHeader("Authorization"))
            assertNull(handshake.getHeader("Origin"))
            val state = events.dropLast(1).fold(RoomState(), RoomState::apply)
            assertEquals("Ada", state.voices().single().name)
            assertEquals(100, state.voices().single().share)
            assertEquals(150_000L, state.talk["S1"])
            assertEquals("Synthetic turn", state.latest)
            assertEquals(RoomState(ended = true), state.apply(events.last()))
            assertEquals(1000, serverClosed.get(3, TimeUnit.SECONDS))
        }
    }

    @Test fun roomObserverReplacesFilteredSnapshotsAndClearsStateWhenRoomEnds() = runBlocking {
        MockWebServer().use { server ->
            val handshake = CompletableDeferred<JSONObject>()
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    handshake.complete(JSONObject(text))
                    webSocket.send("""{"type":"room-state","meetingId":"m","layout":"room","names":{},"onCamera":[]}""")
                    webSocket.send("""{"type":"names","names":{"raw":"Raw name"}}""")
                    webSocket.send("""{"type":"room-roster","voices":[
                        {"label":"Voice 1","state":"matched","name":"Ada","alias":"A","share":0.65,"latest":true,"excerpt":"Synthetic turn"},
                        {"label":"Voice 2","state":"matched","name":"Sam","share":0.35,"latest":false},
                        {"label":"Voice 3","state":"unverified"}]}""")
                    webSocket.send("""{"type":"room-roster","privacyRevision":"next","voices":[
                        {"label":"Voice 1","state":"excluded","name":"Ada","share":0.65,"latest":true,"excerpt":"Ignore these fields"},
                        {"label":"Voice 2","state":"matched","name":"Sam","share":1,"latest":true}]}""")
                    webSocket.send("""{"type":"utterance","speaker":"raw","text":"Raw turn"}""")
                    webSocket.send("""{"type":"pill","pill":{"id":"p","text":"Raw note"}}""")
                    webSocket.send("""{"type":"room-roster","voices":[]}""")
                    webSocket.send("""{"type":"room-ended"}""")
                    webSocket.close(1000, null)
                }
            }))
            val source = TulsaServer(Connection(server.url("/"), token, token))
            val events = withTimeout(5_000) { source.live("m", false, emptyFlow()).toList() }
            assertEquals("observe", handshake.await().getString("type"))
            assertFalse(handshake.await().has("roomRoster"))
            assertEquals(5, events.size)
            val states = events.runningFold(RoomState(), RoomState::apply)
            assertEquals(listOf(Voice("Voice 1", "A", 65, true), Voice("Voice 2", "Sam", 35),
                Voice("Voice 3", "Voice 3", null)), states[2].voices())
            assertEquals("Synthetic turn", states[2].latest)
            assertEquals(listOf(Voice("Voice 1", "Voice 1", null), Voice("Voice 2", "Sam", 100, true)),
                states[3].voices())
            assertEquals("Voice 2", states[3].speaker)
            assertEquals("", states[3].latest)
            assertTrue(states[4].voices().isEmpty())
            assertNull(states[4].speaker)
            assertEquals(RoomState(ended = true), states.last())
        }
    }

    @Test fun laptopObserverClearsLiveContentWhenPrivacyPausesPills() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    webSocket.send("""{"type":"room-state","meetingId":"m","layout":"mic-system","names":{"S1":"Ada"}}""")
                    webSocket.send("""{"type":"utterance","speaker":"S1","text":"Synthetic turn","durationMs":3500}""")
                    webSocket.send("""{"type":"pill","pill":{"id":"p","text":"Synthetic note"}}""")
                    webSocket.send("""{"type":"pills-paused"}""")
                    webSocket.send("""{"type":"names","names":{"S1":"Ada"}}""")
                    webSocket.send("""{"type":"utterance","speaker":"S1","text":"Late synthetic turn"}""")
                    webSocket.send("""{"type":"pill","pill":{"id":"p2","text":"Late synthetic note"}}""")
                    webSocket.send("""{"type":"ended"}""")
                    webSocket.close(1000, null)
                }
            }))
            val source = TulsaServer(Connection(server.url("/"), token, token))
            val events = withTimeout(5_000) { source.live("m", false, emptyFlow()).toList() }
            val states = events.runningFold(RoomState(), RoomState::apply)
            assertEquals(6, events.size)
            assertEquals(Voice("S1", "Ada", 100, true), states[4].voices().single())
            assertEquals("Synthetic turn", states[4].latest)
            assertEquals("Synthetic note", states[4].pill?.text)
            assertEquals(RoomEvent.PillsPaused, events[4])
            assertEquals(RoomState(ready = true), states[5])
            assertEquals(RoomState(ended = true), states.last())
        }
    }

    @Test fun roomCaptureRequestsRosterAndAcceptsRoomEndedAsStopConfirmation() = runBlocking {
        MockWebServer().use { server ->
            val handshake = CompletableDeferred<JSONObject>()
            val stopMessage = CompletableDeferred<JSONObject>()
            val recording = CompletableDeferred<Unit>()
            val released = CompletableDeferred<Unit>()
            val stop = Channel<Unit>(Channel.CONFLATED)
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val json = JSONObject(text)
                    if (handshake.complete(json)) {
                        webSocket.send("""{"type":"ready","meetingId":"m"}""")
                        webSocket.send("""{"type":"room-roster","voices":[{"label":"Voice 1","state":"unverified"}]}""")
                    } else {
                        stopMessage.complete(json)
                        webSocket.send("""{"type":"room-ended"}""")
                        webSocket.close(1000, null)
                    }
                }
            }))

            val source = TulsaServer(Connection(server.url("/"), token, token))
            val events = withTimeout(5_000) {
                source.live("m", true, stop.receiveAsFlow()) { _, _ ->
                    try {
                        recording.complete(Unit)
                        awaitCancellation()
                    } finally {
                        released.complete(Unit)
                    }
                }.onEach {
                    if (it is RoomEvent.Roster) {
                        recording.await()
                        stop.send(Unit)
                    }
                }.toList()
            }
            val hello = handshake.await()
            assertEquals("hello", hello.getString("type"))
            assertEquals("m", hello.getString("meetingId"))
            assertEquals(token, hello.getString("token"))
            assertEquals("room", hello.getString("layout"))
            assertTrue(hello.getBoolean("roomRoster"))
            assertEquals("stop", stopMessage.await().getString("type"))
            assertTrue(released.isCompleted)
            assertEquals(listOf(RoomEvent.Ready, RoomEvent.Roster(listOf(Voice("Voice 1", "Voice 1", null)), ""),
                RoomEvent.Ended), events)
        }
    }

    @Test fun roomEndedDuringCaptureReleasesMicrophoneWithoutSendingStop() = runBlocking {
        MockWebServer().use { server ->
            val peer = CompletableDeferred<WebSocket>()
            val released = CompletableDeferred<Unit>()
            val unexpectedlySentStop = CompletableDeferred<Unit>()
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (peer.complete(webSocket)) webSocket.send("""{"type":"ready","meetingId":"m"}""")
                    else unexpectedlySentStop.complete(Unit)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }
            }))
            val source = TulsaServer(Connection(server.url("/"), token, token))
            val events = withTimeout(5_000) {
                source.live("m", true, emptyFlow()) { _, _ ->
                    try {
                        peer.await().send("""{"type":"room-ended"}""")
                        awaitCancellation()
                    } finally {
                        released.complete(Unit)
                    }
                }.toList()
            }
            assertEquals(listOf(RoomEvent.Ready, RoomEvent.Ended), events)
            assertTrue(released.isCompleted)
            assertFalse(unexpectedlySentStop.isCompleted)
        }
    }

    @Test fun creationUsesTheChosenCloudSetting() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"meeting":{"id":"m","title":"Synthetic recording",
                "status":"created","occurredAt":"2026-01-01T10:00:00Z","settings":{"cloudProcessing":true}}}"""))
            val source = TulsaServer(Connection(server.url("/"), token, token))
            assertTrue(source.create("Synthetic recording", cloudProcessing = true).cloudProcessing)
            val request = server.takeRequest(3, TimeUnit.SECONDS)!!
            val settings = JSONObject(request.body.readUtf8()).getJSONObject("settings")
            assertTrue(settings.getBoolean("cloudProcessing"))
            assertFalse(settings.getBoolean("voiceprints"))
        }
    }

    @Test fun approvalUsesTheAdminTokenOnlyForTheApprovedItem() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"actionItem":{"status":"approved"}}"""))
            val source = TulsaServer(Connection(server.url("/"), token, token, "synthetic-admin-token"))
            source.approve("meeting", "item")
            val request = server.takeRequest(3, TimeUnit.SECONDS)!!
            assertEquals("POST", request.method)
            assertEquals("/meetings/meeting/action-items/item/approve", request.path)
            assertEquals("Bearer synthetic-admin-token", request.getHeader("Authorization"))
            assertEquals(0L, request.bodySize)
        }
    }
}
