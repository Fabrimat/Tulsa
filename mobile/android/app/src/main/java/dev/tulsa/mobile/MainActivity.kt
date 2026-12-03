package dev.tulsa.mobile

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*

class MainActivity : ComponentActivity() {
    private val foreground = MutableStateFlow(false)
    private var liveJob: Job? = null
    private lateinit var glyph: NothingGlyph

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val demo = ViewModelProvider(this)[DemoModel::class.java].source
        val store = ConnectionStore(applicationContext)
        val preferences = getSharedPreferences("appearance", MODE_PRIVATE)
        glyph = NothingGlyph(applicationContext)
        val useGlyph = preferences.getBoolean("glyph", false)
        glyph.setEnabled(useGlyph)
        setContent {
            val active by foreground.collectAsState()
            var source: MeetingSource by remember { mutableStateOf(demo) }
            var connection by remember { mutableStateOf<Connection?>(null) }
            var loaded by remember { mutableStateOf(false) }
            var storageError by remember { mutableStateOf(false) }
            var glyphEnabled by remember { mutableStateOf(useGlyph) }
            LaunchedEffect(Unit) {
                try {
                    connection = withContext(Dispatchers.IO) { store.load() }
                    source = connection?.let { TulsaServer(it) } ?: demo
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    storageError = true
                } finally {
                    loaded = true
                }
            }
            OrbitTheme {
                if (!loaded) CircularProgressIndicator()
                else key(source) {
                    TulsaApp(source, foreground = active, connection = connection, storageError = storageError,
                        registerLiveJob = ::claimForegroundJob,
                        releaseLiveJob = { job -> if (liveJob == job) liveJob = null },
                        glyphEnabled = glyphEnabled.takeIf { glyph.supported },
                        setGlyphEnabled = {
                            glyphEnabled = it
                            glyph.setEnabled(it)
                            preferences.edit().putBoolean("glyph", it).apply()
                        },
                        lightGlyph = glyph::show,
                        saveConnection = {
                            withContext(Dispatchers.IO) { store.save(it) }
                            connection = it
                            storageError = false
                            source = it?.let { settings -> TulsaServer(settings) } ?: demo
                        })
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        foreground.value = true
        glyph.start()
    }

    private fun claimForegroundJob(job: Job): Boolean {
        if (!foreground.value || liveJob?.isCompleted == false) return false
        liveJob = job
        return true
    }

    override fun onPause() {
        foreground.value = false
        glyph.stop()
        liveJob?.cancel()
        super.onPause()
    }
}

class DemoModel : ViewModel() {
    val source = DemoSource()
}

private data class Session(val meetingId: String?, val title: String, val captures: Boolean, val cloudProcessing: Boolean = false)

internal class MeetingDetailState {
    var meeting by mutableStateOf<Meeting?>(null)
        private set

    suspend fun load(source: MeetingSource, id: String) {
        meeting = null
        meeting = source.detail(id)
    }
}

@Composable
private fun TulsaApp(
    source: MeetingSource,
    initialScreen: String = "",
    foreground: Boolean = true,
    connection: Connection? = null,
    storageError: Boolean = false,
    saveConnection: suspend (Connection?) -> Unit = {},
    registerLiveJob: (Job) -> Boolean = { true },
    releaseLiveJob: (Job) -> Unit = {},
    glyphEnabled: Boolean? = null,
    setGlyphEnabled: (Boolean) -> Unit = {},
    lightGlyph: (GlyphSignal, Int) -> Unit = { _, _ -> },
) {
    var meetings by remember(source) { mutableStateOf(if (source is DemoSource) demoMeetings else emptyList()) }
    var screen by rememberSaveable { mutableStateOf(initialScreen) }
    var approval by remember { mutableStateOf<Action?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var detailRevision by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var savingConnection by remember { mutableStateOf(false) }
    var capturePrompt by remember { mutableStateOf(false) }
    var draftTitle by rememberSaveable { mutableStateOf("") }
    var cloudProcessing by rememberSaveable { mutableStateOf(false) }
    var pendingPermission by remember { mutableStateOf<Session?>(null) }
    var session by remember { mutableStateOf<Session?>(null) }
    var room by remember { mutableStateOf(RoomState()) }
    var finishing by remember { mutableStateOf(false) }
    var recordingMeetingId by remember { mutableStateOf<String?>(null) }
    val stop = remember(session) { Channel<Unit>(Channel.CONFLATED) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed) session = pendingPermission
        else error = "Allow microphone access to record this room."
        pendingPermission = null
    }
    fun start(request: Session) {
        if (request.captures && source is TulsaServer &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingPermission = request
            permission.launch(Manifest.permission.RECORD_AUDIO)
        } else session = request
    }
    val detail = remember(source, screen, session, detailRevision) { MeetingDetailState() }
    val meeting = detail.meeting
    LaunchedEffect(detail) {
        try {
            if (session != null) return@LaunchedEffect
            if (screen.isBlank()) meetings = source.meetings()
            else if (screen != "settings") detail.load(source, screen)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            error = "Could not load meetings. Check the Tulsa connection."
        }
    }
    LaunchedEffect(foreground, session) {
        val request = session ?: return@LaunchedEffect
        if (!foreground) {
            return@LaunchedEffect
        }
        room = RoomState()
        finishing = false
        val job = currentCoroutineContext().job
        if (!registerLiveJob(job)) {
            session = null
            return@LaunchedEffect
        }
        try {
            val id = request.meetingId ?: source.create(request.title, request.cloudProcessing).id
            recordingMeetingId = id
            val events = if (source is TulsaServer) source.live(id, request.captures, stop.receiveAsFlow())
                else demoLive(stop.receiveAsFlow())
            events.collect { event ->
                when (event) {
                    is RoomEvent.Pill -> lightGlyph(if (event.action) GlyphSignal.Action else GlyphSignal.Pill, 0)
                    is RoomEvent.Turn -> if (event.speaker != room.speaker) lightGlyph(GlyphSignal.Speaker, 0)
                    is RoomEvent.Roster -> {
                        val speaker = event.voices.firstOrNull { it.speaking }?.id
                        if (speaker != null && speaker != room.speaker) lightGlyph(GlyphSignal.Speaker, 0)
                    }
                    else -> Unit
                }
                room = room.apply(event)
            }
            if (request.captures && source is DemoSource) source.finishRehearsal(id)
            screen = id
        } catch (timeout: TimeoutCancellationException) {
            error = "Tulsa did not respond to the live connection."
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            error = "The live room is unavailable. Check your live token and meeting."
            recordingMeetingId?.let { screen = it }
        } finally {
            releaseLiveJob(job)
            room = RoomState()
            recordingMeetingId = null
            session = null
        }
    }
    LaunchedEffect(session, room.ready, finishing, glyphEnabled) {
        if (session?.captures == true && room.ready && !finishing && glyphEnabled == true) {
            while (isActive) {
                lightGlyph(GlyphSignal.Recording, 0)
                delay(8_000)
            }
        }
    }
    fun leaveRoom() {
        if (session?.captures == true && room.ready) {
            finishing = true
            stop.trySend(Unit)
        } else session = null
    }
    BackHandler(screen.isNotEmpty() || session != null) {
        if (session == null) screen = "" else leaveRoom()
    }

    Scaffold(containerColor = MaterialTheme.colorScheme.background) { insets ->
        Column(Modifier.fillMaxSize().padding(insets)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                if (screen.isNotEmpty() || session != null) IconButton(onClick = {
                    if (session == null) screen = "" else leaveRoom()
                }) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back")
                }
                Text("Tulsa", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f).padding(start = 8.dp))
                if (screen != "settings" && session == null) IconButton(onClick = { screen = "settings" }) {
                    Icon(Icons.Default.Settings, "Settings")
                }
            }
            when {
                session != null -> LiveScreen(session!!, room, finishing, ::leaveRoom)
                screen == "settings" -> ConnectionScreen(connection, storageError, savingConnection,
                    glyphEnabled, setGlyphEnabled) { value ->
                    savingConnection = true
                    scope.launch {
                        try {
                            saveConnection(value)
                            screen = ""
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            error = "Could not save your Tulsa connection."
                        } finally {
                            savingConnection = false
                        }
                    }
                }
                meeting != null -> MeetingScreen(meeting, source.canApprove, busy, { approval = it },
                    observe = { start(Session(meeting.id, meeting.title, false)) },
                    record = { capturePrompt = true },
                    generate = {
                        busy = true
                        scope.launch {
                            try {
                                val status = launch {
                                    while (isActive) {
                                        lightGlyph(GlyphSignal.Report, 1)
                                        delay(8_000)
                                    }
                                }
                                try {
                                    source.generateReport(meeting.id)
                                } finally {
                                    status.cancel()
                                }
                                lightGlyph(GlyphSignal.Report, 100)
                                if (screen == meeting.id) detailRevision++
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (_: Exception) {
                                error = "Could not generate the report."
                            } finally {
                                busy = false
                            }
                        }
                    })
                else -> MeetingsScreen(meetings, {
                    screen = it
                    detailRevision++
                }) {
                    draftTitle = ""
                    cloudProcessing = false
                    capturePrompt = true
                }
            }
        }
    }

