package dev.tulsa.mobile

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.net.Proxy
import java.io.IOException
import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

internal val tulsaHttp = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .retryOnConnectionFailure(false).readTimeout(120, TimeUnit.SECONDS).proxy(Proxy.NO_PROXY).build()

internal class TulsaServer(internal val connection: Connection, internal val http: OkHttpClient = tulsaHttp) : MeetingSource {
    override val canApprove = connection.adminToken.isNotEmpty()

    override suspend fun meetings() = request("meetings").getJSONArray("meetings").objects().map { it.meeting() }

    override suspend fun detail(id: String): Meeting {
        val result = request("meetings", id)
        val report = result.optJSONObject("report")
        return result.getJSONObject("meeting").meeting().copy(
            summary = report?.optString("summary").orEmpty(),
            decisions = report?.optJSONArray("decisions").objects().map { it.getString("text") },
            actions = result.optJSONArray("actionItems").objects().mapNotNull { item ->
                when (item.getString("status")) {
                    "proposed" -> Action(item.getString("id"), item.getString("text"))
                    "approved", "delivered" -> Action(item.getString("id"), item.getString("text"), true)
                    else -> null
                }
            },
            voices = result.optJSONObject("participation")?.optJSONArray("speakers").objects().map {
                Voice(it.getString("speaker"), it.optString("name", it.getString("speaker")),
                    (it.getDouble("share") * 100).roundToInt().coerceIn(0, 100))
            },
        )
    }

    override suspend fun approve(meetingId: String, actionId: String) {
        val result = request("meetings", meetingId, "action-items", actionId, "approve",
            post = true, token = connection.adminToken)
        check(result.getJSONObject("actionItem").getString("status") == "approved")
    }

    override suspend fun create(title: String, cloudProcessing: Boolean): Meeting {
        val payload = JSONObject().put("title", title).put("clientTag", "internal").put("settings",
            JSONObject().put("cloudProcessing", cloudProcessing).put("voiceprints", false)
                .put("faceTracking", false).put("screenCapture", false))
        return request("meetings", payload = payload).getJSONObject("meeting").meeting()
    }

    override suspend fun generateReport(id: String) {
        request("meetings", id, "report", payload = JSONObject())
    }

    private suspend fun request(vararg segments: String, payload: JSONObject? = null,
        post: Boolean = payload != null, token: String = connection.apiToken): JSONObject =
        suspendCancellableCoroutine { continuation ->
            val url = connection.url.newBuilder().apply { segments.forEach { addPathSegment(it) } }.build()
            val request = Request.Builder().url(url).header("Authorization", "Bearer $token")
            if (post) request.post(if (payload == null) ByteArray(0).toRequestBody()
                else payload.toString().toRequestBody("application/json".toMediaType()))
            val call = http.newCall(request.build())
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWith(Result.failure(IOException("Tulsa request failed")))
                }

                override fun onResponse(call: Call, response: Response) {
                    continuation.resumeWith(runCatching {
                        response.use {
                            check(it.isSuccessful) { "Tulsa request failed (${it.code})" }
                            JSONObject(it.body?.string().orEmpty())
                        }
                    })
                }
            })
        }

    private fun JSONObject.meeting(): Meeting {
        val rawDate = getString("occurredAt")
        val date = runCatching { OffsetDateTime.parse(rawDate).format(DateTimeFormatter.ofPattern("MMM d · HH:mm")) }
            .getOrDefault(rawDate)
        return Meeting(getString("id"), getString("title"), date, "", emptyList(), emptyList(), emptyList(),
            reportAvailable = getString("status") == "transcribed",
            cloudProcessing = getJSONObject("settings").getBoolean("cloudProcessing"))
    }
}

internal fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else
    (0 until length()).map { getJSONObject(it) }
