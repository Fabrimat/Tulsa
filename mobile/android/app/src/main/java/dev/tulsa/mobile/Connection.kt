package dev.tulsa.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class Connection(val url: HttpUrl, val apiToken: String, val liveToken: String, val adminToken: String = "") {
    override fun toString() = "Tulsa connection"

    companion object {
        fun create(url: String, apiToken: String, liveToken: String, adminToken: String = ""): Connection? {
            val parsed = url.trim().toHttpUrlOrNull() ?: return null
            if (parsed.encodedPath != "/" || parsed.query != null || parsed.fragment != null ||
                parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
            if (!parsed.isHttps && !tailnetIpv4(parsed.host)) return null
            if (!validToken(apiToken) || !validToken(liveToken) || (adminToken.isNotEmpty() && !validToken(adminToken))) return null
            return Connection(parsed, apiToken, liveToken, adminToken)
        }

        private fun validToken(token: String) = token.length in 16..512 && token.all { it in '!'..'~' }

        private fun tailnetIpv4(host: String): Boolean {
            val parts = host.split('.').map { it.toIntOrNull() ?: return false }
            return parts.size == 4 && parts.all { it in 0..255 } && parts[0] == 100 && parts[1] in 64..127 &&
                parts.joinToString(".") == host
        }
    }
}

internal class ConnectionStore(context: Context) {
    private val preferences = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
    private val alias = "tulsa-connection"

    fun load(): Connection? {
        val iv = preferences.getString("iv", null) ?: return null
        val encrypted = preferences.getString("credentials", null) ?: return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)))
        val json = JSONObject(cipher.doFinal(Base64.decode(encrypted, Base64.NO_WRAP)).decodeToString())
        return Connection.create(json.getString("url"), json.getString("api"), json.getString("live"), json.optString("admin"))
    }

    fun save(connection: Connection?) {
        if (connection == null) {
            check(preferences.edit().clear().commit())
            return
        }
        val payload = JSONObject().put("url", connection.url.toString())
            .put("api", connection.apiToken).put("live", connection.liveToken).put("admin", connection.adminToken)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val encrypted = cipher.doFinal(payload.toString().encodeToByteArray())
        check(preferences.edit().putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .putString("credentials", Base64.encodeToString(encrypted, Base64.NO_WRAP)).commit())
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return (store.getKey(alias, null) as? SecretKey) ?: KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore",
        ).run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            generateKey()
        }
    }
}