    if (capturePrompt) {
        val newTitle = draftTitle.trim()
        AlertDialog(onDismissRequest = { capturePrompt = false },
            title = { Text(if (source is DemoSource) "Start a rehearsal" else "Record room audio") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (meeting == null) OutlinedTextField(draftTitle, { draftTitle = it.take(200) },
                        label = { Text("Meeting name") }, singleLine = true)
                    Text(if (source is DemoSource) "Use synthetic audio events." else
                        "Continue after telling everyone that Tulsa will record this room.")
                    if (source is TulsaServer) {
                        if (meeting == null) Row(
                            Modifier.toggleable(cloudProcessing, role = Role.Checkbox, onValueChange = { cloudProcessing = it }),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("Allow Tulsa's cloud providers to process the meeting", Modifier.weight(1f))
                            Checkbox(checked = cloudProcessing, onCheckedChange = null, modifier = Modifier.padding(12.dp))
                        } else Text(if (meeting.cloudProcessing) "Cloud processing is allowed for this meeting."
                            else "This meeting uses local processing only.")
                    }
                }
            },
            confirmButton = { TextButton(enabled = meeting != null || newTitle.isNotEmpty(), onClick = {
                capturePrompt = false
                start(Session(meeting?.id, meeting?.title ?: newTitle, true, cloudProcessing))
            }) { Text("Start") } },
            dismissButton = { TextButton(onClick = { capturePrompt = false }) { Text("Cancel") } })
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
                    if (screen == meeting.id) detailRevision++
                } catch (cancelled: kotlinx.coroutines.CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    error = "Could not approve this action item."
                }
            }
        }) { Text("Approve") } },
        dismissButton = { TextButton(onClick = { approval = null }) { Text("Cancel") } },
    )
    error?.let { message -> AlertDialog(onDismissRequest = { error = null },
        title = { Text(message) },
        confirmButton = { TextButton(onClick = { error = null }) { Text("Close") } }) }
}

