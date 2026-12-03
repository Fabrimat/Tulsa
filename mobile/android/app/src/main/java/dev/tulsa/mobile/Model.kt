package dev.tulsa.mobile

data class Voice(val id: String, val name: String, val share: Int?, val speaking: Boolean = false)
data class Action(val id: String, val title: String, val approved: Boolean = false)
data class Meeting(
    val id: String,
    val title: String,
    val date: String,
    val summary: String,
    val decisions: List<String>,
    val actions: List<Action>,
    val voices: List<Voice>,
    val live: Boolean = false,
    val reportAvailable: Boolean = false,
    val cloudProcessing: Boolean = false,
)

interface MeetingSource {
    val canApprove: Boolean get() = true
    suspend fun meetings(): List<Meeting>
    suspend fun detail(id: String) = meetings().first { it.id == id }
    suspend fun approve(meetingId: String, actionId: String)
    suspend fun create(title: String, cloudProcessing: Boolean): Meeting
    suspend fun generateReport(id: String)
}

class DemoSource : MeetingSource {
    private var current = demoMeetings
    override suspend fun meetings() = current
    override suspend fun create(title: String, cloudProcessing: Boolean): Meeting {
        val meeting = Meeting(java.util.UUID.randomUUID().toString(), title, "Today", "", emptyList(), emptyList(), emptyList())
        current = listOf(meeting) + current
        return meeting
    }

    override suspend fun generateReport(id: String) {
        current = current.map {
            if (it.id == id) it.copy(summary = "The synthetic rehearsal is complete.",
                actions = listOf(Action("review-room", "Review the room rehearsal")), reportAvailable = false) else it
        }
    }

    fun finishRehearsal(id: String) {
        current = current.map { if (it.id == id) it.copy(reportAvailable = true) else it }
    }
    override suspend fun approve(meetingId: String, actionId: String) {
        current = current.map { meeting ->
            if (meeting.id == meetingId) meeting.copy(actions = meeting.actions.map {
                if (it.id == actionId) it.copy(approved = true) else it
            }) else meeting
        }
    }
}

internal val demoMeetings = listOf(
    Meeting("orbit", "Orbit room rehearsal", "Today · 10:30", "The room is open for a synthetic rehearsal.",
        emptyList(), emptyList(), listOf(Voice("ada", "Ada", 54, true), Voice("sam", "Sam", 31), Voice("riley", "Riley", 15)), true),
    Meeting("handoff", "Design handoff", "Yesterday · 14:00",
        "The team agreed to review the small-screen layout before sharing the next prototype.",
        listOf("Use talk-share rings on the room screen."),
        listOf(Action("review", "Review the small-screen layout"), Action("archive", "Archive the first prototype", true)),
        listOf(Voice("riley", "Riley", 61), Voice("ada", "Ada", 39))),
    Meeting("weekly", "Weekly planning", "Mon · 09:00", "The group reviewed the prototype timeline.",
        listOf("Keep the next rehearsal to twenty minutes."), emptyList(), emptyList()),
)
