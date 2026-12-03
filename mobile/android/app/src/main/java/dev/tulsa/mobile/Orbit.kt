package dev.tulsa.mobile

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.unit.dp

private val light = lightColorScheme(background = Color(0xfff1f1ff), surface = Color.White,
    onSurface = Color(0xff1b1943), onBackground = Color(0xff1b1943), onSurfaceVariant = Color(0xff514e73),
    primary = Color(0xff48419a), onPrimary = Color.White, primaryContainer = Color(0xffe5e3f7),
    onPrimaryContainer = Color(0xff1b1943), outline = Color(0xff797497))
private val dark = darkColorScheme(background = Color(0xff10132a), surface = Color(0xff1c203c),
    onSurface = Color(0xfff6f7ff), onBackground = Color(0xfff6f7ff), onSurfaceVariant = Color(0xffbdc0df),
    primary = Color(0xffa7f586), onPrimary = Color(0xff10132a), primaryContainer = Color(0xff242e3e),
    onPrimaryContainer = Color(0xfff6f7ff), outline = Color(0xff8386a9))

internal val LiveDot = staticCompositionLocalOf { Color(0xff387466) }

@Composable
fun OrbitTheme(darkMode: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    CompositionLocalProvider(LiveDot provides if (darkMode) dark.primary else Color(0xff387466)) {
        MaterialTheme(colorScheme = if (darkMode) dark else light, content = content)
    }
}

@Composable
fun VoiceGlyph(voice: Voice, modifier: Modifier = Modifier) {
    val signal = MaterialTheme.colorScheme.primary
    val rule = MaterialTheme.colorScheme.outline
    val halo = MaterialTheme.colorScheme.primaryContainer
    Canvas(modifier.size(72.dp)) {
        val width = size.width
        if (voice.speaking) {
            drawCircle(halo)
            drawCircle(signal, width * .46f, style = Stroke(1.5.dp.toPx()))
        }
        drawCircle(rule, width * .38f, style = Stroke(1.dp.toPx()))
        voice.share?.let { share ->
            drawArc(signal, -90f, share.coerceIn(0, 100) * 3.6f, false,
                Offset(width * .12f, width * .12f), Size(width * .76f, width * .76f),
                style = Stroke(2.5.dp.toPx(), cap = StrokeCap.Round))
        }
        val phase = Math.floorMod(voice.id.hashCode(), 120).toFloat()
        repeat(3) { index ->
            rotate(phase + index * 57f) {
                val height = width * (.12f + Math.floorMod(voice.id.hashCode() shr (index * 4), 8) * .012f)
                drawOval(signal, Offset(width * .26f, (width - height) / 2),
                    Size(width * .48f, height), style = Stroke(1.3.dp.toPx()))
            }
        }
    }
}