@Composable
private fun MeetingsScreen(meetings: List<Meeting>, open: (String) -> Unit, record: () -> Unit) {
    LazyColumn(contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Meetings", style = MaterialTheme.typography.displaySmall, modifier = Modifier.weight(1f))
                FilledIconButton(onClick = record) { Icon(Icons.Default.PlayArrow, "Start a room recording") }
            }
        }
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
private fun MeetingScreen(meeting: Meeting, canApprove: Boolean, busy: Boolean, approve: (Action) -> Unit,
    observe: () -> Unit, record: () -> Unit, generate: () -> Unit) {
    LazyColumn(contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(meeting.title, style = MaterialTheme.typography.displaySmall)
                if (meeting.live) LiveLabel("Live room") else Text(meeting.date, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = observe) { Text("View live room") }
                OutlinedButton(onClick = record) { Text("Record") }
            }
        }
        if (meeting.voices.isNotEmpty()) {
            item { Text("Voices", style = MaterialTheme.typography.titleLarge) }
            items(meeting.voices, key = { it.id }) { voice ->
                VoiceTile(voice)
            }
        }
        if (meeting.summary.isNotBlank()) {
            item { Text("Report", style = MaterialTheme.typography.titleLarge) }
            item { Text(meeting.summary) }
        }
        if (meeting.reportAvailable) {
            item {
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                else OutlinedButton(onClick = generate) { Text("Generate report") }
            }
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
                        else if (canApprove) IconButton(onClick = { approve(action) }) {
                            Icon(Icons.Default.Check, "Approve ${action.title}", tint = MaterialTheme.colorScheme.primary)
                        } else Text("Proposed", style = MaterialTheme.typography.labelMedium)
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

@Composable
private fun ConnectionScreen(connection: Connection?, storageError: Boolean, saving: Boolean,
    glyphEnabled: Boolean?, setGlyphEnabled: (Boolean) -> Unit, save: (Connection?) -> Unit) {
    var url by remember { mutableStateOf(connection?.url?.toString().orEmpty()) }
    var apiToken by remember { mutableStateOf(connection?.apiToken.orEmpty()) }
    var liveToken by remember { mutableStateOf(connection?.liveToken.orEmpty()) }
    var adminToken by remember { mutableStateOf(connection?.adminToken.orEmpty()) }
    var invalid by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Connection", style = MaterialTheme.typography.headlineMedium)
        if (glyphEnabled != null) {
            Row(Modifier.fillMaxWidth().toggleable(glyphEnabled, role = Role.Switch, onValueChange = setGlyphEnabled),
                verticalAlignment = Alignment.CenterVertically) {
                Text("Rear Glyph signals", Modifier.weight(1f))
                Switch(checked = glyphEnabled, onCheckedChange = null)
            }
        }
        if (storageError) Text("Saved credentials could not be opened.", color = MaterialTheme.colorScheme.error)
        OutlinedTextField(url, {
            if (url != it) {
                apiToken = ""
                liveToken = ""
                adminToken = ""
            }
            url = it
        }, label = { Text("Tailscale HTTPS server URL") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), singleLine = true,
            modifier = Modifier.fillMaxWidth())
        OutlinedTextField(apiToken, { apiToken = it }, label = { Text("API token") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            visualTransformation = PasswordVisualTransformation(), singleLine = true,
            modifier = Modifier.fillMaxWidth())
        OutlinedTextField(liveToken, { liveToken = it }, label = { Text("Live token") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            visualTransformation = PasswordVisualTransformation(), singleLine = true,
            modifier = Modifier.fillMaxWidth())
        OutlinedTextField(adminToken, { adminToken = it }, label = { Text("Approval token (optional)") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            visualTransformation = PasswordVisualTransformation(), singleLine = true,
            modifier = Modifier.fillMaxWidth())
        if (invalid) Text("Enter an HTTPS origin and both access tokens.",
            color = MaterialTheme.colorScheme.error)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(enabled = !saving, onClick = {
                val value = Connection.create(url, apiToken.trim(), liveToken.trim(), adminToken.trim())
                invalid = value == null
                if (value != null) save(value)
            }) { Text("Connect") }
            TextButton(enabled = !saving, onClick = { save(null) }) { Text("Use demo data") }
        }
    }
}

@Composable
private fun LiveScreen(session: Session, room: RoomState, finishing: Boolean, leave: () -> Unit) {
    LazyColumn(contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(session.title, style = MaterialTheme.typography.displaySmall)
                LiveLabel(when {
                    room.ended -> "Room ended"
                    finishing -> "Finishing recording"
                    !room.ready -> "Connecting"
                    session.captures -> "Recording"
                    else -> "Live room"
                })
                OutlinedButton(onClick = leave, enabled = !finishing && !room.ended) {
                    Text(if (session.captures && room.ready) "Stop recording" else "Leave room")
                }
            }
        }
        items(room.voices(), key = { it.id }) { voice ->
            VoiceTile(voice, activeLabel = "Last spoke")
        }
        if (room.latest.isNotBlank()) item {
            Text(room.latest)
        }
        room.pill?.let { pill ->
            item {
                Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.primaryContainer) {
                    Column(Modifier.fillMaxWidth().padding(16.dp)) {
                        Text(if (pill.action) "Action item" else "Live note", style = MaterialTheme.typography.labelLarge)
                        Text(pill.text)
                    }
                }
            }
        }
    }
}

