package dev.tulsa.mobile

import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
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
            val state = events.fold(RoomState(), RoomState::apply)
            assertEquals("Ada", state.voices().single().name)
            assertEquals(100, state.voices().single().share)
            assertEquals(150_000L, state.talk["S1"])
            assertEquals("Synthetic turn", state.latest)
            assertTrue(state.ended)
            assertEquals(1000, serverClosed.get(3, TimeUnit.SECONDS))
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
