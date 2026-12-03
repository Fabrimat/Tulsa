package dev.tulsa.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val source = DemoSource()
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { OrbitTheme { TulsaApp(source) } }
    }
}

@Composable
private fun TulsaApp(source: MeetingSource, initialScreen: String = "") {
    var meetings by remember(source) { mutableStateOf(demoMeetings) }
    var screen by rememberSaveable { mutableStateOf(initialScreen) }
    var approval by remember { mutableStateOf<Action?>(null) }
    var error by remember { mutableStateOf(false) }
    var server by rememberSaveable { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val meeting = meetings.firstOrNull { it.id == screen }
    LaunchedEffect(source) { meetings = source.meetings() }
    BackHandler(screen.isNotEmpty()) { screen = "" }

    Scaffold(containerColor = MaterialTheme.colorScheme.background) { insets ->
        Column(Modifier.fillMaxSize().padding(insets)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                if (screen.isNotEmpty()) IconButton(onClick = { screen = "" }) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back")
                }
                Text("Tulsa", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f).padding(start = 8.dp))
                if (screen != "settings") IconButton(onClick = { screen = "settings" }) {
                    Icon(Icons.Default.Settings, "Settings")
                }
            }
            when {
                screen == "settings" -> Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Connection", style = MaterialTheme.typography.headlineMedium)
                    Text("Demo data")
                    OutlinedTextField(server, { server = it }, label = { Text("Tailscale server URL") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), singleLine = true,
                        modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(token, { token = it }, label = { Text("Access token") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        visualTransformation = PasswordVisualTransformation(), singleLine = true,
                        modifier = Modifier.fillMaxWidth())
                }
                meeting != null -> MeetingScreen(meeting, { approval = it })
                else -> MeetingsScreen(meetings, { screen = it })
            }
        }
    }

    val action = approval
    if (action != null && meeting != null) AlertDialog(
        onDismissRequest = { approval = null },
        title = { Text("Approve action item?") },
        text = { Text(action.title) },
        confirmButton = { TextButton(onClick = {
            approval = null
            scope.launch {
                try {
                    source.approve(meeting.id, action.id)
                    meetings = source.meetings()
                } catch (cancelled: kotlinx.coroutines.CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    error = true
                }
            }
        }) { Text("Approve") } },
        dismissButton = { TextButton(onClick = { approval = null }) { Text("Cancel") } },
    )
    if (error) AlertDialog(onDismissRequest = { error = false },
        title = { Text("Approval failed") },
        confirmButton = { TextButton(onClick = { error = false }) { Text("Close") } })
}

@Composable
private fun MeetingsScreen(meetings: List<Meeting>, open: (String) -> Unit) {
    LazyColumn(contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item { Text("Meetings", style = MaterialTheme.typography.displaySmall, modifier = Modifier.padding(bottom = 8.dp)) }
        items(meetings, key = { it.id }) { meeting ->
            Card(onClick = { open(meeting.id) }, shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Row(Modifier.fillMaxWidth().padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
                    VoiceGlyph(meeting.voices.firstOrNull() ?: Voice(meeting.id, "", 0))
                    Column(Modifier.weight(1f).padding(start = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(meeting.title, style = MaterialTheme.typography.titleMedium)
                        Text(meeting.date, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (meeting.live) LiveLabel("Live room")
                    }
                    Icon(Icons.Default.PlayArrow, null, tint = MaterialTheme.colorScheme.primary)
                }
            }
        }
    }
}

@Composable
private fun MeetingScreen(meeting: Meeting, approve: (Action) -> Unit) {
    LazyColumn(contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(meeting.title, style = MaterialTheme.typography.displaySmall)
                if (meeting.live) LiveLabel("Live room") else Text(meeting.date, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (meeting.voices.isNotEmpty()) {
            item { Text("Voices", style = MaterialTheme.typography.titleLarge) }
            items(meeting.voices, key = { it.id }) { voice ->
                Surface(shape = RoundedCornerShape(16.dp),
                    color = if (voice.speaking) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface) {
                    Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        VoiceGlyph(voice)
                        Column(Modifier.weight(1f).padding(start = 12.dp)) {
                            Text(voice.name, style = MaterialTheme.typography.titleMedium)
                            if (voice.speaking) LiveLabel("Speaking")
                        }
                        Text("${voice.share}%", style = MaterialTheme.typography.titleLarge)
                        Text(" talk share", style = MaterialTheme.typography.labelSmall)
                    }
                }
            }
        }
        if (meeting.summary.isNotBlank()) {
            item { Text("Report", style = MaterialTheme.typography.titleLarge) }
            item { Text(meeting.summary) }
        }
        if (meeting.decisions.isNotEmpty()) {
            item { Text("Decisions", style = MaterialTheme.typography.titleLarge) }
            items(meeting.decisions) { Text(it) }
        }
        if (meeting.actions.isNotEmpty()) {
            item { Text("Action items", style = MaterialTheme.typography.titleLarge) }
            items(meeting.actions, key = { it.id }) { action ->
                Surface(shape = RoundedCornerShape(16.dp)) {
                    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(action.title, modifier = Modifier.weight(1f).padding(vertical = 12.dp))
                        if (action.approved) Text("Approved", style = MaterialTheme.typography.labelMedium)
                        else IconButton(onClick = { approve(action) }) {
                            Icon(Icons.Default.Check, "Approve ${action.title}", tint = MaterialTheme.colorScheme.primary)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LiveLabel(label: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(Modifier.size(7.dp).background(LiveDot.current, CircleShape))
        Text(label, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelMedium)
    }
}

@Preview(name = "Room light", widthDp = 390, heightDp = 790)
@Composable
internal fun RoomLight() { OrbitTheme(false) { TulsaApp(remember { DemoSource() }, "orbit") } }

@Preview(name = "Room dark", widthDp = 390, heightDp = 790)
@Composable
internal fun RoomDark() { OrbitTheme(true) { TulsaApp(remember { DemoSource() }, "orbit") } }