@Composable
private fun VoiceTile(voice: Voice, activeLabel: String = "Speaking") {
    Surface(shape = RoundedCornerShape(16.dp),
        color = if (voice.speaking) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface) {
        Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            VoiceGlyph(voice)
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                Text(voice.name, style = MaterialTheme.typography.titleMedium)
                if (voice.speaking) LiveLabel(activeLabel)
            }
            if (voice.share != null) {
                Text("${voice.share}%", style = MaterialTheme.typography.titleLarge)
                Text(" talk share", style = MaterialTheme.typography.labelSmall)
            }
        }
    }
}

@Preview(name = "Room light", widthDp = 390, heightDp = 790)
@Composable
internal fun RoomLight() { OrbitTheme(false) { RoomPreview() } }

@Preview(name = "Room dark", widthDp = 390, heightDp = 790)
@Composable
internal fun RoomDark() { OrbitTheme(true) { RoomPreview() } }

@Composable
private fun RoomPreview() {
    val room = RoomState(ready = true, names = mapOf("ada" to "Ada", "sam" to "Sam", "riley" to "Riley"),
        talk = mapOf("ada" to 5400L, "sam" to 3100L, "riley" to 1500L), speaker = "ada",
        latest = "Let's use the same timeline on both devices.",
        pill = RoomEvent.Pill("preview", "Review the preview in both themes.", true))
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        LiveScreen(Session(null, "Orbit room rehearsal", false), room, finishing = false, leave = {})
    }
}
