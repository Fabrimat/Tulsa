package dev.tulsa.mobile

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.content.ContextCompat
import com.nothing.ketchum.Common
import com.nothing.ketchum.Glyph
import com.nothing.ketchum.GlyphManager

internal class NothingGlyph(context: Context) {
    private val app = context.applicationContext
    val supported = Build.VERSION.SDK_INT >= 34 && Common.is25111()
    private val handler = Handler(Looper.getMainLooper())
    private val power = app.getSystemService(PowerManager::class.java)
    private val battery = app.getSystemService(BatteryManager::class.java)
    private val notifications = app.getSystemService(NotificationManager::class.java)
    private val release = Runnable { clearFrame() }
    private var manager: GlyphManager? = null
    private var callback: GlyphManager.Callback? = null
    private var active = false
    private var registered = false
    private var session = false
    private var enabled = false
    private var lastFrameAt = -5_000L
    private var lastSpeakerAt = -5_000L

    private val policyChanges = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (!mayLight()) clearFrame()
        }
    }

    fun start() {
        if (!supported || active) return
        active = true
        ContextCompat.registerReceiver(app, policyChanges, IntentFilter().apply {
            addAction(NotificationManager.ACTION_INTERRUPTION_FILTER_CHANGED)
            addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
            addAction(Intent.ACTION_BATTERY_CHANGED)
        }, ContextCompat.RECEIVER_NOT_EXPORTED)
        bindIfEnabled()
    }

    fun setEnabled(allowed: Boolean) {
        enabled = allowed
        if (allowed) bindIfEnabled() else unbind()
    }

    private fun bindIfEnabled() {
        if (!active || !enabled || manager != null) return
        val sdk = GlyphManager.getInstance(app)
        val listener = object : GlyphManager.Callback {
            override fun onServiceConnected(name: ComponentName) {
                handler.post {
                    if (callback === this) {
                        registered = runCatching { sdk.register(Glyph.DEVICE_25111) }.getOrDefault(false)
                        if (!registered) unbind()
                    }
                }
            }

            override fun onServiceDisconnected(name: ComponentName) {
                handler.post { if (callback === this) unbind() }
            }
        }
        manager = sdk
        callback = listener
        runCatching { sdk.init(listener) }.onFailure { unbind() }
    }

    fun show(signal: GlyphSignal, reportPercent: Int = 0) {
        val pattern = glyphPattern(signal, reportPercent) ?: return
        if (!mayLight()) {
            clearFrame()
            return
        }
        val sdk = manager?.takeIf { registered } ?: return
        val now = SystemClock.elapsedRealtime()
        val completed = signal == GlyphSignal.Report && reportPercent == 100
        if ((!completed && now - lastFrameAt < 1_500) ||
            (signal == GlyphSignal.Speaker && now - lastSpeakerAt < 5_000)) return
        runCatching {
            if (!session) {
                sdk.openSession()
                session = true
            }
            val frame = sdk.glyphFrameBuilder
            pattern.zones.forEach { frame.buildChannel(it) }
            sdk.toggle(frame.build())
            lastFrameAt = now
            if (signal == GlyphSignal.Speaker) lastSpeakerAt = now
            handler.removeCallbacks(release)
            handler.postDelayed(release, pattern.durationMs)
        }.onFailure { clearFrame() }
    }

    fun clearFrame() {
        handler.removeCallbacks(release)
        if (!session) return
        session = false
        manager?.let { sdk ->
            runCatching { sdk.turnOff() }
            runCatching { sdk.closeSession() }
        }
    }

    private fun mayLight(): Boolean {
        val capacity = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).takeIf { it in 0..100 }
        return glyphAllowed(active && enabled, notifications.currentInterruptionFilter == NotificationManager.INTERRUPTION_FILTER_ALL,
            power.isPowerSaveMode, capacity)
    }

    private fun unbind() {
        clearFrame()
        registered = false
        callback = null
        val sdk = manager
        manager = null
        if (sdk != null) runCatching { sdk.unInit() }
    }

    fun stop() {
        if (!active) return
        active = false
        unbind()
        app.unregisterReceiver(policyChanges)
    }
}
